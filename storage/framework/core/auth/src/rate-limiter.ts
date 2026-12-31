import { HttpError } from '@stacksjs/error-handling'
import { cacheRedisConnection, scaledLimit } from '@stacksjs/router'
import { RedisClient } from 'bun'

// Rate limiting configuration
const MAX_ATTEMPTS = 5
const LOCKOUT_DURATION = 15 * 60 * 1000 // 15 minutes in milliseconds

/**
 * Failures before a lockout: 5, multiplied by `config.security.rateLimit.scale`
 * (`STACKS_RATE_LIMIT_SCALE`) so a test suite can sign in often without
 * turning the lockout off.
 */
export function maxFailedAttempts(): number {
  return scaledLimit(MAX_ATTEMPTS)
}

export interface RateLimitEntry {
  attempts: number
  lockedUntil: number
}

function recordFailure(current: RateLimitEntry | undefined, now: number): RateLimitEntry | null {
  // A locked key keeps the lockout it has: the caller is refused, not counted.
  if (current && current.lockedUntil > now)
    return null

  const expired = current && current.lockedUntil > 0 && current.lockedUntil <= now
  const entry = current && !expired ? current : { attempts: 0, lockedUntil: 0 }
  entry.attempts++

  if (entry.attempts >= maxFailedAttempts()) {
    entry.lockedUntil = now + LOCKOUT_DURATION
    entry.attempts = 0
  }

  return entry
}

/** One counted failure less. A locked key holds exactly the limit, so it opens again one short of it. */
function releaseFailure(current: RateLimitEntry | undefined, now: number): RateLimitEntry | null {
  if (!current)
    return null
  if (current.lockedUntil > now)
    return { attempts: maxFailedAttempts() - 1, lockedUntil: 0 }

  return current.lockedUntil === 0 && current.attempts > 0 ? { attempts: current.attempts - 1, lockedUntil: 0 } : null
}

/**
 * Pluggable backing store for the auth rate limiter.
 *
 * Methods may be sync or async — the limiter awaits them either way. When
 * `config/cache.ts` uses the Redis driver the limiter counts there (atomic
 * across workers and instances), falling back to this process's memory only
 * while Redis is unreachable. Otherwise it uses the process-local
 * {@link MemoryStore}, which a horizontally-scaled deployment bypasses by
 * spreading attempts across instances: configure Redis, call
 * `RateLimiter.useSharedStore()`, or provide a custom store whose
 * `recordFailedAttempt` operation is atomic.
 */
export interface RateLimiterStore {
  get: (key: string) => Promise<RateLimitEntry | undefined> | RateLimitEntry | undefined
  delete: (key: string) => Promise<void> | void
  /**
   * Must update one failure atomically when the store is shared. Return
   * `false`, counting nothing, when the key is already locked out.
   */
  recordFailedAttempt: (key: string, now: number, ttlMs: number) => Promise<boolean | void> | boolean | void
  /** Take one counted failure back, atomically when the store is shared. Without it the attempt stays counted. */
  releaseAttempt?: (key: string, now: number, ttlMs: number) => Promise<void> | void
  close?: () => Promise<void> | void
}

const INITIAL_EVICTION_SIZE = 10_000
const MAX_ENTRIES = 100_000
const EVICTION_INTERVAL = 5 * 60 * 1000 // Run eviction every 5 minutes

/** Process-local store — the default. */
class MemoryStore implements RateLimiterStore {
  private store = new Map<string, { entry: RateLimitEntry, expiresAt: number }>()
  private lastEviction = Date.now()
  private nextEvictionSize = INITIAL_EVICTION_SIZE

