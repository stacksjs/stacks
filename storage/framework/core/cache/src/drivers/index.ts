/**
 * Stacks Cache - Powered by ts-cache
 *
 * A high-performance, type-safe caching system with support for
 * memory and Redis drivers.
 */

import type { CacheDriver, CacheStats } from '@stacksjs/types'
import type { SingleStoreCacheOptions } from './singlestore'
import { config, overridesReady } from '@stacksjs/config'
import { CacheManager, createCache as createTsCache, MemoryDriver, RedisDriver } from '@stacksjs/ts-cache'
import type { CacheOperation } from '../observer'
import { cacheOperationChannel } from '../observer'
import type { DatabaseCacheClient, DatabaseCacheDialect, DatabaseCacheOptions } from './database'
import { DatabaseCacheStore } from './database'
import { SingleStoreCacheStore } from './singlestore'
import type { SqliteCacheOptions } from './sqlite'
import { SqliteCacheStore } from './sqlite'
import type { LruCacheOptions } from './lru'
import { LruCacheStore } from './lru'
import type { FailoverCacheOptions, FailoverStoreInput } from './failover'
import { FailoverCacheStore } from './failover'
import { CacheAtomicLock, serializeExpire, serializeRelease, tryFindRedisDriver, tryRedisLuaExpire, tryRedisLuaRelease } from '../lock'
import type { MemoizableStore } from '../memo'
import { MemoizedCache } from '../memo'

interface FlexibleEnvelope<T> {
  __stacks_flexible__: true
  value: T
  freshUntil: number
  staleUntil: number
}

function isFlexibleEnvelope<T>(value: unknown): value is FlexibleEnvelope<T> {
  return (
    typeof value === 'object'
    && value !== null
    && (value as FlexibleEnvelope<T>).__stacks_flexible__ === true
    && typeof (value as FlexibleEnvelope<T>).freshUntil === 'number'
    && typeof (value as FlexibleEnvelope<T>).staleUntil === 'number'
  )
}

/**
 * Memory cache options
 */
export interface MemoryOptions {
  /**
   * Default TTL in seconds (0 = no expiration)
   */
  stdTTL?: number

  /**
   * Check period for expired keys in seconds
   */
  checkPeriod?: number

  /**
   * Maximum number of keys (-1 = unlimited). At the limit a write evicts the
   * least recently used entry rather than throwing: a bounded memory cache is
   * served by the LRU store.
   */
  maxKeys?: number

  /**
   * Clone values on get/set
   */
  useClones?: boolean

  /**
   * Key prefix for namespacing
   */
  prefix?: string
}

/**
 * Redis cache options
 */
export interface RedisOptions {
  /**
   * Redis connection URL
   */
  url?: string

  /**
   * Redis host
   */
  host?: string

  /**
   * Redis port
   */
  port?: number

  /**
   * Redis username
   */
  username?: string

  /**
   * Redis password
   */
  password?: string

  /**
   * Redis database number
   */
  database?: number

  /**
   * Enable TLS
   */
  tls?: boolean

  /**
   * Default TTL in seconds
   */
  stdTTL?: number

  /**
   * Key prefix for namespacing
   */
  prefix?: string
}

/**
 * Stacks Cache Wrapper
 *
 * Wraps ts-cache's CacheManager to provide a consistent API
 * that matches the Stacks CacheDriver interface.
 */
/**
 * What `StacksCache` needs from the store beneath it: ts-cache's
 * `CacheManager` (memory, Redis) or the SingleStore store.
 *
 * Named so the compiler holds every store to it. The SingleStore store was
 * passed in through `as unknown as CacheManager` and had no `emit`, which
 * `getOrSet` calls after storing a computed value - so every `remember()` on
 * SingleStore wrote its value and then threw a TypeError, and nothing could
 * see it until it ran.
 */
export type CacheBackend = Pick<CacheManager,
  'get' | 'set' | 'has' | 'flush' | 'keys' | 'getTtl' | 'ttl' | 'take' | 'getStats' | 'close' | 'emit' | 'add' | 'increment' | 'decrement'> & {
  mget: <T>(keys: string[]) => Promise<Partial<Record<string, T>>>
  mset: <T>(entries: Array<{ key: string, value: T, ttl?: number }>) => Promise<boolean>
  del: (keys: string | string[]) => Promise<number>
  compareAndDelete?: (key: string, expectedOwner: string) => Promise<boolean>
  compareAndExpire?: (key: string, expectedOwner: string, seconds: number) => Promise<boolean>
  prune?: () => Promise<number>
  pruneExpired?: () => Promise<number>
}

interface ActiveLoad {
  readers: number
  fill?: Promise<unknown>
  flexible?: { background: boolean, promise: Promise<unknown> }
}

export class StacksCache implements CacheDriver {
  private manager: CacheBackend
  // The object identity is the publication token. Keep it only while
  // readers are active, including the initial asynchronous cache lookup.
  private readonly loads = new Map<string, ActiveLoad>()
  private readonly publishing = new Map<string, Promise<boolean>>()

  /**
   * Hard cap on how long a single `getOrSet` fetcher can hold its
   * in-flight slot (stacksjs/stacks#1876 C-2). Default 30s — long
   * enough for a slow cold DB query, short enough that a true hang
   * doesn't strand every future caller for the same key. Override per
   * instance via the optional constructor argument; per-call override
   * isn't exposed yet because no callsite has needed it.
   */
  private readonly inflightTimeoutMs: number

  constructor(manager: CacheBackend, opts: { inflightTimeoutMs?: number } = {}) {
    this.manager = manager
    this.inflightTimeoutMs = opts.inflightTimeoutMs ?? 30_000
  }

  private async withLoad<T>(key: string, read: (load: ActiveLoad) => Promise<T>): Promise<T> {
    const load = this.loads.get(key) ?? { readers: 0 }
    this.loads.set(key, load)
    load.readers++
    try {
      return await read(load)
    }
    finally {
      if (--load.readers === 0 && this.loads.get(key) === load)
        this.loads.delete(key)
    }
  }

  /** @internal Keep memo and tag publication tied to the original read, even across awaits. */
  withCurrentLoad<T>(key: string, read: (isCurrent: () => boolean) => Promise<T>): Promise<T> {
    return this.withLoad(key, load => read(() => this.loads.get(key) === load))
  }

  // Detach outstanding readers synchronously. They still get their result,
  // but a new read cannot join them. Only wait for writes already handed
  // to the backend, never for a slow or hung user callback.
  private async mutate<T>(keys: string[] | undefined, write: () => Promise<T>): Promise<T> {
    if (keys) {
      for (const key of keys)
        this.loads.delete(key)
    }
    else {
      this.loads.clear()
    }
    if (this.publishing.size) {
      const pending = keys ? keys.map(key => this.publishing.get(key)).filter(Boolean) : [...this.publishing.values()]
      if (pending.length)
        await Promise.allSettled(pending)
    }
    return write()
  }

