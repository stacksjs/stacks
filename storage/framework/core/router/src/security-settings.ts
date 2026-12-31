import type { ClientAddressOptions } from '@stacksjs/bun-router'
import type { StorageProvider } from 'ts-rate-limiter'
import process from 'node:process'
import { clientAddress as resolveClientAddress } from '@stacksjs/bun-router'
import { config } from '@stacksjs/config/runtime'

/**
 * The `config/security.ts` settings the request layer reads on every request:
 * the rate-limit scale, the trusted proxies behind `clientAddress()`, and the
 * shared store rate limits count in.
 */

/**
 * The multiplier applied to every application rate limit and the login
 * lockout. `STACKS_RATE_LIMIT_SCALE` wins over `config.security.rateLimit.scale`;
 * anything that is not a positive finite number reads as 1.
 */
export function rateLimitScale(): number {
  const fromEnv = process.env.STACKS_RATE_LIMIT_SCALE
  const raw = fromEnv !== undefined && fromEnv !== '' ? Number(fromEnv) : (config.security as { rateLimit?: { scale?: unknown } } | undefined)?.rateLimit?.scale
  const scale = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(scale) && scale > 0 ? scale : 1
}

/** `max` under the configured scale, never below 1. */
export function scaledLimit(max: number): number {
  if (!Number.isFinite(max) || max <= 0)
    return 1

  return Math.max(1, Math.floor(max * rateLimitScale()))
}

/**
 * `config.security.trustedProxies`, or undefined for bun-router's default
 * (loopback, private and link-local networks). A non-array is ignored with
 * the default kept, rather than trusting everything or nothing by accident.
 * `'*'` trusts every peer.
 */
export function trustedProxies(): readonly string[] | undefined {
  const configured = (config.security as { trustedProxies?: unknown } | undefined)?.trustedProxies
  if (!Array.isArray(configured))
    return undefined

  return configured
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .flatMap(entry => entry.trim() === '*' ? ['0.0.0.0/0', '::/0'] : [entry.trim()])
}

/**
 * The client's address, believing forwarding headers only from the proxies
 * `config.security.trustedProxies` names (default: loopback and private
 * networks). Explicit `options` win. This is what `@stacksjs/router` exports
 * as `clientAddress`, shadowing bun-router's config-unaware export.
 */
export function clientAddress(req: Request, options?: ClientAddressOptions): string | null {
  if (options)
    return resolveClientAddress(req, options)

  const proxies = trustedProxies()
  return resolveClientAddress(req, proxies ? { trustedProxies: proxies } : undefined)
}

interface CacheSettings {
  driver?: string
  prefix?: string
  drivers?: { redis?: { url?: string, host?: string, port?: number, username?: string, password?: string, database?: number, tls?: boolean } }
}

/**
 * The Redis URL and key prefix of the configured cache, or null when the
 * cache is not Redis. Shared by every limiter that must count across
 * processes (this package's and `@stacksjs/auth`'s lockout).
 */
export function cacheRedisConnection(cache: CacheSettings | undefined = (config as { cache?: CacheSettings }).cache): { url: string, prefix: string } | null {
  const redis = cache?.drivers?.redis
  if (cache?.driver !== 'redis' || !redis)
    return null

  const prefix = cache.prefix ?? 'stacks'
  if (redis.url)
    return { url: redis.url, prefix }

  const protocol = redis.tls ? 'rediss' : 'redis'
  const credentials = redis.username
    ? `${encodeURIComponent(redis.username)}:${encodeURIComponent(redis.password ?? '')}@`
    : redis.password
      ? `:${encodeURIComponent(redis.password)}@`
      : ''
  const database = redis.database == null ? '' : `/${redis.database}`
  return { url: `${protocol}://${credentials}${redis.host ?? '127.0.0.1'}:${redis.port ?? 6379}${database}`, prefix }
}

let warnedSharedStore = false

function warnSharedStoreOnce(error: unknown): void {
  if (warnedSharedStore)
    return

  warnedSharedStore = true
  console.warn(`[router] rate limits fell back to this process's memory: the configured Redis cache is unreachable (${error instanceof Error ? error.message : String(error)}). Limits are per process until it recovers.`)
}

/**
 * A ts-rate-limiter storage that counts in the shared store and falls back
 * to process memory when the shared store errors, so a Redis outage weakens
 * limits to per-process instead of failing every rate-limited request.
 */
export function fallbackStorage(shared: StorageProvider, local: StorageProvider): StorageProvider {
  async function attempt<T>(primary: () => Promise<T>, secondary: () => Promise<T>): Promise<T> {
    try {
      return await primary()
    }
    catch (error) {
      warnSharedStoreOnce(error)
      return secondary()
    }
  }

  return {
    increment: (key, windowMs) => attempt(() => shared.increment(key, windowMs), () => local.increment(key, windowMs)),
    reset: key => attempt(() => shared.reset(key), () => local.reset(key)),
    getCount: key => attempt(() => shared.getCount?.(key) ?? Promise.resolve(0), () => local.getCount?.(key) ?? Promise.resolve(0)),
    dispose: () => {
      shared.dispose?.()
      local.dispose?.()
    },
  }
}