  /**
   * Sweep periodically or after substantial growth, enforcing a hard cap so a
   * spray of random emails/keys cannot exhaust process memory. When over cap,
   * expired entries are dropped first, then the oldest unlocked counters
   * (preserving active lockouts), and finally the oldest entries if needed.
   */
  private evict(force = false): void {
    const now = Date.now()
    const intervalElapsed = now - this.lastEviction >= EVICTION_INTERVAL
    const grew = this.store.size >= this.nextEvictionSize
    if (!force && !intervalElapsed && !grew && this.store.size < MAX_ENTRIES)
      return

    this.lastEviction = now

    for (const [key, value] of this.store) {
      if (value.expiresAt <= now)
        this.store.delete(key)
      else if (value.entry.lockedUntil === 0 && value.entry.attempts === 0)
        this.store.delete(key)
    }

    if (this.store.size >= MAX_ENTRIES) {
      for (const [key, value] of this.store) {
        if (this.store.size < MAX_ENTRIES)
          break

        if (value.entry.lockedUntil <= now)
          this.store.delete(key)
      }

      while (this.store.size >= MAX_ENTRIES) {
        const oldest = this.store.keys().next().value
        if (oldest === undefined) break

        this.store.delete(oldest)
      }
    }

    this.nextEvictionSize = Math.min(MAX_ENTRIES, Math.max(INITIAL_EVICTION_SIZE, this.store.size * 2))
  }

  get(key: string): RateLimitEntry | undefined {
    this.evict()
    const value = this.store.get(key)
    // Respect the TTL on every read, even between periodic cleanup passes.
    // Partial counters also expire; they need not reach lockout first.
    if (value && value.expiresAt <= Date.now()) {
      this.store.delete(key)
      return undefined
    }

    return value?.entry
  }

  set(key: string, entry: RateLimitEntry, ttlMs: number): void {
    if (!this.store.has(key) && this.store.size >= MAX_ENTRIES)
      this.evict(true)
    this.store.set(key, { entry, expiresAt: Date.now() + ttlMs })
  }

  delete(key: string): void {
    this.store.delete(key)
  }

  recordFailedAttempt(key: string, now: number): boolean {
    // No await between reading and writing: simultaneous first attempts must
    // not all observe an absent entry and overwrite each other with count 1.
    const entry = recordFailure(this.get(key), now)
    if (entry)
      this.set(key, entry, LOCKOUT_DURATION)
    return entry !== null
  }

  releaseAttempt(key: string, now: number): void {
    const entry = releaseFailure(this.get(key), now)
    if (entry)
      this.set(key, entry, LOCKOUT_DURATION)
  }
}

export interface RedisRateLimiterStoreOptions {
  url?: string
  prefix?: string
}

const RECORD_FAILURE_SCRIPT = `
local attempts = 0
local locked_until = 0
local raw = redis.call('GET', KEYS[1])
if raw then
  local decoded_ok, decoded = pcall(cjson.decode, raw)
  if decoded_ok and type(decoded) == 'table' then
    attempts = tonumber(decoded.attempts) or 0
    locked_until = tonumber(decoded.lockedUntil) or 0
  end
end
local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local maximum = tonumber(ARGV[3])
if locked_until > now then
  return 0
end
if locked_until > 0 then
  attempts = 0
  locked_until = 0
end
attempts = attempts + 1
if attempts >= maximum then
  locked_until = now + ttl
  attempts = 0
end
redis.call('SET', KEYS[1], cjson.encode({ attempts = attempts, lockedUntil = locked_until }), 'PX', ttl)
return 1
`

const RELEASE_ATTEMPT_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local decoded_ok, decoded = pcall(cjson.decode, raw)
if not decoded_ok or type(decoded) ~= 'table' then
  return 0
end
local attempts = tonumber(decoded.attempts) or 0
local locked_until = tonumber(decoded.lockedUntil) or 0
if locked_until > tonumber(ARGV[1]) then
  attempts = tonumber(ARGV[3])
elseif locked_until > 0 or attempts < 1 then
  return 0