  private async publish(key: string, load: ActiveLoad, value: unknown, ttl?: number): Promise<boolean> {
    const previous = this.publishing.get(key)
    if (previous)
      await previous.catch(() => false)
    if (this.loads.get(key) !== load)
      return false
    const writing = this.manager.set(key, value, ttl)
    this.publishing.set(key, writing)
    try {
      return await writing
    }
    finally {
      if (this.publishing.get(key) === writing)
        this.publishing.delete(key)
    }
  }

  get<T>(key: string): Promise<T | undefined>
  get<T>(key: string, defaultValue: () => T | Promise<T>): Promise<T>
  get<T>(key: string, defaultValue: T): Promise<T>
  async get<T>(key: string, defaultValue?: T | (() => T | Promise<T>)): Promise<T | undefined> {
    let value: T | undefined
    if (!cacheOperationChannel.hasSubscribers) {
      value = await this.manager.get<T>(key)
    }
    else {
      const started = performance.now()
      value = await this.manager.get<T>(key)
      cacheOperationChannel.publish({ type: value === undefined ? 'miss' : 'hit', key, durationMs: performance.now() - started } satisfies CacheOperation)
    }
    if (value !== undefined)
      return value
    if (defaultValue === undefined)
      return undefined
    return typeof defaultValue === 'function' ? await (defaultValue as () => T | Promise<T>)() : defaultValue
  }

  async mget<T = unknown, const K extends string = string>(keys: readonly K[]): Promise<Partial<Record<K, T>>> {
    return await this.manager.mget<T>([...keys]) as Partial<Record<K, T>>
  }

