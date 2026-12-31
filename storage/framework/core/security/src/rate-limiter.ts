/**
 * Standalone Imperative RateLimiter Facade (Laravel RateLimiter parity).
 *
 * Works with an in-memory store by default AND any pluggable async store
 * (e.g., `@stacksjs/cache` or Redis).
 */

export interface RateLimitBucket {
  hits: number
  /** Epoch milliseconds when this rate-limit window expires. */
  expiresAt: number
}

/**
 * Pluggable storage backend for {@link RateLimiterManager} / {@link RateLimiter}.
 */
export interface RateLimitStore {
  get: (key: string) => Promise<RateLimitBucket | null | undefined> | RateLimitBucket | null | undefined
  set: (key: string, bucket: RateLimitBucket, ttlSeconds: number) => Promise<void> | void
  delete: (key: string) => Promise<void> | void
  /** Optional atomic increment for distributed stores (e.g. Redis). */
  increment?: (key: string, amount: number, decaySeconds: number) => Promise<RateLimitBucket> | RateLimitBucket
  /**
   * Optional atomic check-and-increment that refuses without overshooting or
   * needing a racy rollback write.
   */
  attemptIncrement?: (
    key: string,
    maxAttempts: number,
    decaySeconds: number,
  ) => Promise<{ allowed: boolean, bucket: RateLimitBucket }> | { allowed: boolean, bucket: RateLimitBucket }
  clear?: () => Promise<void> | void
}

/**
 * Minimal cache interface compatible with `@stacksjs/cache` and similar drivers.
 */
export interface CacheLikeStore {
  get: <T = unknown>(key: string) => Promise<T | null | undefined> | T | null | undefined
  set: (key: string, value: unknown, ttlSeconds?: number) => Promise<unknown> | unknown
  delete?: (key: string) => Promise<unknown> | unknown
  forget?: (key: string) => Promise<unknown> | unknown
}

export type LimitResponseCallback<TRequest = Request> = (
  request: TRequest,
  headers: Record<string, string>,
) => Response | unknown | Promise<Response | unknown>

export type NamedLimiterCallback<TContext = unknown> = (
  context?: TContext,
) => Limit | Limit[] | Promise<Limit | Limit[]>

const MAX_MEMORY_BUCKETS = 100_000
const MEMORY_SWEEP_COOLDOWN_MS = 5_000

function assertPositiveFinite(value: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    throw new RangeError(`${name} must be a finite positive number`)

  return value
}

function assertNonNegativeFinite(value: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    throw new RangeError(`${name} must be a finite non-negative number`)

  return value
}

/**
 * In-memory {@link RateLimitStore} with TTL expiration and bounded size eviction.
 */
