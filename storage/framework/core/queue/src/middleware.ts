/**
 * Native Job Middleware Pipeline & Laravel-Parity Middleware Classes
 *
 * Works across both inline (`sync` / `dispatchNow`) and worker (`database` /
 * `memory` / `redis` / `sqs`) execution paths for Stacks' native `Job` and
 * `job()` APIs.
 */

import type { LockStore } from '@stacksjs/cache'
import { log } from '@stacksjs/logging'

/**
 * Thrown internally when a middleware calls `job.release(delaySeconds)`.
 * Workers catch this and release the job back onto the queue with
 * `delaySeconds` without marking it permanently failed.
 */
export class JobReleasedError extends Error {
  readonly delaySeconds: number
  readonly isJobRelease = true
  /**
   * Whether the handler ran before the release. A job that was only held back
   * (rate limit, overlap) has not used one of its tries; one whose handler ran
   * has.
   */
  readonly handlerRan: boolean
  /** What the handler threw, when a middleware turned that into a release. */
  override readonly cause?: unknown

  constructor(delaySeconds = 0, message?: string, outcome: { handlerRan?: boolean, cause?: unknown } = {}) {
    super(message ?? `Job released back to queue (delay=${delaySeconds}s)`)
    this.name = 'JobReleasedError'
    this.handlerRan = outcome.handlerRan ?? false
    this.cause = outcome.cause
    this.delaySeconds = Math.max(0, Number.isFinite(delaySeconds) ? delaySeconds : 0)
  }
}

/**
 * Thrown internally when a middleware calls `job.fail(error)` (e.g.
 * `FailOnException`). Workers treat this as non-retryable and move the job
 * straight to `failed_jobs`.
 */
export class JobPermanentFailError extends Error {
  readonly nonRetryable = true
  override readonly cause?: unknown

  constructor(cause?: Error | string) {
    const msg = cause instanceof Error ? cause.message : (cause ?? 'Job permanently failed by middleware')
    super(msg)
    this.name = 'JobPermanentFailError'
    this.cause = cause
  }
}

export interface JobMiddlewareContext {
  readonly jobName: string
  readonly payload: unknown
  readonly attempt: number
  readonly maxTries: number
  readonly queue: string
  /** Release the job back onto the queue after `delaySeconds` (default 0). */
  release: (delaySeconds?: number) => void
  /** Fail the job immediately without further retries. */
  fail: (error?: Error | string) => void
  /** Skip executing the job cleanly (counts as handled/completed). */
  skip: () => void
  readonly released: boolean
  readonly releaseDelay: number
  readonly failed: boolean
  readonly failError?: Error
  readonly skipped: boolean
}

export type JobMiddlewareFn = (
  job: JobMiddlewareContext,
  next: () => Promise<void> | void,
) => Promise<void> | void

export interface JobMiddlewareObject {
  handle: JobMiddlewareFn
}

export type JobMiddleware = JobMiddlewareFn | JobMiddlewareObject

export type KeyResolver = string | ((ctx: JobMiddlewareContext) => string)

export interface JobMiddlewareRunResult {
  executed: boolean
  skipped: boolean
  released: boolean
  releaseDelay: number
  failed: boolean
  failError?: Error
}

function createMiddlewareContext(init: {
  jobName: string
  payload: unknown
  attempt?: number
  maxTries?: number
  queue?: string
}): JobMiddlewareContext {

  let released = false
  let releaseDelay = 0
  let failed = false
  let failError: Error | undefined
  let skipped = false

  return {
    jobName: init.jobName,
    payload: init.payload,
    attempt: init.attempt ?? 1,
    maxTries: init.maxTries ?? 1,
    queue: init.queue ?? 'default',
    release(delaySeconds = 0) {
      released = true
      releaseDelay = Math.max(0, Number.isFinite(delaySeconds) ? delaySeconds : 0)
    },
    fail(error?: Error | string) {
      failed = true
      failError = error instanceof Error ? error : new Error(error ?? 'Job failed by middleware')
    },
    skip() {
      skipped = true
    },
    get released() { return released },
    get releaseDelay() { return releaseDelay },
    get failed() { return failed },
    get failError() { return failError },
    get skipped() { return skipped },
  }
}