interface RateLimitCacheStore {
  get: <T = unknown>(key: string) => Promise<T | undefined | null> | T | undefined | null
  set: (key: string, value: unknown, ttlSeconds?: number) => Promise<unknown> | unknown
  del?: (key: string) => Promise<unknown> | unknown
  delete?: (key: string) => Promise<unknown> | unknown
}

interface CacheRateLimitEntry {
  count: number
  resetTime: number
}

/**
 * `ts-rate-limiter` `StorageProvider` adapter backed by any `@stacksjs/cache`
 * store (such as `'database'`, `'sqlite'`, or `'singlestore'`) so rate limits
 * are shared across worker processes even without Redis.
 */
export class CacheRateLimitStorage implements StorageProvider {
  private readonly store: RateLimitCacheStore & { increment?: (key: string, amount?: number, ttlSeconds?: number) => Promise<number> | number }
  private readonly keyPrefix: string
  private readonly keyLocks = new Map<string, Promise<unknown>>()

  constructor(store: RateLimitCacheStore, options: { keyPrefix?: string } = {}) {
    this.store = store
    this.keyPrefix = options.keyPrefix ?? 'stacks:ratelimit:'
  }

  private fullKey(key: string): string {
    return `${this.keyPrefix}${key}`
  }

  private runLocked<T>(storageKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.keyLocks.get(storageKey) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => gate, () => gate)
    this.keyLocks.set(storageKey, tail)
    return prev.catch(() => {}).then(async () => {
      try {
        return await fn()
      }
      finally {
        release()
        if (this.keyLocks.get(storageKey) === tail)
          this.keyLocks.delete(storageKey)
      }
    })
  }

  private readonly activeWindowMs = new Map<string, number>()

  private trackWindow(storageKey: string, windowMs: number): void {
    const normalized = Math.max(1, windowMs)

    if (!this.activeWindowMs.has(storageKey) && this.activeWindowMs.size >= 50_000) {
      const oldest = this.activeWindowMs.keys().next().value
      if (oldest !== undefined)
        this.activeWindowMs.delete(oldest)
    }

    this.activeWindowMs.set(storageKey, normalized)
  }

  async increment(key: string, windowMs: number): Promise<{ count: number, resetTime: number }> {
    const storageKey = this.fullKey(key)
    const normalizedWindowMs = Math.max(1, windowMs)
    const ttlSeconds = Math.max(1, Math.ceil(normalizedWindowMs / 1000))
    // Use the backing store's atomic increment primitive when available (SQLite/DB/Redis)
    // so concurrent workers never suffer read-modify-write lost updates.
    if (typeof this.store.increment === 'function') {
      const prevWindow = this.activeWindowMs.get(storageKey)
      this.trackWindow(storageKey, normalizedWindowMs)

      if (prevWindow !== normalizedWindowMs) {
        // Persist windowMs in the shared store so reset()/getCount() on other
        // workers know which bucket to address.
        await Promise.resolve(this.store.set(`${storageKey}:meta`, normalizedWindowMs, Math.max(ttlSeconds * 2, 3600))).catch(() => {})
      }

      const windowBucket = Math.floor(Date.now() / normalizedWindowMs)
      const bucketKey = `${storageKey}:w:${windowBucket}`
      const count = await this.store.increment(bucketKey, 1, ttlSeconds)
      return { count, resetTime: (windowBucket + 1) * normalizedWindowMs }
    }

    return await this.runLocked(storageKey, async () => {
      const now = Date.now()
      const raw = await this.store.get<CacheRateLimitEntry | string>(storageKey)
      let existing: CacheRateLimitEntry | null = null

      if (typeof raw === 'string') {
        try {
          const parsed = JSON.parse(raw) as CacheRateLimitEntry
          if (parsed && typeof parsed.count === 'number' && typeof parsed.resetTime === 'number')
            existing = parsed
        }
        catch {
          existing = null
        }
      }
      else if (raw && typeof raw === 'object' && typeof raw.count === 'number' && typeof raw.resetTime === 'number') {
        existing = raw
      }

      const next: CacheRateLimitEntry = existing && existing.resetTime > now
        ? { count: existing.count + 1, resetTime: existing.resetTime }
        : { count: 1, resetTime: now + normalizedWindowMs }

      const nextTtl = Math.max(1, Math.ceil((next.resetTime - now) / 1000))
      await this.store.set(storageKey, next, nextTtl)
      return next
    })
  }

  async reset(key: string): Promise<void> {
    const storageKey = this.fullKey(key)
    const delKey = async (k: string) => {
      if (typeof this.store.del === 'function')
        await this.store.del(k)
      else if (typeof this.store.delete === 'function')
        await this.store.delete(k)
    }

    await delKey(storageKey)
    let windowMs = this.activeWindowMs.get(storageKey)

    if (windowMs === undefined) {
      const storedWindow = await Promise.resolve(this.store.get<number | string>(`${storageKey}:meta`)).catch(() => null)
      const parsed = Number(storedWindow)
      if (Number.isFinite(parsed) && parsed > 0)
        windowMs = parsed
    }

    if (windowMs !== undefined) {
      const currentBucket = Math.floor(Date.now() / windowMs)
      await delKey(`${storageKey}:w:${currentBucket}`)
      await delKey(`${storageKey}:w:${currentBucket - 1}`)
      await delKey(`${storageKey}:meta`)
      this.activeWindowMs.delete(storageKey)
    }
  }

  async getCount(key: string): Promise<number> {
    const storageKey = this.fullKey(key)
    let windowMs = this.activeWindowMs.get(storageKey)

    if (typeof this.store.increment === 'function' && windowMs === undefined) {
      const storedWindow = await Promise.resolve(this.store.get<number | string>(`${storageKey}:meta`)).catch(() => null)
      const parsed = Number(storedWindow)

      if (Number.isFinite(parsed) && parsed > 0) {
        windowMs = parsed
        this.trackWindow(storageKey, windowMs)
      }
    }

    if (typeof this.store.increment === 'function' && windowMs !== undefined) {
      const bucket = Math.floor(Date.now() / windowMs)
      const bucketRaw = await this.store.get<number | string>(`${storageKey}:w:${bucket}`)

      if (bucketRaw !== null && bucketRaw !== undefined) {
        const parsed = Number(bucketRaw)
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
      }

      return 0
    }

    const raw = await this.store.get<CacheRateLimitEntry | string>(storageKey)
    if (!raw)
      return 0

    const entry = typeof raw === 'string'
      ? (() => { try { return JSON.parse(raw) as CacheRateLimitEntry } catch { return null } })()
      : raw
    if (!entry || typeof entry.count !== 'number' || typeof entry.resetTime !== 'number')
      return 0

    return entry.resetTime > Date.now() ? entry.count : 0
  }
}