export class MemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, RateLimitBucket>()
  private readonly clock: () => number
  private readonly maxBuckets: number
  private lastSweepAt = Number.NEGATIVE_INFINITY

  constructor(options: { now?: () => number, maxBuckets?: number } = {}) {
    this.clock = options.now ?? (() => Date.now())
    this.maxBuckets = Math.max(1, Math.floor(options.maxBuckets ?? MAX_MEMORY_BUCKETS))
  }

  private evict(now: number): void {
    if (now - this.lastSweepAt >= MEMORY_SWEEP_COOLDOWN_MS) {
      this.lastSweepAt = now

      for (const [key, bucket] of this.buckets) {
        if (bucket.expiresAt <= now)
          this.buckets.delete(key)
      }
    }

    if (this.buckets.size < this.maxBuckets)
      return

    // Batch-evict 5% so repeated inserts at capacity stay amortized O(1),
    // preferring low-hit buckets first so an attacker spraying unique keys
    // cannot cheaply evict active high-hit/locked-out buckets.
    const targetSize = Math.max(0, this.maxBuckets - Math.max(1, Math.ceil(this.maxBuckets * 0.05)))

    for (const [key, bucket] of this.buckets) {
      if (this.buckets.size <= targetSize)
        break

      if (bucket.expiresAt <= now || bucket.hits <= 1)
        this.buckets.delete(key)
    }

    while (this.buckets.size > targetSize) {
      const oldest = this.buckets.keys().next().value
      if (oldest === undefined) break

      this.buckets.delete(oldest)
    }
  }

  get(key: string): RateLimitBucket | undefined {
    const bucket = this.buckets.get(key)
    if (!bucket)
      return undefined

    if (bucket.expiresAt <= this.clock()) {
      this.buckets.delete(key)
      return undefined
    }

    return { ...bucket }
  }

  set(key: string, bucket: RateLimitBucket): void {
    const now = this.clock()
    if (!this.buckets.has(key) && this.buckets.size >= this.maxBuckets)
      this.evict(now)
    this.buckets.set(key, { ...bucket })
  }

  delete(key: string): void {
    this.buckets.delete(key)
  }

  increment(key: string, amount: number, decaySeconds: number): RateLimitBucket {
    assertPositiveFinite(amount, 'amount')
    const safeDecay = Math.max(1, assertNonNegativeFinite(decaySeconds, 'decaySeconds'))
    const now = this.clock()
    const existing = this.get(key)
    const next: RateLimitBucket = existing
      ? { hits: existing.hits + amount, expiresAt: existing.expiresAt }
      : { hits: amount, expiresAt: now + safeDecay * 1000 }
    this.set(key, next)
    return { ...next }
  }

  attemptIncrement(key: string, maxAttempts: number, decaySeconds: number): { allowed: boolean, bucket: RateLimitBucket } {
    const safeDecay = Math.max(1, assertNonNegativeFinite(decaySeconds, 'decaySeconds'))
    const now = this.clock()
    const existing = this.get(key)
    if (existing && maxAttempts !== Number.POSITIVE_INFINITY && existing.hits >= maxAttempts) {
      return { allowed: false, bucket: { ...existing } }
    }
    const next: RateLimitBucket = existing
      ? { hits: existing.hits + 1, expiresAt: existing.expiresAt }
      : { hits: 1, expiresAt: now + safeDecay * 1000 }
    this.set(key, next)
    return { allowed: true, bucket: { ...next } }
  }

  clear(): void {
    this.buckets.clear()
  }

  get size(): number {
    return this.buckets.size
  }
}

/**
 * Adapt any `@stacksjs/cache`-compatible async store to {@link RateLimitStore}.
 */