/**
 * Execute `middlewares` in order around `handler`.
 *
 * - If a middleware calls `job.skip()` (or simply omits `next()`), `handler`
 *   does not run and execution resolves cleanly.
 * - If a middleware calls `job.release(delay)`, throws `JobReleasedError`
 *   (unless `options.throwOnControlSignals === false`, in which case it returns
 *   the status object so inline callers can inspect it).
 * - If a middleware calls `job.fail(err)`, throws `JobPermanentFailError`.
 */
export async function runJobMiddleware(
  middlewares: JobMiddleware[],
  init: {
    jobName: string
    payload: unknown
    attempt?: number
    maxTries?: number
    queue?: string
    throwOnRelease?: boolean
  },
  handler: () => Promise<void> | void,
): Promise<JobMiddlewareRunResult> {
  if (!middlewares || middlewares.length === 0) {
    await handler()
    return {
      executed: true,
      skipped: false,
      released: false,
      releaseDelay: 0,
      failed: false,
    }
  }

  const ctx = createMiddlewareContext(init)
  let executed = false
  let handlerError: unknown

  const invoke = async (index: number): Promise<void> => {
    if (ctx.skipped || ctx.released || ctx.failed)
      return

    if (index >= middlewares.length) {
      executed = true
      try { await handler() }
      catch (error) {
        handlerError = error
        throw error
      }

      return
    }

    const mw = middlewares[index]!
    const fn: JobMiddlewareFn = typeof mw === 'function' ? mw : mw.handle.bind(mw)
    await fn(ctx, () => invoke(index + 1))
  }

  await invoke(0)

  if (ctx.failed) {
    throw new JobPermanentFailError(ctx.failError)
  }

  if (ctx.released && init.throwOnRelease !== false) {
    throw new JobReleasedError(ctx.releaseDelay, undefined, { handlerRan: executed, cause: handlerError })
  }

  return {
    executed,
    skipped: ctx.skipped,
    released: ctx.released,
    releaseDelay: ctx.releaseDelay,
    failed: ctx.failed,
    failError: ctx.failError,
  }
}

// =============================================================================
// Shared in-memory lock & rate-limiter fallback stores
// =============================================================================

interface FallbackLockEntry {
  owner: string
  expiresAt: number
}

interface CounterWindow {
  count: number
  resetAt: number
}

const FALLBACK_LOCKS_KEY = Symbol.for('stacks.queue.middleware.locks')
const FALLBACK_COUNTERS_KEY = Symbol.for('stacks.queue.middleware.counters')
const MAX_MIDDLEWARE_MAP_ENTRIES = 10_000

function evictExpiredAndBound<T>(map: Map<string, T>, now: number, isExpired: (entry: T, now: number) => boolean): void {
  if (map.size < MAX_MIDDLEWARE_MAP_ENTRIES)
    return

  for (const [k, v] of map) {
    if (isExpired(v, now))
      map.delete(k)
  }

  while (map.size >= MAX_MIDDLEWARE_MAP_ENTRIES) {
    const oldest = map.keys().next()
    if (oldest.done)
      break

    map.delete(oldest.value)
  }
}

function getFallbackLocks(): Map<string, FallbackLockEntry> {
  const g = globalThis as unknown as Record<symbol, Map<string, FallbackLockEntry> | undefined>
  return g[FALLBACK_LOCKS_KEY] ??= new Map()
}

function getFallbackCounters(): Map<string, CounterWindow> {
  const g = globalThis as unknown as Record<symbol, Map<string, CounterWindow> | undefined>
  return g[FALLBACK_COUNTERS_KEY] ??= new Map()
}

/**
 * Clear the in-process locks and counters (for tests). Those kept in the cache
 * are the cache's: flush it to clear them.
 */
export function resetMiddlewareStores(): void {
  getFallbackLocks().clear()
  getFallbackCounters().clear()
}

/** What a rate limit needs from the cache it counts in. `cache` and every driver have it. */
export interface CounterStore {
  get: <T>(key: string) => Promise<T | undefined>
  add: <T>(key: string, value: T, ttl?: number) => Promise<boolean>
  increment: (key: string, amount?: number) => Promise<number>
}

let warnedAboutLocalCounters = false

/** Count in this process when the cache cannot be reached, rather than not limit at all. */
function countLocally(error: unknown): void {
  if (warnedAboutLocalCounters)
    return

  warnedAboutLocalCounters = true
  log.warn('[queue/middleware] The cache is unavailable, so job rate limits are counted per process until it is back:', error)
}