end
redis.call('SET', KEYS[1], cjson.encode({ attempts = attempts - 1, lockedUntil = 0 }), 'PX', tonumber(ARGV[2]))
return 1
`

function redisUrl(options: RedisRateLimiterStoreOptions, configured: Parameters<typeof cacheRedisConnection>[0]): { url: string, prefix: string } {
  if (options.url)
    return { url: options.url, prefix: options.prefix ?? configured?.prefix ?? 'stacks' }

  const connection = cacheRedisConnection(configured)
  if (!connection)
    throw new Error('Shared auth rate limiting requires the Redis cache driver or an explicit Redis URL.')

  return { url: connection.url, prefix: options.prefix ?? connection.prefix }
}

/** Redis-backed store whose Lua update is atomic across workers. */
export class RedisRateLimiterStore implements RateLimiterStore {
  private clientPromise?: Promise<{ client: RedisClient, prefix: string }>

  constructor(private readonly options: RedisRateLimiterStoreOptions = {}) {}

  private async client(): Promise<{ client: RedisClient, prefix: string }> {
    if (!this.clientPromise) {
      this.clientPromise = (async () => {
        const { cache: configured } = await import('@stacksjs/config')
        const resolved = redisUrl(this.options, configured)
        const client = new RedisClient(resolved.url)
        await client.connect()
        return { client, prefix: resolved.prefix }
      })().catch((error) => {
        this.clientPromise = undefined
        throw error
      })
    }
    return this.clientPromise
  }

  private async key(key: string): Promise<{ client: RedisClient, key: string }> {
    const { client, prefix } = await this.client()
    return { client, key: `${prefix}:auth:ratelimit:${key}` }
  }

  async get(key: string): Promise<RateLimitEntry | undefined> {
    const resolved = await this.key(key)
    const raw = await resolved.client.get(resolved.key)
    if (raw == null)
      return undefined

    try {
      const entry = JSON.parse(raw) as Partial<RateLimitEntry>

      if (!Number.isSafeInteger(entry.attempts) || entry.attempts! < 0
        || !Number.isSafeInteger(entry.lockedUntil) || entry.lockedUntil! < 0)
        return undefined

      return { attempts: entry.attempts!, lockedUntil: entry.lockedUntil! }
    }
    catch {
      return undefined
    }
  }

  async set(key: string, entry: RateLimitEntry, ttlMs: number): Promise<void> {
    const resolved = await this.key(key)
    await resolved.client.send('SET', [resolved.key, JSON.stringify(entry), 'PX', String(ttlMs)])
  }

  async delete(key: string): Promise<void> {
    const resolved = await this.key(key)
    await resolved.client.del(resolved.key)
  }

  async recordFailedAttempt(key: string, now: number, ttlMs: number): Promise<boolean> {
    const resolved = await this.key(key)
    const counted = await resolved.client.send('EVAL', [
      RECORD_FAILURE_SCRIPT,
      '1',
      resolved.key,
      String(now),
      String(ttlMs),
      String(maxFailedAttempts()),
    ])
    return Number(counted) === 1
  }

  async releaseAttempt(key: string, now: number, ttlMs: number): Promise<void> {
    const resolved = await this.key(key)
    await resolved.client.send('EVAL', [
      RELEASE_ATTEMPT_SCRIPT,
      '1',
      resolved.key,
      String(now),
      String(ttlMs),
      String(maxFailedAttempts()),
    ])
  }

  async close(): Promise<void> {
    if (!this.clientPromise)
      return

    const { client } = await this.clientPromise
    client.close()
    this.clientPromise = undefined
  }
}

/**
 * The configured shared store, with this process's memory standing in while
 * it errors: a Redis outage weakens the lockout to per-process instead of
 * failing every sign-in. Warns once per outage.
 */
export class FallbackRateLimiterStore implements RateLimiterStore {
  private warned = false

  constructor(private readonly shared: RateLimiterStore, private readonly local: MemoryStore = new MemoryStore()) {}

  private async attempt<T>(primary: () => Promise<T> | T, secondary: () => Promise<T> | T): Promise<T> {
    try {
      const result = await primary()
      this.warned = false
      return result
    }
    catch (error) {
      if (!this.warned) {
        this.warned = true
        console.warn(`[auth] login lockouts fell back to this process's memory: the shared store is unreachable (${error instanceof Error ? error.message : String(error)}).`)
      }

      return secondary()
    }
  }

  async get(key: string): Promise<RateLimitEntry | undefined> {
    return this.attempt(() => this.shared.get(key), () => this.local.get(key))
  }

  async delete(key: string): Promise<void> {
    this.local.delete(key)
    await this.attempt(() => this.shared.delete(key), () => undefined)
  }

  async recordFailedAttempt(key: string, now: number, ttlMs: number): Promise<boolean | void> {
    return this.attempt(() => this.shared.recordFailedAttempt(key, now, ttlMs), () => this.local.recordFailedAttempt(key, now))
  }

  async releaseAttempt(key: string, now: number, ttlMs: number): Promise<void> {
    await this.attempt(() => this.shared.releaseAttempt?.(key, now, ttlMs), () => this.local.releaseAttempt(key, now))
  }

  async close(): Promise<void> {
    await this.shared.close?.()
  }
}