export function createCacheRateLimitStore(
  cache: CacheLikeStore & { increment?: (key: string, amount?: number, ttl?: number) => Promise<number> },
  options: { prefix?: string, now?: () => number } = {},
): RateLimitStore {
  const prefix = options.prefix ?? 'ratelimit:'
  const clock = options.now ?? (() => Date.now())
  const keyLocks = new Map<string, Promise<unknown>>()

  const runSerialized = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = keyLocks.get(key) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.then(() => undefined, () => undefined)
    keyLocks.set(key, tail)

    try {
      return await next
    }
    finally {
      if (keyLocks.get(key) === tail)
        keyLocks.delete(key)
    }
  }

  const activeWindows = new Map<string, { windowKey: string, expiresAt: number }>()

  const deleteCacheKey = async (fullKey: string): Promise<void> => {
    if (cache.delete)
      await cache.delete(fullKey)
    else if (cache.forget)
      await cache.forget(fullKey)
  }

  const readBucket = async (key: string): Promise<RateLimitBucket | undefined> => {
    const now = clock()
    const tracked = activeWindows.get(key)

    if (tracked && typeof cache.increment === 'function') {
      if (tracked.expiresAt <= now) {
        activeWindows.delete(key)
        await deleteCacheKey(tracked.windowKey)
        return undefined
      }

      const rawHits = await cache.get<number | string>(tracked.windowKey)
      const hits = typeof rawHits === 'number' ? rawHits : (typeof rawHits === 'string' ? Number(rawHits) : Number.NaN)
      if (Number.isFinite(hits) && hits > 0)
        return { hits, expiresAt: tracked.expiresAt }

      return undefined
    }

    const raw = await cache.get<RateLimitBucket | string>(`${prefix}${key}`)
    if (!raw)
      return undefined

    let parsed: RateLimitBucket

    if (typeof raw === 'string') {
      try {
        parsed = JSON.parse(raw) as RateLimitBucket
      }
      catch {
        return undefined
      }
    }
    else {
      parsed = raw
    }

    if (!parsed || typeof parsed.hits !== 'number' || typeof parsed.expiresAt !== 'number')
      return undefined

    if (parsed.expiresAt <= now) {
      await deleteCacheKey(`${prefix}${key}`)
      return undefined
    }

    return parsed
  }

  return {
    get: readBucket,
    async set(key: string, bucket: RateLimitBucket, ttlSeconds: number): Promise<void> {
      const tracked = activeWindows.get(key)

      if (tracked) {
        activeWindows.delete(key)
        await deleteCacheKey(tracked.windowKey)
      }

      await cache.set(`${prefix}${key}`, bucket, Math.max(1, Math.ceil(ttlSeconds)))
    },
    async delete(key: string): Promise<void> {
      const tracked = activeWindows.get(key)

      if (tracked) {
        activeWindows.delete(key)
        await deleteCacheKey(tracked.windowKey)
      }

      await deleteCacheKey(`${prefix}${key}`)
    },
    async increment(key: string, amount: number, decaySeconds: number): Promise<RateLimitBucket> {
      const safeDecay = Math.max(1, Math.ceil(decaySeconds))

      if (typeof cache.increment === 'function') {
        const windowMs = safeDecay * 1000
        const windowBucket = Math.floor(clock() / windowMs)
        const windowKey = `${prefix}${key}:w:${safeDecay}:${windowBucket}`
        const expiresAt = (windowBucket + 1) * windowMs
        activeWindows.set(key, { windowKey, expiresAt })
        const hits = await cache.increment(windowKey, amount, safeDecay)
        return { hits, expiresAt }
      }

      return await runSerialized(key, async () => {
        const now = clock()
        const existing = await readBucket(key)
        const next: RateLimitBucket = existing
          ? { hits: existing.hits + amount, expiresAt: existing.expiresAt }
          : { hits: amount, expiresAt: now + safeDecay * 1000 }
        const ttl = Math.max(1, Math.ceil((next.expiresAt - now) / 1000))
        await cache.set(`${prefix}${key}`, next, ttl)
        return next
      })
    },
    async attemptIncrement(key: string, maxAttempts: number, decaySeconds: number): Promise<{ allowed: boolean, bucket: RateLimitBucket }> {
      const safeDecay = Math.max(1, Math.ceil(decaySeconds))
      if (typeof cache.increment === 'function') {
        const windowMs = safeDecay * 1000
        const windowBucket = Math.floor(clock() / windowMs)
        const windowKey = `${prefix}${key}:w:${safeDecay}:${windowBucket}`
        const expiresAt = (windowBucket + 1) * windowMs
        activeWindows.set(key, { windowKey, expiresAt })
        const hits = await cache.increment(windowKey, 1, safeDecay)
        const bucket: RateLimitBucket = { hits, expiresAt }
        return { allowed: hits <= maxAttempts, bucket }
      }
      return await runSerialized(key, async () => {
        const now = clock()
        const existing = await readBucket(key)
        if (existing && existing.hits >= maxAttempts)
          return { allowed: false, bucket: existing }

        const next: RateLimitBucket = existing
          ? { hits: existing.hits + 1, expiresAt: existing.expiresAt }
          : { hits: 1, expiresAt: now + safeDecay * 1000 }
        const ttl = Math.max(1, Math.ceil((next.expiresAt - now) / 1000))
        await cache.set(`${prefix}${key}`, next, ttl)
        return { allowed: true, bucket: next }
      })
    },
  }
}

/**
 * Fluent rate limit descriptor (Laravel `Limit` parity).
 *
 * @example
 * ```ts
 * RateLimiter.for('api', req => Limit.perMinute(60).by(req.user?.id ?? req.ip))
 * ```
 */
export class Limit {
  public key: string
  public maxAttempts: number
  public decaySeconds: number
  public responseCallback?: LimitResponseCallback

  constructor(key = '', maxAttempts = 60, decaySeconds = 60) {
    this.key = key
    this.maxAttempts = maxAttempts
    this.decaySeconds = decaySeconds
  }

  /** Create a per-second limit. */
  static perSecond(maxAttempts: number, decaySeconds = 1): Limit {
    return new Limit('', maxAttempts, decaySeconds)
  }

  /** Create a per-minute limit. */
  static perMinute(maxAttempts: number, decayMinutes = 1): Limit {
    return new Limit('', maxAttempts, decayMinutes * 60)
  }

  /** Create a per-hour limit. */
  static perHour(maxAttempts: number, decayHours = 1): Limit {
    return new Limit('', maxAttempts, decayHours * 3600)
  }