/**
 * Counts hits in a window that opens with the first one, in the app's cache, so
 * every worker counts together. `config/cache.ts` decides how far that reaches:
 * a Redis or database cache is shared by all of them, a memory cache is not.
 *
 * Each window has an id and its own counter, both made with the cache's atomic
 * `add`. A counter outlives its window, so no worker can bring one back
 * without an expiry by adding to it just as it goes, which would hold jobs
 * back for good.
 */
class WindowCounter {
  constructor(private readonly store?: CounterStore) {}

  private async cache(): Promise<CounterStore> {
    return this.store ?? (await import('@stacksjs/cache')).cache
  }

  private localWindow(key: string, now: number): CounterWindow | undefined {
    const entry = getFallbackCounters().get(key)
    return entry && entry.resetAt > now ? entry : undefined
  }

  private counterKey(key: string, openedAt: string): string {
    return `${key}:window:${openedAt}`
  }

  private resetAt(openedAt: string, seconds: number): number {
    return Number(openedAt.split('-')[0]) + seconds * 1000
  }

  /** The window that is open now, without counting a hit. */
  async peek(key: string, seconds: number): Promise<CounterWindow | undefined> {
    try {
      const cache = await this.cache()
      const openedAt = await cache.get<string>(key)
      if (openedAt === undefined)
        return undefined

      return { count: Number(await cache.get<number>(this.counterKey(key, openedAt)) ?? 0), resetAt: this.resetAt(openedAt, seconds) }
    }
    catch (error) {
      countLocally(error)
      return this.localWindow(key, Date.now())
    }
  }

  /** Count a hit, opening a window when none is. */
  async hit(key: string, seconds: number): Promise<CounterWindow> {
    try {
      const cache = await this.cache()
      const id = `${Date.now()}-${crypto.randomUUID()}`
      // Whoever adds the id opened the window. The others read it, and one that
      // reads nothing met the window closing, so the next id opens another.
      const openedAt = await cache.add(key, id, seconds)
        ? id
        : await cache.get<string>(key) ?? (await cache.add(key, id, seconds) ? id : await cache.get<string>(key) ?? id)
      const counter = this.counterKey(key, openedAt)
      const count = await cache.add(counter, 1, seconds * 2) ? 1 : await cache.increment(counter)
      return { count, resetAt: this.resetAt(openedAt, seconds) }
    }
    catch (error) {
      countLocally(error)
      const now = Date.now()
      const counters = getFallbackCounters()
      let entry = this.localWindow(key, now)

      if (!entry) {
        evictExpiredAndBound(counters, now, (e, ts) => e.resetAt <= ts)
        entry = { count: 0, resetAt: now + seconds * 1000 }
        counters.set(key, entry)
      }

      entry.count += 1
      return entry
    }
  }
}

function secondsUntil(time: number): number {
  return Math.max(1, Math.ceil((time - Date.now()) / 1000))
}

function resolveKey(key: KeyResolver, ctx: JobMiddlewareContext): string {
  return typeof key === 'function' ? key(ctx) : key
}

// =============================================================================
// 1. WithoutOverlapping
// =============================================================================

export interface WithoutOverlappingOptions {
  /** Delay in seconds when releasing a blocked job (default 0). */
  releaseAfter?: number
  /**
   * How long the lock outlives its last renewal, in seconds (default 60). It is
   * renewed while the job runs, so this only decides how long a worker that
   * died keeps others out, not how long a job may take.
   */
  expireAfter?: number
  /** If true, drop/skip overlapping runs instead of releasing back onto queue. */
  dontRelease?: boolean
  /** Optional explicit cache lock store (defaults to `@stacksjs/cache` or in-memory fallback). */
  store?: LockStore
}

interface HeldLock {
  release: () => Promise<void>
  renew: () => Promise<void>
}

export class WithoutOverlappingMiddlewareImpl implements JobMiddlewareObject {
  private readonly key: KeyResolver
  private _releaseAfter: number
  private _expireAfter: number
  private _dontRelease: boolean
  private readonly store?: LockStore

  constructor(key: KeyResolver, options: WithoutOverlappingOptions = {}) {
    this.key = key
    this._releaseAfter = options.releaseAfter ?? 0
    this._expireAfter = typeof options.expireAfter === 'number' && Number.isFinite(options.expireAfter) && options.expireAfter > 0
      ? options.expireAfter
      : 60
    this._dontRelease = options.dontRelease ?? false
    this.store = options.store
  }

  releaseAfter(seconds: number): this {
    this._releaseAfter = seconds
    return this
  }

  expireAfter(seconds: number): this {
    this._expireAfter = seconds
    return this
  }