let store: RateLimiterStore | undefined

function replaceStore(next: RateLimiterStore | undefined): void {
  const previous = store
  store = next
  if (previous && previous !== next && previous.close)
    void Promise.resolve(previous.close()).catch(() => {})
}

async function configuredStore(): Promise<RateLimiterStore> {
  if (store)
    return store

  const { cache } = await import('@stacksjs/config')
  store ??= cache.driver === 'redis' ? new FallbackRateLimiterStore(new RedisRateLimiterStore()) : new MemoryStore()
  return store
}

export class RateLimiter {
  /** Swap the backing store (e.g. a Redis/db-backed shared store). */
  static useStore(custom: RateLimiterStore): void {
    replaceStore(custom)
  }

  /** Use a Redis-backed store with an atomic cross-worker failure update. */
  static useSharedStore(options: RedisRateLimiterStoreOptions = {}): void {
    replaceStore(new RedisRateLimiterStore(options))
  }

  /** Reset to the process-local in-memory store (the default). */
  static useMemoryStore(): void {
    replaceStore(new MemoryStore())
  }

  /** Re-read cache configuration before the next limiter operation. */
  static useConfiguredStore(): void {
    replaceStore(undefined)
  }

  static async isRateLimited(email: string): Promise<boolean> {
    email = email.toLowerCase()

    const now = Date.now()
    const userAttempts = await (await configuredStore()).get(email)

    if (!userAttempts)
      return false

    // A stale read must not delete a lockout renewed by another caller.
    // Stores own TTL eviction; recording a failure resets expired counters.
    return userAttempts.lockedUntil > now
  }

  /**
   * Count a failure. `false` means the key was already locked out, so the
   * caller must answer as it answers a locked key: a burst of guesses checked
   * at the same time all pass `isRateLimited` first, and this is where the ones
   * past the limit are told nothing. A guess that turns out right checks
   * `isRateLimited` again before it is believed, for the same reason.
   */
  static async recordFailedAttempt(email: string): Promise<boolean> {
    email = email.toLowerCase()
    const now = Date.now()
    const active = await configuredStore()
    return await active.recordFailedAttempt(email, now, LOCKOUT_DURATION) !== false
  }

  /**
   * Take back an attempt that was counted before it was checked and turned out
   * not to be a wrong guess. Checks that are quick count first: a burst of
   * them would otherwise all be answered before the first one counts.
   */
  static async releaseAttempt(email: string): Promise<void> {
    const active = await configuredStore()
    await active.releaseAttempt?.(email.toLowerCase(), Date.now(), LOCKOUT_DURATION)
  }

  static async resetAttempts(email: string): Promise<void> {
    await (await configuredStore()).delete(email.toLowerCase())
  }

  /**
   * Refuse a locked-out key with a 429. `refused` runs first, only when it is
   * refused: the second-factor checks record the refusal there
   * (stacksjs/stacks#3608).
   */
  static async validateAttempt(email: string, refused?: () => void): Promise<void> {
    if (await this.isRateLimited(email)) {
      refused?.()
      throw new HttpError(429, 'Too many login attempts. Please try again later.')
    }
  }
}