  /** Create a per-day limit. */
  static perDay(maxAttempts: number, decayDays = 1): Limit {
    return new Limit('', maxAttempts, decayDays * 86_400)
  }

  /** Create an unlimited (no-op) limit. */
  static none(): Limit {
    return new Limit('', Number.POSITIVE_INFINITY, 60)
  }

  /** Scope this limit to a specific identifier (user ID, IP, API key, etc.). */
  by(key: string | number): this {
    this.key = String(key)
    return this
  }

  /** Attach a custom response generator when this limit is exceeded. */
  response<TRequest = Request>(callback: LimitResponseCallback<TRequest>): this {
    this.responseCallback = callback as LimitResponseCallback
    return this
  }

  /** Whether this limit represents unlimited attempts (`Limit.none()`). */
  get isUnlimited(): boolean {
    return this.maxAttempts === Number.POSITIVE_INFINITY
  }
}

export interface RateLimiterManagerOptions {
  store?: RateLimitStore
  now?: () => number
}

/**
 * Instance-based rate limiter manager backing the static {@link RateLimiter} facade.
 */
export class RateLimiterManager {
  private store: RateLimitStore
  private readonly clock: () => number
  private readonly limiters = new Map<string, NamedLimiterCallback>()

  constructor(options: RateLimiterManagerOptions = {}) {
    this.clock = options.now ?? (() => Date.now())
    this.store = options.store ?? new MemoryRateLimitStore({ now: this.clock })
  }

  useStore(store: RateLimitStore): void {
    this.store = store
  }

  getStore(): RateLimitStore {
    return this.store
  }

  private async getActiveBucket(key: string): Promise<RateLimitBucket | undefined> {
    const bucket = await this.store.get(key)
    if (!bucket)
      return undefined

    if (bucket.expiresAt <= this.clock()) {
      await this.store.delete(key)
      return undefined
    }

    return bucket
  }

  /**
   * Execute `callback` if `key` has not exceeded `maxAttempts`, incrementing hits.
   * Returns `false` when throttled; otherwise returns the callback result
   * (or `true` if the callback returned `undefined`).
   */
  async attempt<T = true>(
    key: string,
    maxAttempts: number,
    callback: () => T | Promise<T>,
    decaySeconds = 60,
  ): Promise<T | false> {
    const safeDecay = Math.max(1, assertNonNegativeFinite(decaySeconds, 'decaySeconds'))

    if (maxAttempts !== Number.POSITIVE_INFINITY && (!Number.isFinite(maxAttempts) || maxAttempts <= 0))
      return false

    if (typeof this.store.attemptIncrement === 'function') {
      const { allowed } = await this.store.attemptIncrement(key, maxAttempts, safeDecay)
      if (!allowed)
        return false
    }
    else if (typeof this.store.increment === 'function') {
      // Atomically increment FIRST to prevent TOCTOU overshoot across concurrent callers.
      const bucket = await this.store.increment(key, 1, safeDecay)

      if (maxAttempts !== Number.POSITIVE_INFINITY && bucket.hits > maxAttempts) {
        // Only roll back if the EXACT same unexpired bucket is still live (never resurrect
        // a bucket that was concurrently cleared, expired, or replaced by a new window).
        const current = await this.getActiveBucket(key)
        const now = this.clock()

        if (current && current.expiresAt === bucket.expiresAt && current.expiresAt > now && current.hits > maxAttempts) {
          const remainingMs = current.expiresAt - now

          if (remainingMs > 0) {
            const remainingSeconds = Math.max(1, Math.ceil(remainingMs / 1000))
            await this.store.set(
              key,
              { hits: Math.max(maxAttempts, current.hits - 1), expiresAt: current.expiresAt },
              remainingSeconds,
            )
          }
        }

        return false
      }
    }
    else {
      if (await this.tooManyAttempts(key, maxAttempts))
        return false

      await this.hit(key, safeDecay)
    }

    const result = await callback()
    return result === undefined ? (true as T) : result
  }

  /**
   * Determine if `key` has reached or exceeded `maxAttempts`.
   */
  async tooManyAttempts(key: string, maxAttempts: number): Promise<boolean> {
    if (maxAttempts === Number.POSITIVE_INFINITY)
      return false
    if (!Number.isFinite(maxAttempts) || maxAttempts <= 0)
      return true

    return (await this.attempts(key)) >= maxAttempts
  }

