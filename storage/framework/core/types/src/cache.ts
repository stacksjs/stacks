/**
 * Cache Options - Configuration for the caching system
 */
export interface CacheOptions {
  /**
   * **Cache Driver**
   *
   * The cache driver that will be used by your application to store
   * cached data. Supports 'memory', 'lru', 'redis', 'sqlite', 'singlestore' and 'failover'.
   *
   * The 'singlestore' driver persists cache entries in a SingleStore
   * rowstore table (with epoch-based TTL) — useful when you want a single
   * SingleStore cluster to back both your primary data and your cache.
   *
   * @default "memory"
   */
  driver: 'memory' | 'redis' | 'database' | 'singlestore' | 'sqlite' | 'lru' | 'failover'

  /**
   * **Cache Prefix**
   *
   * The prefix used when storing items in the cache. Useful when
   * multiple applications share the same cache driver.
   *
   * @default "stacks:cache"
   */
  prefix: string

  /**
   * **Cache TTL**
   *
   * Default time to live for items stored in the cache (in seconds).
   * Use 0 for no expiration.
   *
   * @default 3600
   */
  ttl: number

  /**
   * **Max Keys**
   *
   * Maximum number of keys to store in the cache.
   * Use -1 for unlimited.
   *
   * @default -1
   */
  maxKeys?: number

  /**
   * **Use Clones**
   *
   * Whether to clone values when getting/setting.
   * Disable for better performance with immutable data.
   *
   * @default true
   */
  useClones?: boolean

  /**
   * **Driver-specific configurations**
   */
  drivers: {
    redis?: {
      /**
       * Redis connection URL
       * @example "redis://localhost:6379"
       */
      url?: string

      /**
       * Redis Host
       * @default "localhost"
       */
      host: string

      /**
       * Redis Port
       * @default 6379
       */
      port: number

      /**
       * Redis Username
       */
      username?: string

      /**
       * Redis Password
       */
      password?: string

      /**
       * Redis Database number
       * @default 0
       */
      database?: number

      /**
       * Enable TLS
       * @default false
       */
      tls?: boolean
    }

    memory?: {
      /**
       * Maximum number of keys (-1 = unlimited). At the limit a write evicts
       * the least recently used entry instead of throwing.
       * @default -1
       */
      maxKeys?: number

      /**
       * Check period for expired keys (in seconds)
       * @default 600
       */
      checkPeriod?: number

      /**
       * Delete keys on expire
       * @default true
       */
      deleteOnExpire?: boolean
    }

    singlestore?: {
      /**
       * SingleStore host (MySQL wire protocol)
       * @default "127.0.0.1"
       */
      host?: string

      /**
       * SingleStore port
       * @default 3306
       */
      port?: number

      /**
       * SingleStore username
       * @default "root"
       */
      username?: string

      /**
       * SingleStore password
       */
      password?: string

      /**
       * Database that holds the cache table
       * @default "stacks"
       */
      database?: string

      /**
       * Table used to store cache entries
       * @default "stacks_cache"
       */
      table?: string

      /**
       * Enable TLS (required by managed SingleStore / Helios)
       * @default false
       */
      ssl?: boolean
    }

    sqlite?: {
      /**
       * The SQLite file holding the cache table. Point it at a file the
       * deploy keeps (beside the app's database), so entries outlive it.
       * @default "storage/framework/cache/cache.sqlite"
       */
      path?: string

      /**
       * Table used to store cache entries
       * @default "stacks_cache"
       */
      table?: string
    }

    /**
     * Bounded in-process cache: beyond `maxKeys` entries (or `maxBytes` of
     * estimated value size) a write evicts the least recently used entry,
     * never throwing. For hot per-process data that is cheap to recompute;
     * use Redis or SQLite for entries shared between processes or kept
     * across restarts.
     */
    lru?: {
      /**
       * Maximum number of entries
       * @default 1000
       */
      maxKeys?: number

      /**
       * Maximum total estimated value size in bytes (0 = no byte limit)
       * @default 0
       */
      maxBytes?: number

      /** Estimate a value's size in bytes. Defaults to its JSON length in UTF-16 bytes. */
      sizeOf?: (value: unknown) => number

      /**
       * Clone values on the way in and out
       * @default true
       */
      useClones?: boolean
    }

    /**
     * Ordered failover cache driver: tries each configured store in order and
     * falls over seamlessly if a store throws.
     */
    failover?: {
      /**
       * Ordered list of store names to try (e.g. `['redis', 'sqlite', 'memory']`)
       */
      stores?: ReadonlyArray<'memory' | 'redis' | 'singlestore' | 'sqlite' | 'lru' | 'database'>

      /**
       * Suppress warning logs when failing over to the next store
       * @default false
       */
      silent?: boolean
    }
  }
}

export type CacheConfig = Partial<CacheOptions>

/**
 * Cache Driver Interface - Defines the API for all cache implementations
 */
export interface CacheDriver {
  /**
   * Get a cached value, optionally returning a non-nullable default (or lazily computed fallback) on miss.
   */
  get: {
    <T>(key: string): Promise<T | undefined>
    <T>(key: string, defaultValue: () => T | Promise<T>): Promise<T>
    <T>(key: string, defaultValue: T): Promise<T>
  }