  dontRelease(enabled = true): this {
    this._dontRelease = enabled
    return this
  }

  async handle(ctx: JobMiddlewareContext, next: () => Promise<void> | void): Promise<void> {
    const resolvedKey = `stacks:queue:overlap:${resolveKey(this.key, ctx)}`
    const owner = crypto.randomUUID()

    const held = await this.acquireLock(resolvedKey, owner)
    if (!held) {
      if (this._dontRelease) {
        ctx.skip()
        return
      }

      ctx.release(this._releaseAfter)
      return
    }

    // Without this a job longer than the lock ran beside the next copy.
    let renewal: Promise<void> = Promise.resolve()
    const timer = setInterval(() => {
      renewal = renewal.then(held.renew).catch((error) => {
        console.warn(`[queue] could not renew the overlap lock ${resolvedKey}: ${error instanceof Error ? error.message : String(error)}`)
      })
    }, Math.min(this._expireAfter * 1000 / 3, 2 ** 31 - 1))
    timer.unref?.()
    try {
      await next()
    }
    finally {
      clearInterval(timer)
      // A renewal still writing must not land after the release.
      await renewal
      await held.release().catch(() => {})
    }
  }

  private async acquireLock(lockKey: string, owner: string): Promise<HeldLock | null> {
    // Try cache.lock() first (or explicit LockStore), fall back to process-local lock map
    try {
      const { CacheAtomicLock, cache } = await import('@stacksjs/cache')
      const lock = this.store
        ? new CacheAtomicLock(this.store, lockKey, this._expireAfter, owner)
        : (typeof (cache as { lock?: unknown }).lock === 'function'
            ? (cache as { lock: (name: string, seconds?: number, owner?: string) => InstanceType<typeof CacheAtomicLock> }).lock(lockKey, this._expireAfter, owner)
            : new CacheAtomicLock(cache as unknown as LockStore, lockKey, this._expireAfter, owner))

      const acquired = await lock.acquire()
      if (!acquired) return null

      return { release: async () => { await lock.release() }, renew: async () => { await lock.refresh() } }
    }
    catch {
      // Fallback to in-memory lock map if cache is unavailable
      const locks = getFallbackLocks()
      const now = Date.now()
      const existing = locks.get(lockKey)
      if (existing && existing.expiresAt > now) {
        return null
      }

      if (!existing)
        evictExpiredAndBound(locks, now, (entry, ts) => entry.expiresAt <= ts)
      locks.set(lockKey, { owner, expiresAt: now + this._expireAfter * 1000 })
      const mine = () => locks.get(lockKey)?.owner === owner
      return {
        release: async () => {
          if (mine())
            locks.delete(lockKey)
        },
        renew: async () => {
          if (mine())
            locks.set(lockKey, { owner, expiresAt: Date.now() + this._expireAfter * 1000 })
        },
      }
    }
  }
}

export interface WithoutOverlappingConstructor {
  new (key: KeyResolver, options?: WithoutOverlappingOptions): WithoutOverlappingMiddlewareImpl
  (key: KeyResolver, options?: WithoutOverlappingOptions): WithoutOverlappingMiddlewareImpl
}

function WithoutOverlappingFactory(
  key: KeyResolver,
  options?: WithoutOverlappingOptions,
): WithoutOverlappingMiddlewareImpl {
  return new WithoutOverlappingMiddlewareImpl(key, options)
}

export const WithoutOverlapping: WithoutOverlappingConstructor = WithoutOverlappingFactory as unknown as WithoutOverlappingConstructor

// =============================================================================
// 2. RateLimited
// =============================================================================

export interface RateLimitedOptions {
  /** Maximum attempts allowed per decay window. */
  maxAttempts: number
  /** Decay window length in seconds. */
  decaySeconds: number
  /** Delay in seconds when releasing a rate-limited job (defaults to remaining window). */
  releaseAfter?: number
  /** If true, skip rate-limited jobs instead of releasing them back to the queue. */
  dontRelease?: boolean
  /** Cache to count in (defaults to the app's own, so every worker counts together). */
  store?: CounterStore
}

export class RateLimitedMiddlewareImpl implements JobMiddlewareObject {
  private readonly key: KeyResolver
  private readonly maxAttempts: number
  private readonly decaySeconds: number
  private _releaseAfter?: number
  private _dontRelease: boolean
  private readonly counter: WindowCounter