  /**
   * Increment the counter for `key` by 1 for `decaySeconds` seconds.
   */
  async hit(key: string, decaySeconds = 60): Promise<number> {
    assertNonNegativeFinite(decaySeconds, 'decaySeconds')
    return this.increment(key, decaySeconds, 1)
  }

  /**
   * Increment the counter for `key` by `amount` for `decaySeconds` seconds.
   */
  async increment(key: string, decaySeconds = 60, amount = 1): Promise<number> {
    assertPositiveFinite(amount, 'amount')
    const safeDecay = Math.max(1, assertNonNegativeFinite(decaySeconds, 'decaySeconds'))

    if (typeof this.store.increment === 'function') {
      const updated = await this.store.increment(key, amount, safeDecay)
      return updated.hits
    }

    const now = this.clock()
    const existing = await this.getActiveBucket(key)

    if (existing) {
      const updated: RateLimitBucket = {
        hits: existing.hits + amount,
        expiresAt: existing.expiresAt,
      }
      const remainingSeconds = Math.max(1, Math.ceil((existing.expiresAt - now) / 1000))
      await this.store.set(key, updated, remainingSeconds)
      return updated.hits
    }

    const fresh: RateLimitBucket = {
      hits: amount,
      expiresAt: now + safeDecay * 1000,
    }
    await this.store.set(key, fresh, safeDecay)
    return fresh.hits
  }

  /**
   * Decrement the counter for `key` by `amount` (clamped to 0).
   */
  async decrement(key: string, decaySeconds = 60, amount = 1): Promise<number> {
    assertPositiveFinite(amount, 'amount')
    assertNonNegativeFinite(decaySeconds, 'decaySeconds')
    const existing = await this.getActiveBucket(key)
    if (!existing)
      return 0

    const now = this.clock()
    const nextHits = Math.max(0, existing.hits - amount)
    const remainingSeconds = Math.max(1, Math.ceil((existing.expiresAt - now) / 1000))
    await this.store.set(key, { hits: nextHits, expiresAt: existing.expiresAt }, Math.max(remainingSeconds, decaySeconds > 0 ? remainingSeconds : 1))
    return nextHits
  }

  /**
   * Get the number of attempts recorded for `key` in the active window.
   */
  async attempts(key: string): Promise<number> {
    const bucket = await this.getActiveBucket(key)
    return bucket?.hits ?? 0
  }

  /**
   * Get the number of remaining attempts allowed for `key`.
   */
  async remaining(key: string, maxAttempts: number): Promise<number> {
    if (maxAttempts === Number.POSITIVE_INFINITY)
      return Number.POSITIVE_INFINITY
    if (!Number.isFinite(maxAttempts) || maxAttempts <= 0)
      return 0

    const used = await this.attempts(key)
    return Math.max(0, maxAttempts - used)
  }

  /**
   * Alias for {@link remaining} (Laravel parity).
   */
  async retriesLeft(key: string, maxAttempts: number): Promise<number> {
    return this.remaining(key, maxAttempts)
  }

  /**
   * Get the number of seconds until the current rate-limit window resets for `key`.
   */
  async availableIn(key: string): Promise<number> {
    const bucket = await this.getActiveBucket(key)
    if (!bucket)
      return 0

    return Math.max(0, Math.ceil((bucket.expiresAt - this.clock()) / 1000))
  }

  /**
   * Reset the attempt count for `key` to 0 (preserving any active timer window).
   */
  async resetAttempts(key: string): Promise<void> {
    const existing = await this.getActiveBucket(key)
    if (!existing)
      return

    const remainingSeconds = Math.max(1, Math.ceil((existing.expiresAt - this.clock()) / 1000))
    await this.store.set(key, { hits: 0, expiresAt: existing.expiresAt }, remainingSeconds)
  }

  /**
   * Clear both the attempt counter and timer for `key`.
   */
  async clear(key: string): Promise<void> {
    await this.store.delete(key)
  }

  /**
   * Register a named rate limiter.
   */
  for<TContext = unknown>(name: string, limiter: NamedLimiterCallback<TContext>): this {
    this.limiters.set(name, limiter as NamedLimiterCallback)
    return this
  }

  /**
   * Retrieve a previously registered named rate limiter callback.
   */
  limiter<TContext = unknown>(name: string): NamedLimiterCallback<TContext> | undefined {
    return this.limiters.get(name) as NamedLimiterCallback<TContext> | undefined
  }