  /**
   * Get multiple cached values
   */
  mget: <T = unknown, const K extends string = string>(keys: readonly K[]) => Promise<Partial<Record<K, T>>>

  /**
   * Set a cached value with optional TTL (in seconds)
   */
  set: <T>(key: string, value: T, ttl?: number) => Promise<boolean>

  /**
   * Set multiple cached values
   */
  mset: <T>(entries: ReadonlyArray<{ key: string, value: T, ttl?: number }>) => Promise<boolean>

  /**
   * Set a cached value that never expires
   */
  setForever: <T>(key: string, value: T) => Promise<boolean>

  /**
   * Get a value or set it if not cached
   */
  getOrSet: <T>(key: string, fetcher: () => T | Promise<T>, ttl?: number) => Promise<T>

  /**
   * Delete one or more keys
   */
  del: (keys: string | readonly string[]) => Promise<number>

  /**
   * Check if a key exists
   */
  has: (key: string) => Promise<boolean>

  /**
   * Check if a key is missing
   */
  missing: (key: string) => Promise<boolean>

  /**
   * Delete a single key (alias for del)
   */
  remove: (key: string) => Promise<void>

  /**
   * Delete multiple keys
   */
  deleteMany: (keys: readonly string[]) => Promise<number>

  /**
   * Clear all cached values
   */
  clear: () => Promise<void>

  /**
   * Clear all cached values (alias for clear)
   */
  flush: () => Promise<void>

  /**
   * Get all keys matching a pattern
   */
  keys: (pattern?: string) => Promise<string[]>

  /**
   * Get the TTL of a key (in seconds)
   */
  getTtl: (key: string) => Promise<number | undefined>

  /**
   * Set/update the TTL of a key
   */
  ttl: (key: string, ttl: number) => Promise<boolean>

  /**
   * Get a value and delete it atomically, optionally returning a non-nullable default on miss.
   */
  take: {
    <T>(key: string): Promise<T | undefined>
    <T>(key: string, defaultValue: () => T | Promise<T>): Promise<T>
    <T>(key: string, defaultValue: T): Promise<T>
  }

  /**
   * Store a value only if the key is absent or expired; true when stored.
   * Atomic, across processes on shared drivers.
   */
  add: <T>(key: string, value: T, ttl?: number) => Promise<boolean>

  /** Atomically add `amount` (default 1) to an integer, creating it when absent; returns the result. */
  increment: (key: string, amount?: number) => Promise<number>

  /** Atomically subtract `amount` (default 1); returns the result. */
  decrement: (key: string, amount?: number) => Promise<number>

  /**
   * Get a cached value or compute and store it (Laravel-style).
   * TTL comes before callback (Laravel convention).
   */
  remember: <T>(key: string, ttl: number, callback: () => T | Promise<T>) => Promise<T>

  /**
   * Get a cached value or compute and store it forever (no expiration).
   */
  rememberForever: <T>(key: string, callback: () => T | Promise<T>) => Promise<T>

  /**
   * Get cache statistics
   */
  getStats: () => Promise<CacheStats>

  /**
   * Hits, misses, evictions and size (alias of `getStats`).
   */
  stats: () => Promise<CacheStats>

  /**
   * Close the cache connection
   */
  close: () => Promise<void>

  /**
   * Disconnect from the cache (alias for close)
   */
  disconnect: () => Promise<void>

  /**
   * Tag-aware writes. The returned scope mirrors the cache API but
   * indexes every write under the supplied tag(s) so a single
   * `flush()` can invalidate cascading entries together.
   *
   * @example
   * ```ts
   * await cache.tags(['user:42']).put('user:42:feed', payload, 300)
   * await cache.tags(['user:42']).flush()
   * ```
   */
  tags?: (tags: readonly string[]) => TaggedCacheScope
}

/**
 * Returned by `cache.tags(tags)`. Tag-scoped writes/reads with a
 * cascading `flush()`.
 */
export interface TaggedCacheScope {
  put: <T>(key: string, value: T, ttl?: number) => Promise<boolean>
  set: <T>(key: string, value: T, ttl?: number) => Promise<boolean>
  setForever: <T>(key: string, value: T) => Promise<boolean>
  remember: <T>(key: string, ttl: number, callback: () => T | Promise<T>) => Promise<T>
  rememberForever: <T>(key: string, callback: () => T | Promise<T>) => Promise<T>
  get: {
    <T>(key: string): Promise<T | undefined>
    <T>(key: string, defaultValue: () => T | Promise<T>): Promise<T>
    <T>(key: string, defaultValue: T): Promise<T>
  }
  has: (key: string) => Promise<boolean>
  flush: () => Promise<number>
}

/**
 * Cache Statistics
 */
export interface CacheStats {
  hits: number
  misses: number
  keys: number
  size?: number
  hitRate?: number
  /** Entries pushed out by a bounded driver's `maxKeys` or `maxBytes`. */
  evictions?: number
}