  constructor(key: KeyResolver, options: RateLimitedOptions) {
    this.counter = new WindowCounter(options.store)
    this.key = key
    this.maxAttempts = Number.isFinite(options.maxAttempts) ? Math.max(1, options.maxAttempts) : 1
    this.decaySeconds = Number.isFinite(options.decaySeconds) ? Math.max(1, options.decaySeconds) : 1
    this._releaseAfter = options.releaseAfter
    this._dontRelease = options.dontRelease ?? false
  }

  releaseAfter(seconds: number): this {
    this._releaseAfter = seconds
    return this
  }

  dontRelease(enabled = true): this {
    this._dontRelease = enabled
    return this
  }

  async handle(ctx: JobMiddlewareContext, next: () => Promise<void> | void): Promise<void> {
    const resolvedKey = `stacks:queue:rate:${resolveKey(this.key, ctx)}`
    // A job held back is not a hit: the window is only read once it is full.
    const open = await this.counter.peek(resolvedKey, this.decaySeconds)
    const full = open !== undefined && open.count >= this.maxAttempts
    const window = full ? open : await this.counter.hit(resolvedKey, this.decaySeconds)

    if (full || window.count > this.maxAttempts) {
      if (this._dontRelease) {
        ctx.skip()
        return
      }

      ctx.release(this._releaseAfter ?? secondsUntil(window.resetAt))
      return
    }

    await next()
  }
}

export interface RateLimitedConstructor {
  new (key: KeyResolver, options: RateLimitedOptions): RateLimitedMiddlewareImpl
  (key: KeyResolver, options: RateLimitedOptions): RateLimitedMiddlewareImpl
}

function RateLimitedFactory(
  key: KeyResolver,
  options: RateLimitedOptions,
): RateLimitedMiddlewareImpl {
  return new RateLimitedMiddlewareImpl(key, options)
}

export const RateLimited: RateLimitedConstructor = RateLimitedFactory as unknown as RateLimitedConstructor

// =============================================================================
// 3. ThrottlesExceptions
// =============================================================================

export interface ThrottlesExceptionsOptions {
  /** Backoff delay in seconds before retrying a throttled exception (or function of attempt). */
  backoff?: number | ((attempt: number) => number)
  /** Only throttle exceptions matching this predicate (default: all exceptions). */
  when?: (error: unknown) => boolean
  /** Custom throttle bucket key (defaults to job name). */
  by?: KeyResolver
  /** Cache to count in (defaults to the app's own, so every worker counts together). */
  store?: CounterStore
}

export class ThrottlesExceptionsMiddlewareImpl implements JobMiddlewareObject {
  private readonly maxAttempts: number
  private readonly decaySeconds: number
  private _backoff?: number | ((attempt: number) => number)
  private _when?: (error: unknown) => boolean
  private _by?: KeyResolver
  private readonly counter: WindowCounter

  constructor(maxAttempts: number, decaySeconds: number, options: ThrottlesExceptionsOptions = {}) {
    this.maxAttempts = Number.isFinite(maxAttempts) ? Math.max(1, maxAttempts) : 1
    this.decaySeconds = Number.isFinite(decaySeconds) ? Math.max(1, decaySeconds) : 1
    this._backoff = options.backoff
    this._when = options.when
    this._by = options.by
    this.counter = new WindowCounter(options.store)
  }

  backoff(delay: number | ((attempt: number) => number)): this {
    this._backoff = delay
    return this
  }

  when(predicate: (error: unknown) => boolean): this {
    this._when = predicate
    return this
  }

  by(key: KeyResolver): this {
    this._by = key
    return this
  }

  async handle(ctx: JobMiddlewareContext, next: () => Promise<void> | void): Promise<void> {
    const bucketKey = `stacks:queue:throttle:${this._by ? resolveKey(this._by, ctx) : ctx.jobName}`

    // Circuit already tripped for this window: release without hitting the handler
    const open = await this.counter.peek(bucketKey, this.decaySeconds)
    if (open && open.count >= this.maxAttempts) {
      ctx.release(secondsUntil(open.resetAt))
      return
    }

    try {
      await next()
    }
    catch (error) {
      if (this._when && !this._when(error)) {
        throw error
      }

      const window = await this.counter.hit(bucketKey, this.decaySeconds)

      if (window.count >= this.maxAttempts) {
        ctx.release(secondsUntil(window.resetAt))
        return
      }

      const backoffDelay = typeof this._backoff === 'function'
        ? this._backoff(ctx.attempt)
        : (this._backoff ?? 0)
      ctx.release(backoffDelay)
    }
  }
}