  /**
   * Clear all registered named limiters.
   */
  clearLimiters(): void {
    this.limiters.clear()
  }
}

/**
 * Create an isolated {@link RateLimiterManager} instance.
 */
export function createRateLimiter(options: RateLimiterManagerOptions = {}): RateLimiterManager {
  return new RateLimiterManager(options)
}

let defaultRateLimiter = new RateLimiterManager()

export interface RateLimiterFacade {
  attempt: <T = true>(
    key: string,
    maxAttempts: number,
    callback: () => T | Promise<T>,
    decaySeconds?: number,
  ) => Promise<T | false>
  tooManyAttempts: (key: string, maxAttempts: number) => Promise<boolean>
  hit: (key: string, decaySeconds?: number) => Promise<number>
  increment: (key: string, decaySeconds?: number, amount?: number) => Promise<number>
  decrement: (key: string, decaySeconds?: number, amount?: number) => Promise<number>
  attempts: (key: string) => Promise<number>
  remaining: (key: string, maxAttempts: number) => Promise<number>
  retriesLeft: (key: string, maxAttempts: number) => Promise<number>
  availableIn: (key: string) => Promise<number>
  clear: (key: string) => Promise<void>
  resetAttempts: (key: string) => Promise<void>
  for: <TContext = unknown>(name: string, limiter: NamedLimiterCallback<TContext>) => RateLimiterFacade
  limiter: <TContext = unknown>(name: string) => NamedLimiterCallback<TContext> | undefined
  useStore: (store: RateLimitStore) => void
  getStore: () => RateLimitStore
  resetStore: (options?: RateLimiterManagerOptions) => void
  clearLimiters: () => void
}

/**
 * Static Laravel-parity `RateLimiter` facade backed by a default
 * {@link RateLimiterManager} instance.
 */
export const RateLimiter: RateLimiterFacade = {
  attempt<T = true>(
    key: string,
    maxAttempts: number,
    callback: () => T | Promise<T>,
    decaySeconds = 60,
  ): Promise<T | false> {
    return defaultRateLimiter.attempt(key, maxAttempts, callback, decaySeconds)
  },

  tooManyAttempts(key: string, maxAttempts: number): Promise<boolean> {
    return defaultRateLimiter.tooManyAttempts(key, maxAttempts)
  },

  hit(key: string, decaySeconds = 60): Promise<number> {
    return defaultRateLimiter.hit(key, decaySeconds)
  },

  increment(key: string, decaySeconds = 60, amount = 1): Promise<number> {
    return defaultRateLimiter.increment(key, decaySeconds, amount)
  },

  decrement(key: string, decaySeconds = 60, amount = 1): Promise<number> {
    return defaultRateLimiter.decrement(key, decaySeconds, amount)
  },

  attempts(key: string): Promise<number> {
    return defaultRateLimiter.attempts(key)
  },

  remaining(key: string, maxAttempts: number): Promise<number> {
    return defaultRateLimiter.remaining(key, maxAttempts)
  },

  retriesLeft(key: string, maxAttempts: number): Promise<number> {
    return defaultRateLimiter.retriesLeft(key, maxAttempts)
  },

  availableIn(key: string): Promise<number> {
    return defaultRateLimiter.availableIn(key)
  },

  clear(key: string): Promise<void> {
    return defaultRateLimiter.clear(key)
  },

  resetAttempts(key: string): Promise<void> {
    return defaultRateLimiter.resetAttempts(key)
  },

  for<TContext = unknown>(name: string, limiter: NamedLimiterCallback<TContext>): RateLimiterFacade {
    defaultRateLimiter.for(name, limiter)
    return RateLimiter
  },

  limiter<TContext = unknown>(name: string): NamedLimiterCallback<TContext> | undefined {
    return defaultRateLimiter.limiter<TContext>(name)
  },

  useStore(store: RateLimitStore): void {
    defaultRateLimiter.useStore(store)
  },

  getStore(): RateLimitStore {
    return defaultRateLimiter.getStore()
  },

  resetStore(options: RateLimiterManagerOptions = {}): void {
    defaultRateLimiter = new RateLimiterManager(options)
  },

  clearLimiters(): void {
    defaultRateLimiter.clearLimiters()
  },
}