  /**
   * Store `value` at `key`. `ttl` is in **seconds**; `0` means "no
   * expiration" (use `setForever` for clarity). When `ttl` is omitted,
   * the underlying driver's default applies — for both the memory and
   * Redis drivers this is `0` (no expiration) unless `MemoryOptions.stdTTL`
   * or `RedisOptions.stdTTL` was set at driver creation. Pass an
   * explicit `ttl` if you want time-bounded entries; the unspecified
   * default has bitten teams who assumed Laravel-style "60s default"
   * (stacksjs/stacks#1876 C-3).
   */
  async set<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    if (cacheOperationChannel.hasSubscribers)
      cacheOperationChannel.publish({ type: 'write', key, ttl } satisfies CacheOperation)
    return this.mutate([key], () => this.manager.set(key, value, ttl))
  }

  /**
   * Bulk variant of `set`. Same TTL semantics as `set` apply
   * per-entry: omitted = driver default (0 / no expiration unless
   * `stdTTL` is configured); explicit number = seconds; `0` = forever.
   */
  async mset<T>(entries: ReadonlyArray<{ key: string, value: T, ttl?: number }>): Promise<boolean> {
    const list = [...entries]
    return this.mutate(list.map(entry => entry.key), () => this.manager.mset(list))
  }

  async setForever<T>(key: string, value: T): Promise<boolean> {
    return this.set(key, value, 0)
  }

  async getOrSet<T>(key: string, fetcher: () => T | Promise<T>, ttl?: number): Promise<T> {
    return this.withLoad(key, load => this.readOrFill(key, load, fetcher, ttl))
  }

  private async readOrFill<T>(key: string, load: ActiveLoad, fetcher: () => T | Promise<T>, ttl?: number): Promise<T> {
    // First check the cache directly (fast path).
    const observed = cacheOperationChannel.hasSubscribers
    const started = observed ? performance.now() : 0
    const cached = await this.manager.get<T>(key)
    if (cached !== undefined) {
      if (observed)
        cacheOperationChannel.publish({ type: 'hit', key, durationMs: performance.now() - started } satisfies CacheOperation)
      return cached
    }

    // If another caller is already computing this key, wait for that result
    // instead of starting a parallel fetch. This is what stops a cold cache
    // from triggering N database hits when N requests land at the same instant.
    const pending = load.fill
    if (pending) return await (pending as Promise<T>)

    const compute = async (): Promise<T> => {
      const value = await this.fetchValue(`getOrSet('${key}')`, fetcher)
      if (await this.publish(key, load, value, ttl))
        this.manager.emit('fetch', key, value, ttl)
      // The caller that computed the value reports the miss, with the time
      // the fetcher took. Callers that waited on it report nothing.
      if (observed)
        cacheOperationChannel.publish({ type: 'miss', key, ttl, durationMs: performance.now() - started } satisfies CacheOperation)
      return value
    }
    const filling = compute()
    load.fill = filling
    try {
      return await filling
    }
    finally {
      load.fill = undefined
    }
  }

  // Time out only the callback. A timed-out fetch cannot publish, and a
  // backend write that already started must be allowed to finish.
  private async fetchValue<T>(operation: string, callback: () => T | Promise<T>): Promise<T> {
    const timeoutMs = this.inflightTimeoutMs
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`[cache] ${operation} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
    })
    try {
      return await Promise.race([Promise.resolve().then(callback), deadline])
    }
    finally {
      clearTimeout(timer)
    }
  }

  /**
   * Get a cached value or compute and store it (Laravel-style).
   * TTL comes before callback (Laravel convention).
   */
  async remember<T>(key: string, ttl: number, callback: () => T | Promise<T>): Promise<T> {
    return await this.getOrSet(key, callback, ttl)
  }

  /**
   * Get a cached value or compute and store it forever (no expiration).
   *
   * Routes through `getOrSet` with `ttl: 0` so it inherits the same
   * cache-stampede guard — without that, N concurrent callers all see
   * the empty slot, run `callback()` in parallel, and clobber each
   * other on the way back. The TTL of `0` is what every driver
   * interprets as "no expiration".
   */
  async rememberForever<T>(key: string, callback: () => T | Promise<T>): Promise<T> {
    return this.getOrSet(key, callback, 0)
  }

  /**
   * Alias for `rememberForever` (Laravel convention).
   */
  async sear<T>(key: string, callback: () => T | Promise<T>): Promise<T> {
    return await this.rememberForever(key, callback)
  }

  /**
   * Alias for `set` (Laravel convention).
   */
  async put<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    return await this.set(key, value, ttl)
  }

  /**
   * Alias for `del` returning boolean (Laravel convention).
   */
  async forget(key: string): Promise<boolean> {
    const removed = await this.del(key)
    return removed > 0
  }

  /**
   * Stale-While-Revalidate caching (Laravel `Cache::flexible`).
   *
   * Stores `{ value, freshUntil, staleUntil }` with TTL = `staleSeconds`:
   * - If `now < freshUntil`: returns cached value immediately.
   * - If `freshUntil <= now < staleUntil`: returns stale value immediately AND
   *   triggers a singleflight background refresh (deduped across concurrent callers;
   *   errors are caught safely).
   * - If missing or expired (`now >= staleUntil`): awaits `callback()`, stores with
   *   the new freshness window, and returns the fresh value.
   */
  async flexible<T>(key: string, ttl: readonly [number, number], callback: () => T | Promise<T>): Promise<T> {
    const [freshSeconds, staleSeconds] = ttl
    if (typeof freshSeconds !== 'number' || !Number.isFinite(freshSeconds) || freshSeconds < 0)
      throw new RangeError('[cache] flexible() freshSeconds must be a finite non-negative number')
    if (typeof staleSeconds !== 'number' || !Number.isFinite(staleSeconds) || staleSeconds < 0)
      throw new RangeError('[cache] flexible() staleSeconds must be a finite non-negative number')

    const effectiveStale = Math.max(freshSeconds, staleSeconds)
    if (effectiveStale <= 0) {
      // Zero stale window means do not cache — passing 0 to `set()` would store forever.
      return await Promise.resolve().then(callback)
    }
    return this.withLoad(key, async (load) => {
      const cached = await this.manager.get<FlexibleEnvelope<T>>(key)
      const now = Date.now()
      if (isFlexibleEnvelope<T>(cached) && now < cached.staleUntil) {
        if (now >= cached.freshUntil && !load.flexible && this.loads.get(key) === load) {
          // Keep the load alive after the stale reader returns. Refresh
          // failures must never reject that reader or go unhandled.
          void this.withLoad(key, () => this.fillFlexible(key, load, callback, freshSeconds, effectiveStale, true))
            .catch(() => undefined)
        }
        return cached.value
      }

      if (load.flexible && !load.flexible.background)
        return await (load.flexible.promise as Promise<T>)

      // A cold fill supersedes an older refresh even if its callback is
      // still running. Both use the same slot to decide who can publish.
      return this.fillFlexible(key, load, callback, freshSeconds, effectiveStale, false)
    })
  }

  private async fillFlexible<T>(
    key: string,
    load: ActiveLoad,
    callback: () => T | Promise<T>,
    freshSeconds: number,
    staleSeconds: number,
    background: boolean,
  ): Promise<T> {
    const compute = async (): Promise<T> => {
      const value = await this.fetchValue(`flexible('${key}')`, callback)
      if (load.flexible?.promise === pending) {
        const storedAt = Date.now()
        const envelope: FlexibleEnvelope<T> = {
          __stacks_flexible__: true,
          value,
          freshUntil: storedAt + freshSeconds * 1000,
          staleUntil: storedAt + staleSeconds * 1000,
        }
        await this.publish(key, load, envelope, staleSeconds)
      }
      return value
    }

    const pending = compute()
    load.flexible = { background, promise: pending }
    try {
      return await pending
    }
    finally {
      if (load.flexible?.promise === pending)
        load.flexible = undefined
    }
  }

  /**
   * Create an atomic lock backed by this cache store.
   */
  lock(name: string, seconds = 0, owner?: string): CacheAtomicLock {
    return new CacheAtomicLock(this, name, seconds, owner)
  }

  /**
   * Restore an existing atomic lock instance using its owner token (e.g. across
   * queue job boundaries or separate processes).
   */
  restoreLock(name: string, owner: string): CacheAtomicLock {
    return new CacheAtomicLock(this, name, 0, owner)
  }

  /**
   * Return a lightweight per-request memoized wrapper around this cache
   * (or around `store` when provided).
   */
  memo(store?: MemoizableStore): MemoizedCache {
    return new MemoizedCache(store ?? this)
  }

  async del(keys: string | readonly string[]): Promise<number> {
    const list = Array.isArray(keys) ? [...keys] : [keys as string]
    if (cacheOperationChannel.hasSubscribers) {
      for (const key of list)
        cacheOperationChannel.publish({ type: 'forget', key } satisfies CacheOperation)
    }
    return this.mutate(list, () => this.manager.del(Array.isArray(keys) ? list : keys as string))
  }

  async has(key: string): Promise<boolean> {
    return await this.manager.has(key)
  }

  async missing(key: string): Promise<boolean> {
    return !(await this.manager.has(key))
  }

  async remove(key: string): Promise<void> {
    await this.del(key)
  }

  async deleteMany(keys: readonly string[]): Promise<number> {
    return this.del(keys)
  }

  async clear(): Promise<void> {
    await this.flush()
  }

  async flush(): Promise<void> {
    await this.mutate(undefined, () => this.manager.flush())
  }

  async keys(pattern?: string): Promise<string[]> {
    return await this.manager.keys(pattern)
  }

  async getTtl(key: string): Promise<number | undefined> {
    return await this.manager.getTtl(key)
  }

  async ttl(key: string, ttl: number): Promise<boolean> {
    return await this.manager.ttl(key, ttl)
  }

  /**
   * Store a value only if the key is absent (or expired): true when it was
   * stored. Atomic on every driver, Redis and SQL across processes, so two
   * callers racing on one key see exactly one `true`.
   */
  async add<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    return this.mutate([key], () => this.manager.add<T>(key, value, ttl))
  }

  /**
   * Add `amount` (default 1) to an integer and return the result, creating
   * the key at `amount` when absent; an existing key keeps its TTL. Atomic
   * like `add`. Throws when the stored value is not an integer.
   */
  async increment(key: string, amount = 1): Promise<number> {
    return this.mutate([key], () => this.manager.increment(key, amount))
  }

  /** `increment` by `-amount`. */
  async decrement(key: string, amount = 1): Promise<number> {
    return this.mutate([key], () => this.manager.decrement(key, amount))
  }

  take<T>(key: string): Promise<T | undefined>
  take<T>(key: string, defaultValue: () => T | Promise<T>): Promise<T>
  take<T>(key: string, defaultValue: T): Promise<T>
  async take<T>(key: string, defaultValue?: T | (() => T | Promise<T>)): Promise<T | undefined> {
    const value = await this.mutate([key], () => this.manager.take<T>(key))
    if (value !== undefined)
      return value
    if (defaultValue === undefined)
      return undefined
    return typeof defaultValue === 'function' ? await (defaultValue as () => T | Promise<T>)() : defaultValue
  }

  /**
   * Forward driver-native atomic compare-and-delete when supported by the
   * underlying store (SQLite, Database, SingleStore), enabling cross-process
   * safe lock release without check-then-delete races.
   */
  get compareAndDelete(): ((key: string, expectedOwner: string) => Promise<boolean>) | undefined {
    const fn = this.manager.compareAndDelete
    if (typeof fn === 'function')
      return (key: string, expectedOwner: string) => fn.call(this.manager, key, expectedOwner)
    if (tryFindRedisDriver(this)) {
      return async (key: string, expectedOwner: string) => {
        const luaResult = await tryRedisLuaRelease(this, key, expectedOwner)
        if (luaResult !== undefined)
          return luaResult
        return await serializeRelease(key, async () => {
          const current = await this.get<string>(key)
          if (current !== expectedOwner)
            return false
          return (await this.del(key)) > 0
        })
      }
    }
    return undefined
  }

  /**
   * Give `key` a new lifetime only while it holds `expectedOwner`, atomically
   * where the underlying store can. Used by `CacheAtomicLock.refresh()`.
   */
  async compareAndExpire(key: string, expectedOwner: string, seconds: number): Promise<boolean> {
    if (typeof this.manager.compareAndExpire === 'function')
      return await this.manager.compareAndExpire(key, expectedOwner, seconds)
    return await tryRedisLuaExpire(this, key, expectedOwner, seconds)
      ?? await serializeExpire(this, key, expectedOwner, seconds)
  }

  /** Delete expired entries when supported by the underlying store. */
  async prune(): Promise<number> {
    if (typeof this.manager.prune === 'function')
      return await this.manager.prune()
    if (typeof this.manager.pruneExpired === 'function')
      return await this.manager.pruneExpired()
    return 0
  }

  /** Alias for {@link prune}. */
  async pruneExpired(): Promise<number> {
    return await this.prune()
  }

  async getStats(): Promise<CacheStats> {
    const stats = await this.manager.getStats() as Awaited<ReturnType<CacheBackend['getStats']>> & { evictions?: number }
    const total = stats.hits + stats.misses
    return {
      hits: stats.hits,
      misses: stats.misses,
      keys: stats.keys,
      size: stats.ksize + stats.vsize,
      hitRate: total > 0 ? stats.hits / total : 0,
      evictions: stats.evictions ?? 0,
    }
  }

  /** Hits, misses, evictions and size: an alias of `getStats()`. */
  async stats(): Promise<CacheStats> {
    return await this.getStats()
  }

  async close(): Promise<void> {
    await this.mutate(undefined, () => this.manager.close())
  }

  async disconnect(): Promise<void> {
    await this.close()
  }

  /**
   * The store underneath, for advanced usage: a ts-cache `CacheManager` for
   * the memory and Redis drivers, the SingleStore store for that one. Typed as
   * the surface they share, which is all a SingleStore cache has.
   */
  get cacheManager(): CacheBackend {
    return this.manager
  }

  /**
   * Tag-aware writes. Returns a thin wrapper that mirrors the cache API
   * but indexes every write under each tag, so a single
   * `cache.tags(['user:42']).flush()` invalidates every key associated
   * with that tag — no matter what driver they live on.
   *
   * The tag → keys map is kept in cache itself under a reserved prefix
   * so it survives across processes when Redis is the driver. Memory
   * driver gets the same correctness with no persistence guarantee.
   *
   * @example
   * ```ts
   * await cache.tags(['user:42', 'feed']).put('user:42:feed', payload, 300)
   * await cache.tags(['user:42']).flush() // invalidates the feed cache too
   * ```
   */
  tags(tags: readonly string[]): TaggedCache {
    return new TaggedCache(this, tags)
  }
}

/**
 * Tag-scoped wrapper around `StacksCache`. Records every write under
 * the named tag(s) so `flush()` can invalidate cascade-style without the
 * caller having to track keys themselves.
 *
 * LRU entries carry their own tags. Other drivers store a reverse list of
 * scopes per key and one index entry per key under each tag's scope
 * (`__stacks_tag__:<digest>:<key>`), and `flush()` lists the scope. The index
 * used to be one `string[]` per tag, updated by read, add, write: two
 * processes writing to one tag both read it, and the second write dropped the
 * first one's key, so a flush left it cached (stacksjs/stacks#3073). An entry
 * per key has nothing to read first, so there is nothing for another process
 * to lose, and it expires with its key instead of growing for ever.
 *
 * `flush()` uses a per-tag in-process mutex so concurrent flushes don't
 * race-and-lose keys: without it, two parallel flushes could both read
 * the index, both delete, and the second flush would succeed against
 * the now-empty index — leaving any keys added between the two reads
 * orphaned.
 */
export class TaggedCache {
  private static readonly TAG_PREFIX = '__stacks_tag__:'

  /**
   * Per-tag mutex for flushes and the writes they index. Keyed by the
   * tag-index key (not the user tag) so multiple `tags(['a'])` instances
   * share the same lock for `'a'`. Static - ordering is process-global, not
   * instance-local.
   */
  private static readonly flushLocks = new Map<string, Promise<unknown>>()

  constructor(private readonly cache: StacksCache, private readonly tags: readonly string[]) {
    if (!tags || tags.length === 0) {
      throw new Error('cache.tags(...) requires at least one tag')
    }
  }

  /**
   * Where a tag's index entries live. A digest rather than the tag itself, so
   * neither a `:` in a tag nor a glob character in it can make one tag's
   * listing match another tag's entries.
   */
  private tagScope(tag: string): string {
    return `${TaggedCache.TAG_PREFIX}${new Bun.CryptoHasher('sha256').update(tag).digest('hex').slice(0, 32)}:`
  }

  /** Where the whole index for a tag lived before entries were per key. */
  private legacyTagKey(tag: string): string {
    return `${TaggedCache.TAG_PREFIX}${tag}`
  }

  /**
   * Run `work` after everything already queued on this scope's tags, and
   * make later writes and flushes on them wait for it.
   *
   * The index is a read-modify-write, so two writes that both read it before
   * either wrote it back kept only one key, and a flush then left the other
   * in place. Taking the slot synchronously, before the first `await`, also
   * keeps a write ordered against a flush called after it.
   */
  private serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
    const tagKs = this.tags.map(tag => this.tagScope(tag))
    // Disjoint tags can still update the same reverse membership.
    tagKs.push(this.membershipKey(key))
    const before = tagKs.map(tagK => TaggedCache.flushLocks.get(tagK)).filter(lock => lock !== undefined)
    const ours = Promise.all(before.map(lock => lock.catch(() => 0))).then(work)
    for (const tagK of tagKs) TaggedCache.flushLocks.set(tagK, ours)
    return ours.finally(() => {
      for (const tagK of tagKs) {
        if (TaggedCache.flushLocks.get(tagK) === ours) TaggedCache.flushLocks.delete(tagK)
      }
    })
  }

  /**
   * Called through `serialize()`, which orders it against flushes in this
   * process. Written with the key's own TTL, so the entry goes when the key
   * does; `undefined` takes the driver's default, as the key did.
   *
   * `hitExpiresAt` is set for a cache hit: the key's own expiry (0 for never).
   * A hit keeps tags another scope gave the key, and writes nothing when the
   * index already covers it, so reading a cached value stays a read.
   */
  private async indexKey(key: string, ttl?: number, hitExpiresAt?: number): Promise<void> {
    const store = this.cache.cacheManager
    if (store instanceof LruCacheStore)
      return store.addTags(key, this.tags)
    const reverse = this.membershipKey(key)
    const previous = this.readScopes(await this.cache.get(reverse))
    const scopes = new Set(this.tags.map(tag => this.tagScope(tag)))
    if (hitExpiresAt !== undefined) {
      if ([...scopes].every(scope => previous.includes(scope))) {
        const indexExpiresAt = await this.cache.getTtl(reverse)
        if (indexExpiresAt === 0 || (indexExpiresAt !== undefined && hitExpiresAt !== 0 && indexExpiresAt >= hitExpiresAt))
          return
      }
      for (const scope of previous)
        scopes.add(scope)
    }
    else {
      const removed = previous.filter(scope => !scopes.has(scope)).map(scope => scope + key)
      if (removed.length)
        await this.cache.del(removed)
    }
    for (const scope of scopes)
      await this.cache.set(scope + key, key, ttl)
    await this.cache.set(reverse, [...scopes], ttl)
  }

  private readScopes(value: unknown): string[] {
    if (!Array.isArray(value)) return []
    return value.filter(scope => typeof scope === 'string' && /^__stacks_tag__:[0-9a-f]{32}:$/.test(scope))
  }

  private membershipKey(key: string): string {
    return `__stacks_tags__:${key}`
  }

  /** A cache hit keeps its original expiry, regardless of this call's TTL. */
  private async indexCachedKey(key: string, isCurrent: () => boolean): Promise<void> {
    if (!isCurrent()) return
    const expiresAt = await this.cache.getTtl(key)
    if (expiresAt === undefined || !isCurrent()) return
    // Redis reports whole seconds, so its expiry can be rounded down by
    // almost a second. Keep the index slightly longer rather than losing
    // invalidation while the value is still live.
    const ttl = expiresAt === 0 ? 0 : Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000) + 1)
    await this.indexKey(key, ttl, expiresAt)
  }

  async put<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    return this.serialize(key, async () => {
      const ok = await this.cache.set(key, value, ttl)
      if (ok) await this.indexKey(key, ttl)
      return ok
    })
  }

  async set<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    return this.put(key, value, ttl)
  }

  async setForever<T>(key: string, value: T): Promise<boolean> {
    return this.serialize(key, async () => {
      const ok = await this.cache.setForever(key, value)
      if (ok) await this.indexKey(key, 0)
      return ok
    })
  }

  // The callback runs outside the lock, so a slow one cannot hold up
  // flushes of its tags; only the index update waits its turn.
  async remember<T>(key: string, ttl: number, callback: () => T | Promise<T>): Promise<T> {
    return this.cache.withCurrentLoad(key, async (isCurrent) => {
      const value = await this.cache.remember(key, ttl, callback)
      await this.serialize(key, () => this.indexCachedKey(key, isCurrent))
      return value
    })
  }

  async rememberForever<T>(key: string, callback: () => T | Promise<T>): Promise<T> {
    return this.remember(key, 0, callback)
  }

  /** Pass-throughs that don't need indexing — included so the tagged
   *  surface looks like the regular cache for ergonomic chains. */
  get<T>(key: string): Promise<T | undefined>
  get<T>(key: string, defaultValue: () => T | Promise<T>): Promise<T>
  get<T>(key: string, defaultValue: T): Promise<T>
  async get<T>(key: string, defaultValue?: T | (() => T | Promise<T>)): Promise<T | undefined> {
    if (defaultValue === undefined)
      return this.cache.get<T>(key)
    return typeof defaultValue === 'function'
      ? this.cache.get<T>(key, defaultValue as () => T | Promise<T>)
      : this.cache.get<T>(key, defaultValue)
  }
  async has(key: string): Promise<boolean> { return this.cache.has(key) }

  /**
   * Invalidate every key associated with any of this scope's tags, then
   * drop the tag indexes themselves.
   *
   * Per-tag flush is serialized via a static lock map: concurrent
   * flushes against the same tag chain through each other so writes
   * that landed between two parallel flushes aren't dropped on the
   * floor.
   *
   * **Previous race (stacksjs/stacks#1876 C-1):** the get/set on the
   * lock map straddled an `await`, leaving a microtask window where
   * two concurrent callers both observed `undefined` and started
   * parallel flushOne Promises — neither serialized against the other.
   * The "lock" was never enforced. Now: build the chained Promise
   * synchronously between the lock-map get and set so there's no
   * yield window where another caller can squeeze in.
   */
  async flush(): Promise<number> {
    let deleted = 0
    for (const tag of this.tags) {
      const tagK = this.tagScope(tag)

      // Atomic check-and-set on the lock map. We MUST NOT await
      // between `get` and `set` — JS is single-threaded between
      // awaits, so doing both inside the same synchronous turn is the
      // primitive that makes the lock real. The chained promise
      // awaits the existing flush (if any), then runs ours.
      const existing = TaggedCache.flushLocks.get(tagK)
      const ourFlush: Promise<number> = existing
        ? existing.catch(() => 0).then(() => this.doFlushOne(tag))
        : this.doFlushOne(tag)
      TaggedCache.flushLocks.set(tagK, ourFlush)

      try {
        deleted += await ourFlush
      }
      finally {
        // Only clear if we're still the latest flush — a later caller
        // may have replaced the slot before we resolved.
        if (TaggedCache.flushLocks.get(tagK) === ourFlush) {
          TaggedCache.flushLocks.delete(tagK)
        }
      }
    }
    return deleted
  }

  /**
   * Internal: actual flush body for a single tag. Lifted out so
   * `flush()` can compose it into a chained Promise without splitting
   * an inline async IIFE across the lock-map get/set boundary.
   *
   * A key another process tags after the listing keeps its entry, so the
   * next flush still finds it. The array an index used to be is read too,
   * so keys tagged before entries were per key are still flushed.
   */
  /**
   * Non-blocking key scan for tag flushes: uses Redis `SCAN` cursor iteration
   * when backed by Redis so production Redis instances are never stalled by
   * `KEYS *`, and falls back to `this.cache.keys(pattern)` on other drivers.
   */
  private async scanTagEntries(scope: string): Promise<string[]> {
    const driver = tryFindRedisDriver(this.cache) as (ReturnType<typeof tryFindRedisDriver> & {
      client?: { send?: (cmd: string, args: string[]) => Promise<unknown>, scan?: (...args: unknown[]) => Promise<unknown> }
      redis?: { send?: (cmd: string, args: string[]) => Promise<unknown>, scan?: (...args: unknown[]) => Promise<unknown> }
    }) | undefined
    const client = driver?.client ?? driver?.redis
    if (driver && client && typeof client.send === 'function') {
      const rawPrefix = driver.prefix ?? driver.options?.prefix ?? ''
      const prefixWithColon = driver.getFullKey?.('') ?? (rawPrefix ? `${rawPrefix}:` : '')
      const matchPattern = `${prefixWithColon}${scope}*`
      try {
        const found = new Set<string>()
        let cursor = '0'
        do {
          const reply = await client.send('SCAN', [cursor, 'MATCH', matchPattern, 'COUNT', '200'])
          if (!Array.isArray(reply) || reply.length < 2)
            break
          cursor = String(reply[0] ?? '0')
          const batch = Array.isArray(reply[1]) ? reply[1] : []
          for (const rawKey of batch) {
            const keyStr = String(rawKey)
            found.add(prefixWithColon && keyStr.startsWith(prefixWithColon)
              ? keyStr.slice(prefixWithColon.length)
              : keyStr)
          }
        } while (cursor !== '0')
        return [...found]
      }
      catch {
        // Fall through to driver keys() if SCAN is unsupported by a custom stub.
      }
    }
    return await this.cache.keys(`${scope}*`)
  }

  private async doFlushOne(tag: string): Promise<number> {
    const store = this.cache.cacheManager
    if (store instanceof LruCacheStore)
      return this.cache.del(store.taggedKeys(tag))
    const scope = this.tagScope(tag)
    const entries = await this.scanTagEntries(scope)
    const legacy = (await this.cache.get<string[]>(this.legacyTagKey(tag))) ?? []
    const keys = [...new Set([...entries.map(entry => entry.slice(scope.length)), ...legacy])]
    const indexes = new Set([...entries, this.legacyTagKey(tag)])
    let n = 0
    if (keys.length > 0) {
      // Remove every sibling index before this key can be reused. Keep
      // reverse membership on the backend so a different worker can flush.
      const memberships = await this.cache.mget<string[]>(keys.map(key => this.membershipKey(key)))
      for (const key of keys) {
        const reverse = this.membershipKey(key)
        indexes.add(reverse)
        for (const sibling of this.readScopes(memberships[reverse]))
          indexes.add(sibling + key)
      }
      n = await this.cache.del(keys)
    }
    await this.cache.del([...indexes])
    return n
  }
}

/**
 * Create a memory cache driver
 */
export function createMemoryCache(options: MemoryOptions = {}): StacksCache {
  // ts-cache's memory driver throws "Cache max keys amount exceeded" once it
  // is full, turning a full cache into request errors. A bounded memory cache
  // evicts the least recently used entry instead.
  if (options.maxKeys !== undefined && options.maxKeys > 0) {
    return createLruCache({
      maxKeys: options.maxKeys,
      stdTTL: options.stdTTL,
      useClones: options.useClones,
      prefix: options.prefix,
    })
  }
  const manager = createTsCache({
    driver: 'memory',
    stdTTL: options.stdTTL ?? 0,
    checkPeriod: options.checkPeriod ?? 600,
    maxKeys: options.maxKeys ?? -1,
    useClones: options.useClones ?? true,
    prefix: options.prefix,
  })

  return new StacksCache(manager)
}

/**
 * Create a Redis cache driver
 */
export function createRedisCache(options: RedisOptions = {}): StacksCache {
  const manager = createTsCache({
    driver: 'redis',
    url: options.url,
    host: options.host ?? 'localhost',
    port: options.port ?? 6379,
    username: options.username,
    password: options.password,
    database: options.database ?? 0,
    tls: options.tls ?? false,
    stdTTL: options.stdTTL ?? 0,
    prefix: options.prefix,
  })

  return new StacksCache(manager)
}

/**
 * Create a SingleStore cache driver.
 *
 * Wraps a SingleStore-backed store in the same `StacksCache` façade the memory
 * and Redis drivers use, so it inherits the stampede-protection + tag logic.
 * The store implements {@link CacheBackend}, the surface `StacksCache` consumes.
 */
export function createSingleStoreCache(options: SingleStoreCacheOptions = {}): StacksCache {
  const store = new SingleStoreCacheStore(options)
  return new StacksCache(store)
}

/**
 * Create a SQLite cache driver: entries in a table of a SQLite file, so they
 * outlive the process (see ./sqlite). Same `StacksCache` façade as the others.
 */
export function createSqliteCache(options: SqliteCacheOptions = {}): StacksCache {
  return new StacksCache(new SqliteCacheStore(options))
}

/**
 * Create a bounded in-process cache that evicts the least recently used entry
 * beyond `maxKeys` (and `maxBytes` of estimated value size), and never throws
 * for being full. See ./lru for when to use it over memory or Redis.
 */
export function createLruCache(options: LruCacheOptions = {}): StacksCache {
  return new StacksCache(new LruCacheStore(options))
}

/**
 * Create a SQL database cache driver backed by `@stacksjs/database/runtime`
 * (supports SQLite, PostgreSQL, and MySQL).
 */
export function createDatabaseCache(options: DatabaseCacheOptions = {}): StacksCache {
  return new StacksCache(new DatabaseCacheStore(options))
}

/**
 * Create a failover cache driver that tries `stores` in order and seamlessly
 * falls over to the next store when an earlier store throws.
 */
export function createFailoverCache(
  stores: readonly FailoverStoreInput[],
  options: FailoverCacheOptions = {},
): StacksCache {
  return new StacksCache(new FailoverCacheStore(stores, options))
}

export type CacheDriverName = 'memory' | 'redis' | 'database' | 'singlestore' | 'sqlite' | 'lru' | 'failover'

export interface FailoverDriverConfig extends FailoverCacheOptions {
  /** Ordered list of driver names or pre-constructed store instances. */
  stores: ReadonlyArray<Exclude<CacheDriverName, 'failover'> | FailoverStoreInput>
}

/**
 * Create a cache driver based on the specified type
 */
export function createCache(driver: 'memory', options?: MemoryOptions): StacksCache
export function createCache(driver: 'redis', options?: RedisOptions): StacksCache
export function createCache(driver: 'database', options?: DatabaseCacheOptions): StacksCache
export function createCache(driver: 'singlestore', options?: SingleStoreCacheOptions): StacksCache
export function createCache(driver: 'sqlite', options?: SqliteCacheOptions): StacksCache
export function createCache(driver: 'lru', options?: LruCacheOptions): StacksCache
export function createCache(driver: 'failover', options: FailoverDriverConfig): StacksCache
export function createCache(
  driver: CacheDriverName,
  options?: MemoryOptions | RedisOptions | DatabaseCacheOptions | SingleStoreCacheOptions | SqliteCacheOptions | LruCacheOptions | FailoverDriverConfig,
): StacksCache {
  if (driver === 'failover') {
    const cfg = options as FailoverDriverConfig | undefined
    const resolvedStores = (cfg?.stores ?? ['memory']).map((store) => {
      if (typeof store !== 'string')
        return store
      if (store === 'lru') return createLruCache()
      if (store === 'redis') return createRedisCache()
      if (store === 'database') return createDatabaseCache()
      if (store === 'singlestore') return createSingleStoreCache()
      if (store === 'sqlite') return createSqliteCache()
      return createMemoryCache()
    })
    return createFailoverCache(resolvedStores, cfg)
  }
  if (driver === 'database') {
    return createDatabaseCache(options as DatabaseCacheOptions)
  }
  if (driver === 'lru') {
    return createLruCache(options as LruCacheOptions)
  }
  if (driver === 'redis') {
    return createRedisCache(options as RedisOptions)
  }
  if (driver === 'singlestore') {
    return createSingleStoreCache(options as SingleStoreCacheOptions)
  }
  if (driver === 'sqlite') {
    return createSqliteCache(options as SqliteCacheOptions)
  }
  if (driver === 'memory') {
    return createMemoryCache(options as MemoryOptions)
  }
  throw new Error(`[cache] Unsupported cache driver "${String(driver)}". Supported drivers: memory, redis, database, sqlite, singlestore, lru, failover.`)
}

// Default memory cache instance
const defaultMemoryManager = createTsCache({
  driver: 'memory',
  stdTTL: 0,
  checkPeriod: 600,
  maxKeys: -1,
  useClones: true,
})

/**
 * Default memory cache instance
 */
export const memory: StacksCache = new StacksCache(defaultMemoryManager)

/** What `config/cache.ts` holds, as far as choosing a driver goes. */
export interface CacheSettings {
  driver?: CacheDriverName
  prefix?: string
  ttl?: number
  maxKeys?: number
  useClones?: boolean
  drivers?: {
    memory?: MemoryOptions
    redis?: RedisOptions
    database?: DatabaseCacheOptions
    singlestore?: SingleStoreCacheOptions
    sqlite?: SqliteCacheOptions
    lru?: LruCacheOptions
    failover?: FailoverDriverConfig
  }
}

/** The parts of the app's config that name the other Redis namespaces. */
interface RedisNamespaceSettings {
  queue?: { connections?: { redis?: { prefix?: string } }, failed?: { prefix?: string }, batching?: { prefix?: string } }
  realtime?: { server?: { redis?: { prefix?: string } } }
}

/**
 * The other Redis namespaces the framework writes - the queue, failed jobs,
 * batches and realtime - that lie inside the cache's prefix.
 *
 * The Redis cache lists its keys as `<prefix>:*`, so `flush()` deletes, and
 * `keys()` and `getStats()` report, everything below any of these when they
 * share a server. The shipped `stacks` prefix held all four: clearing the
 * cache emptied the job queue (stacksjs/stacks#3075). No prefix at all means
 * the whole database.
 */
export function redisNamespacesInside(cachePrefix: string | undefined, settings: RedisNamespaceSettings = config as RedisNamespaceSettings): string[] {
  const others = [
    settings.queue?.connections?.redis?.prefix,
    settings.queue?.failed?.prefix,
    settings.queue?.batching?.prefix,
    settings.realtime?.server?.redis?.prefix,
  ].filter((prefix): prefix is string => typeof prefix === 'string' && prefix !== '')
  if (!cachePrefix)
    return others
  return others.filter(prefix => prefix === cachePrefix || prefix.startsWith(`${cachePrefix}:`))
}

let warnedAboutNamespaces = false

/**
 * The driver `config/cache.ts` selects, built from its options. Every driver
 * gets the configured `prefix` and `ttl` as its key prefix and default TTL;
 * memory also takes `maxKeys`, `useClones` and `drivers.memory`. Config that
 * sets none of those for memory is the shared `memory` instance itself. `namespaces` is where the other Redis prefixes are read from,
 * the app's config unless given.
 */
export function cacheFromConfig(
  settings: CacheSettings | undefined = (config as { cache?: CacheSettings }).cache,
  namespaces: RedisNamespaceSettings = config as RedisNamespaceSettings,
): StacksCache {
  const shared = { prefix: settings?.prefix, stdTTL: settings?.ttl }
  switch (settings?.driver) {
    case 'failover': {
      const failoverConfig = settings.drivers?.failover
      const storeDefs = failoverConfig?.stores ?? ['memory']
      const resolvedStores = storeDefs.map(store =>
        typeof store === 'string'
          ? cacheFromConfig({ ...settings, driver: store }, namespaces)
          : store,
      )
      return createFailoverCache(resolvedStores, {
        silent: failoverConfig?.silent,
        onFailover: failoverConfig?.onFailover,
      })
    }
    case 'redis': {
      const own = settings.drivers?.redis
      const prefix = settings.prefix ?? own?.prefix
      // An app keeps its own config/cache.ts, so one made before the shipped
      // prefix changed still has `stacks`: say so once rather than flush its
      // queue in silence.
      const inside = redisNamespacesInside(prefix, namespaces)
      if (inside.length > 0 && !warnedAboutNamespaces) {
        warnedAboutNamespaces = true
        console.warn(`[cache] The Redis cache prefix '${prefix ?? ''}' contains ${inside.join(', ')}. On a shared Redis, cache.flush() deletes those keys too. Set a prefix of its own in config/cache.ts, such as 'stacks:cache'.`)
      }
      return createRedisCache({
        ...own,
        prefix,
        stdTTL: settings.ttl ?? own?.stdTTL,
      })
    }
    case 'database': {
      const own = settings.drivers?.database
      return createDatabaseCache({
        ...own,
        prefix: settings.prefix ?? own?.prefix,
        stdTTL: settings.ttl ?? own?.stdTTL,
      })
    }
    case 'singlestore': {
      const own = settings.drivers?.singlestore
      return createSingleStoreCache({
        ...own,
        prefix: settings.prefix ?? own?.prefix,
        stdTTL: settings.ttl ?? own?.stdTTL,
      })
    }
    case 'sqlite': {
      const own = settings.drivers?.sqlite
      return createSqliteCache({
        ...own,
        prefix: settings.prefix ?? own?.prefix,
        stdTTL: settings.ttl ?? own?.stdTTL,
      })
    }
    case 'lru': {
      const own = settings.drivers?.lru
      return createLruCache({
        ...own,
        stdTTL: settings.ttl ?? own?.stdTTL,
        prefix: settings.prefix ?? own?.prefix,
        maxKeys: settings.maxKeys ?? own?.maxKeys,
        useClones: settings.useClones ?? own?.useClones,
      })
    }
    case 'memory': {
      // `ttl`, `prefix`, `maxKeys`, `useClones` and `drivers.memory` mean the same on every driver
      // (stacksjs/stacks#3072). Config that sets none of them keeps the shared instance, so code that
      // reads `memory` directly and an app on a bare `{ driver: 'memory' }` still see one store.
      const own = settings.drivers?.memory
      if (settings.ttl === undefined && settings.prefix === undefined && settings.maxKeys === undefined && settings.useClones === undefined && !own)
        return memory
      return createMemoryCache({
        ...own,
        stdTTL: settings.ttl ?? own?.stdTTL,
        prefix: settings.prefix ?? own?.prefix,
        maxKeys: settings.maxKeys ?? own?.maxKeys,
        useClones: settings.useClones ?? own?.useClones,
      })
    }
    case undefined: {
      const own = settings?.drivers?.memory
      if (settings?.ttl === undefined && settings?.prefix === undefined && settings?.maxKeys === undefined && settings?.useClones === undefined && !own)
        return memory
      return createMemoryCache({
        ...own,
        stdTTL: settings?.ttl ?? own?.stdTTL,
        prefix: settings?.prefix ?? own?.prefix,
        maxKeys: settings?.maxKeys ?? own?.maxKeys,
        useClones: settings?.useClones ?? own?.useClones,
      })
    }
    default:
      throw new Error(`[cache] Unsupported cache driver "${String(settings?.driver)}". Supported drivers: memory, redis, database, sqlite, singlestore, lru, failover.`)
  }
}

let configured: StacksCache | null = null
let configLoaded = false
void Promise.resolve(overridesReady).then(() => { configLoaded = true }, () => { configLoaded = true })

/**
 * Forget the resolved driver (tests, or after changing the cache config), and
 * whether the namespace warning was given, so a changed config is warned about
 * again.
 */
export function resetConfiguredCache(): void {
  configured = null
  warnedAboutNamespaces = false
}

function configuredCache(): StacksCache {
  if (configured)
    return configured
  // Until the app's own config/cache.ts has loaded, `config` answers with the
  // framework defaults, which select memory: answer from memory, but do not
  // settle on it, or an early read would decide for the life of the process.
  if (!configLoaded)
    return memory
  configured = cacheFromConfig()
  return configured
}

/**
 * Default cache instance: the driver `config/cache.ts` selects.
 *
 * It used to be the memory instance whatever the config said, so an app that
 * chose `driver: 'redis'` - or `'sqlite'`, to keep entries across deploys -
 * still lost every entry on a restart and kept one cache per worker. Resolved
 * on first use, so importing the package opens no connection. A plain object
 * with a method per operation, so it can be spied on like any other.
 */
export class ConfiguredCache implements CacheDriver {
  get<T>(key: string): Promise<T | undefined>
  get<T>(key: string, defaultValue: () => T | Promise<T>): Promise<T>
  get<T>(key: string, defaultValue: T): Promise<T>
  get<T>(key: string, defaultValue?: T | (() => T | Promise<T>)): Promise<T | undefined> {
    if (defaultValue === undefined)
      return configuredCache().get<T>(key)
    return typeof defaultValue === 'function'
      ? configuredCache().get<T>(key, defaultValue as () => T | Promise<T>)
      : configuredCache().get<T>(key, defaultValue)
  }
  mget<T = unknown, const K extends string = string>(keys: readonly K[]): Promise<Partial<Record<K, T>>> { return configuredCache().mget<T, K>(keys) }
  set<T>(key: string, value: T, ttl?: number): Promise<boolean> { return configuredCache().set(key, value, ttl) }
  put<T>(key: string, value: T, ttl?: number): Promise<boolean> { return configuredCache().put(key, value, ttl) }
  mset<T>(entries: ReadonlyArray<{ key: string, value: T, ttl?: number }>): Promise<boolean> { return configuredCache().mset(entries) }
  setForever<T>(key: string, value: T): Promise<boolean> { return configuredCache().setForever(key, value) }
  getOrSet<T>(key: string, fetcher: () => T | Promise<T>, ttl?: number): Promise<T> { return configuredCache().getOrSet(key, fetcher, ttl) }
  del(keys: string | readonly string[]): Promise<number> { return configuredCache().del(keys) }
  forget(key: string): Promise<boolean> { return configuredCache().forget(key) }
  has(key: string): Promise<boolean> { return configuredCache().has(key) }
  missing(key: string): Promise<boolean> { return configuredCache().missing(key) }
  remove(key: string): Promise<void> { return configuredCache().remove(key) }
  deleteMany(keys: readonly string[]): Promise<number> { return configuredCache().deleteMany(keys) }
  clear(): Promise<void> { return configuredCache().clear() }
  flush(): Promise<void> { return configuredCache().flush() }
  keys(pattern?: string): Promise<string[]> { return configuredCache().keys(pattern) }
  getTtl(key: string): Promise<number | undefined> { return configuredCache().getTtl(key) }
  ttl(key: string, ttl: number): Promise<boolean> { return configuredCache().ttl(key, ttl) }
  take<T>(key: string): Promise<T | undefined>
  take<T>(key: string, defaultValue: () => T | Promise<T>): Promise<T>
  take<T>(key: string, defaultValue: T): Promise<T>
  take<T>(key: string, defaultValue?: T | (() => T | Promise<T>)): Promise<T | undefined> {
    if (defaultValue === undefined)
      return configuredCache().take<T>(key)
    return typeof defaultValue === 'function'
      ? configuredCache().take<T>(key, defaultValue as () => T | Promise<T>)
      : configuredCache().take<T>(key, defaultValue)
  }
  add<T>(key: string, value: T, ttl?: number): Promise<boolean> { return configuredCache().add<T>(key, value, ttl) }
  increment(key: string, amount?: number): Promise<number> { return configuredCache().increment(key, amount) }
  decrement(key: string, amount?: number): Promise<number> { return configuredCache().decrement(key, amount) }
  remember<T>(key: string, ttl: number, callback: () => T | Promise<T>): Promise<T> { return configuredCache().remember(key, ttl, callback) }
  rememberForever<T>(key: string, callback: () => T | Promise<T>): Promise<T> { return configuredCache().rememberForever(key, callback) }
  sear<T>(key: string, callback: () => T | Promise<T>): Promise<T> { return configuredCache().sear(key, callback) }
  flexible<T>(key: string, ttl: readonly [number, number], callback: () => T | Promise<T>): Promise<T> { return configuredCache().flexible(key, ttl, callback) }
  lock(name: string, seconds?: number, owner?: string): CacheAtomicLock { return configuredCache().lock(name, seconds, owner) }
  restoreLock(name: string, owner: string): CacheAtomicLock { return configuredCache().restoreLock(name, owner) }
  memo(store?: MemoizableStore): MemoizedCache { return configuredCache().memo(store) }
  getStats(): Promise<CacheStats> { return configuredCache().getStats() }
  stats(): Promise<CacheStats> { return configuredCache().stats() }
  prune(): Promise<number> { return configuredCache().prune() }
  pruneExpired(): Promise<number> { return configuredCache().pruneExpired() }
  get compareAndDelete(): ((key: string, expectedOwner: string) => Promise<boolean>) | undefined { return configuredCache().compareAndDelete }
  compareAndExpire(key: string, expectedOwner: string, seconds: number): Promise<boolean> { return configuredCache().compareAndExpire(key, expectedOwner, seconds) }
  close(): Promise<void> { return configuredCache().close() }
  disconnect(): Promise<void> { return configuredCache().disconnect() }
  tags(tags: readonly string[]): TaggedCache { return configuredCache().tags(tags) }
}

export const cache: ConfiguredCache = new ConfiguredCache()

// Re-export the SQL / SingleStore / SQLite / LRU / Failover stores + options
export type { DatabaseCacheClient, DatabaseCacheDialect, DatabaseCacheOptions } from './database'
export { DatabaseCacheStore } from './database'
export type { SingleStoreCacheOptions } from './singlestore'
export { SingleStoreCacheStore } from './singlestore'
export type { SqliteCacheOptions } from './sqlite'
export { SqliteCacheStore } from './sqlite'
export type { LruCacheOptions, LruCacheStats } from './lru'
export { estimateSize, LruCacheStore } from './lru'
export type { FailoverCacheOptions, FailoverStoreInput } from './failover'
export { FailoverCacheStore } from './failover'

// Re-export ts-cache utilities for advanced usage
export {
  CacheManager,
  MemoryDriver,
  RedisDriver,
} from '@stacksjs/ts-cache'

// Re-export patterns and utilities
export {
  // Patterns
  CacheAsidePattern,
  MultiLevelPattern,
  RefreshAheadPattern,
  WriteThroughPattern,
  // Utilities
  BatchOperations,
  CacheInvalidation,
  CacheLock,
  CircuitBreaker,
  memoize,
  RateLimiter,
} from '@stacksjs/ts-cache'