let sharedStorage: Promise<StorageProvider | null> | undefined

const SHARED_CACHE_DRIVERS = new Set(['database', 'sqlite', 'singlestore'])

/**
 * The storage route and action rate limits count in: the configured Redis
 * cache or shared cache driver (`database`, `sqlite`, `singlestore`) so a
 * limit holds across every process and instance, otherwise null for
 * ts-rate-limiter's in-memory default.
 */
export function sharedRateLimitStorage(): Promise<StorageProvider | null> {
  if (!sharedStorage) {
    const pending = (async () => {
      const cacheCfg = (config as { cache?: CacheSettings }).cache
      const connection = cacheRedisConnection(cacheCfg)

      if (connection) {
        const [{ RedisClient }, { MemoryStorage, RedisStorage }] = await Promise.all([import('bun'), import('ts-rate-limiter')])
        const client = new RedisClient(connection.url)
        const shared = new RedisStorage({ client, keyPrefix: `${connection.prefix}:ratelimit:` })
        return fallbackStorage(shared, new MemoryStorage())
      }

      if (cacheCfg?.driver && SHARED_CACHE_DRIVERS.has(cacheCfg.driver)) {
        const [{ cache }, { MemoryStorage }] = await Promise.all([import('@stacksjs/cache'), import('ts-rate-limiter')])
        const prefix = cacheCfg.prefix ?? 'stacks'
        const shared = new CacheRateLimitStorage(cache as unknown as RateLimitCacheStore, {
          keyPrefix: `${prefix}:ratelimit:`,
        })
        return fallbackStorage(shared, new MemoryStorage())
      }

      return null
    })()
    sharedStorage = pending.catch((err) => {
      if (sharedStorage === pending)
        sharedStorage = undefined
      throw err
    })
  }

  return sharedStorage
}

/**
 * Count route and action rate limits in `storage` (any ts-rate-limiter
 * `StorageProvider`: a database-backed one, a test double), or `null` for
 * process memory. Call `resetRateLimiters()` afterwards so limiters already
 * built pick it up.
 */
export function useRateLimitStorage(storage: StorageProvider | null): void {
  sharedStorage = Promise.resolve(storage)
}

/** Forget the resolved store (tests, or after changing the cache config). */
export function resetSharedRateLimitStorage(): void {
  sharedStorage = undefined
  warnedSharedStore = false
}