export interface ThrottlesExceptionsConstructor {
  new (maxAttempts: number, decaySeconds: number, options?: ThrottlesExceptionsOptions): ThrottlesExceptionsMiddlewareImpl
  (maxAttempts: number, decaySeconds: number, options?: ThrottlesExceptionsOptions): ThrottlesExceptionsMiddlewareImpl
}

function ThrottlesExceptionsFactory(
  maxAttempts: number,
  decaySeconds: number,
  options?: ThrottlesExceptionsOptions,
): ThrottlesExceptionsMiddlewareImpl {
  return new ThrottlesExceptionsMiddlewareImpl(maxAttempts, decaySeconds, options)
}

export const ThrottlesExceptions: ThrottlesExceptionsConstructor = ThrottlesExceptionsFactory as unknown as ThrottlesExceptionsConstructor

// =============================================================================
// 4. Skip (Skip.when / Skip.unless)
// =============================================================================

export type SkipCondition = boolean | ((ctx: JobMiddlewareContext) => boolean | Promise<boolean>)

export class SkipMiddlewareImpl implements JobMiddlewareObject {
  private readonly condition: SkipCondition
  private readonly invert: boolean

  constructor(condition: SkipCondition, invert = false) {
    this.condition = condition
    this.invert = invert
  }

  async handle(ctx: JobMiddlewareContext, next: () => Promise<void> | void): Promise<void> {
    const raw = typeof this.condition === 'function' ? await this.condition(ctx) : this.condition
    const shouldSkip = this.invert ? !raw : Boolean(raw)
    if (shouldSkip) {
      ctx.skip()
      return
    }
    await next()
  }
}

export const Skip = {
  /** Skip the job when `condition` evaluates to true. */
  when(condition: SkipCondition): SkipMiddlewareImpl {
    return new SkipMiddlewareImpl(condition, false)
  },

  /** Skip the job unless `condition` evaluates to true. */
  unless(condition: SkipCondition): SkipMiddlewareImpl {
    return new SkipMiddlewareImpl(condition, true)
  },
}

// =============================================================================
// 5. FailOnException
// =============================================================================

// eslint-disable-next-line pickier/no-unused-vars
export type ErrorConstructor<T extends Error = Error> = abstract new (...args: never[]) => T
export type ErrorMatcher = ErrorConstructor | ((error: unknown) => boolean)

export class FailOnExceptionMiddlewareImpl implements JobMiddlewareObject {
  private readonly matchers: ErrorMatcher[]

  constructor(errorClasses: ErrorMatcher | ErrorMatcher[]) {
    this.matchers = Array.isArray(errorClasses) ? errorClasses : [errorClasses]
  }

  private matches(error: unknown): boolean {
    for (const matcher of this.matchers) {
      // Distinguish class constructors from predicate functions
      if (matcher.prototype && (matcher.prototype instanceof Error || matcher === Error)) {
        // eslint-disable-next-line pickier/no-unused-vars
        if (error instanceof (matcher as new (...args: never[]) => Error))
          return true
      }
      else {
        try {
          // eslint-disable-next-line pickier/no-unused-vars
          if (error instanceof (matcher as new (...args: never[]) => unknown))
            return true
        }
        catch {
          // Not a constructor; invoke as predicate
        }

        try {
          if ((matcher as (err: unknown) => boolean)(error))
            return true
        }
        catch {
          // Predicate threw — treat as non-match
        }
      }
    }

    return false
  }

  async handle(ctx: JobMiddlewareContext, next: () => Promise<void> | void): Promise<void> {
    try {
      await next()
    }
    catch (error) {
      if (this.matches(error)) {
        ctx.fail(error instanceof Error ? error : new Error(String(error)))
        return
      }

      throw error
    }
  }
}

export interface FailOnExceptionConstructor {
  new (errorClasses: ErrorMatcher | ErrorMatcher[]): FailOnExceptionMiddlewareImpl
  (errorClasses: ErrorMatcher | ErrorMatcher[]): FailOnExceptionMiddlewareImpl
}

function FailOnExceptionFactory(
  errorClasses: ErrorMatcher | ErrorMatcher[],
): FailOnExceptionMiddlewareImpl {
  return new FailOnExceptionMiddlewareImpl(errorClasses)
}

export const FailOnException: FailOnExceptionConstructor = FailOnExceptionFactory as unknown as FailOnExceptionConstructor
