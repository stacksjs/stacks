/**
 * SQLite cache driver.
 *
 * Persists cache entries in a SQLite table, so what an app computes once and
 * can keep - an elevation profile measured by an external service, a rendered
 * fragment - outlives the process. The memory driver loses everything on a
 * restart, which for an app that deploys several times a day meant every
 * deploy paid for every entry again.
 *
 * Point it at the database file the app already keeps across deploys (its
 * own SQLite database is fine: the table is the driver's alone), or at a
 * file of its own. The table is a key/value/expiry triple:
 *
 *   CREATE TABLE stacks_cache (
 *     cache_key   TEXT PRIMARY KEY,
 *     value       TEXT NOT NULL,     -- JSON-serialized
 *     expires_at  INTEGER NULL       -- epoch ms; NULL = never expires
 *   )
 *
 * Values are JSON-serialized on write and parsed on read. TTLs are in seconds
 * (matching the Stacks cache contract); `0`/omitted means "no expiration".
 *
 * Like the SingleStore driver, the class implements the `CacheBackend`
 * surface `StacksCache` consumes, so it inherits stampede protection and tags.
 */

import { Database } from 'bun:sqlite'
import { EventEmitter } from 'node:events'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { sqliteGlobPattern } from '../sql-like'

export interface SqliteCacheOptions {
  /** The SQLite file holding the cache table. `:memory:` for tests. @default 'storage/framework/cache/cache.sqlite' */
  path?: string
  /** Table used to store cache entries. @default 'stacks_cache' */
  table?: string
  /** Key prefix for namespacing. */
  prefix?: string
  /** Default TTL in seconds (0 = no expiration). @default 0 */
  stdTTL?: number
}

interface CacheStatsShape {
  hits: number
  misses: number
  keys: number
  ksize: number
  vsize: number
}

/** Double-quoted identifier for safe interpolation of the configured table name. */
function quoteIdent(id: string): string {
  return `"${id.replace(/"/g, '""')}"`
}

/** Reject invalid durations before writing, including overflowed epoch values. */
function expiryForSeconds(seconds: number): number | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0)
    throw new RangeError('Cache TTL must be a finite non-negative number of seconds')
  if (seconds === 0) return null
  const expiry = Date.now() + seconds * 1000
  if (!Number.isFinite(expiry) || expiry > Number.MAX_SAFE_INTEGER)
    throw new RangeError('Cache TTL exceeds the supported expiry range')
  return expiry
}

/**
 * Put the file in WAL mode, which lasts with the file, so only its first
 * opener has to. Workers that boot together open a new file together, and
 * SQLite answers every one but the winner of the switch with SQLITE_BUSY at
 * once, without waiting out busy_timeout. By then the winner has switched it,
 * so a loser looks again instead of failing to start.
 */
function useWriteAheadLog(db: Database, waitMs: number): void {
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      const { journal_mode: mode } = db.query('PRAGMA journal_mode').get() as { journal_mode: string }
      if (mode !== 'wal')
        db.run('PRAGMA journal_mode = WAL')
      return
    }
    catch (error) {
      if ((error as { code?: string }).code !== 'SQLITE_BUSY' || Date.now() >= deadline)
        throw error
      Bun.sleepSync(10)
    }
  }
}

export class SqliteCacheStore extends EventEmitter {
  private readonly db: Database
  private readonly qualified: string
  private readonly prefix: string
  private readonly stdTTL: number
  private hits = 0
  private misses = 0

  constructor(options: SqliteCacheOptions = {}) {
    super()
    this.stdTTL = options.stdTTL === undefined ? 0 : options.stdTTL
    expiryForSeconds(this.stdTTL)
    const path = options.path ?? 'storage/framework/cache/cache.sqlite'
    if (path !== ':memory:' && !path.startsWith('file:'))
      mkdirSync(dirname(path), { recursive: true })
    this.db = new Database(path, { create: true })
    // The app may share the file: wait for its writers rather than failing,
    // and let readers proceed beside a writer.
    this.db.run('PRAGMA busy_timeout = 5000')
    if (path !== ':memory:') useWriteAheadLog(this.db, 5000)
    this.qualified = quoteIdent(options.table ?? 'stacks_cache')
    this.prefix = options.prefix ?? ''
    this.db.run(`CREATE TABLE IF NOT EXISTS ${this.qualified} (cache_key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NULL)`)
    const idxName = quoteIdent(`idx_${options.table ?? 'stacks_cache'}_expires_at`)
    this.db.run(`CREATE INDEX IF NOT EXISTS ${idxName} ON ${this.qualified} (expires_at)`)
  }

  private k(key: string): string {
    return this.prefix ? `${this.prefix}:${key}` : key
  }

  /** Convert a seconds TTL into an absolute epoch-ms expiry (or null). */
  private expiryFor(ttl?: number): number | null {
    return expiryForSeconds(ttl === undefined ? this.stdTTL : ttl)
  }

  async get<T>(key: string): Promise<T | undefined> {
    const row = this.db.query(`SELECT value, expires_at FROM ${this.qualified} WHERE cache_key = ?`).get(this.k(key)) as { value: string, expires_at: number | null } | null
    if (!row) {
      this.misses++
      return undefined
    }
    const now = Date.now()
    if (row.expires_at != null && row.expires_at <= now) {
      // Lazily evict expired entries on read.
      this.db.query(`DELETE FROM ${this.qualified} WHERE cache_key = ? AND expires_at <= ?`).run(this.k(key), now)
      this.misses++
      return undefined
    }
    this.hits++
    return JSON.parse(row.value) as T
  }

  async mget<T = unknown, const K extends string = string>(keys: readonly K[]): Promise<Partial<Record<K, T>>> {
    const out: Partial<Record<K, T>> = {}
    for (const key of keys) {
      const value = await this.get<T>(key)
      if (value !== undefined)
        Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true })
    }
    return out
  }

  async set<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    if (value === undefined) {
      this.db.query(`DELETE FROM ${this.qualified} WHERE cache_key = ?`).run(this.k(key))
      return true
    }
    this.db.query(`INSERT INTO ${this.qualified} (cache_key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`)
      .run(this.k(key), JSON.stringify(value), this.expiryFor(ttl))
    return true
  }

  async mset<T>(entries: ReadonlyArray<{ key: string, value: T, ttl?: number }>): Promise<boolean> {
    this.db.transaction(() => {
      for (const entry of entries) {
        if (entry.value === undefined) {
          this.db.query(`DELETE FROM ${this.qualified} WHERE cache_key = ?`).run(this.k(entry.key))
        }
        else {
          this.db.query(`INSERT INTO ${this.qualified} (cache_key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`)
            .run(this.k(entry.key), JSON.stringify(entry.value), this.expiryFor(entry.ttl))
        }
      }
    })()
    return true
  }

  /** get-or-compute: return the cached value, else run `fn`, store, and return it. */
  async fetch<T>(key: string, fn: () => T | Promise<T>, ttl?: number): Promise<T> {
    const existing = await this.get<T>(key)
    if (existing !== undefined)
      return existing
    const computed = await fn()
    if (computed !== undefined)
      await this.set(key, computed, ttl)
    return computed
  }

  async del(keys: string | readonly string[]): Promise<number> {
    const list: readonly string[] = Array.isArray(keys) ? keys : [keys as string]
    if (list.length === 0)
      return 0
    // Chunk binds below SQLite's parameter limit (SQLITE_MAX_VARIABLE_NUMBER)
    // so flushing a large tag never fails with "too many SQL variables".
    const CHUNK = 500
    let total = 0
    for (let i = 0; i < list.length; i += CHUNK) {
      const slice = list.slice(i, i + CHUNK)
      const placeholders = slice.map(() => '?').join(', ')
      total += this.db.query(`DELETE FROM ${this.qualified} WHERE cache_key IN (${placeholders})`).run(...slice.map(key => this.k(key))).changes
    }
    return total
  }

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== undefined
  }

  async flush(): Promise<void> {
    // Equality is case-sensitive even when SQLite LIKE is not.
    if (this.prefix) {
      const prefix = `${this.prefix}:`
      this.db.query(`DELETE FROM ${this.qualified} WHERE substr(cache_key, 1, length(?)) = ?`).run(prefix, prefix)
    }
    else {
      this.db.run(`DELETE FROM ${this.qualified}`)
    }
  }

  async keys(pattern?: string): Promise<string[]> {
    const prefix = this.prefix ? `${this.prefix}:` : ''
    const glob = pattern === undefined ? '*' : sqliteGlobPattern(pattern)
    const rows = this.db.query(`SELECT cache_key FROM ${this.qualified} WHERE substr(cache_key, 1, length(?)) = ? AND substr(cache_key, length(?) + 1) GLOB ? AND (expires_at IS NULL OR expires_at > ?)`)
      .all(prefix, prefix, prefix, glob, Date.now()) as Array<{ cache_key: string }>
    const strip = this.prefix ? this.prefix.length + 1 : 0
    return rows.map(row => (strip ? row.cache_key.slice(strip) : row.cache_key))
  }

  async getTtl(key: string): Promise<number | undefined> {
    const row = this.db.query(`SELECT expires_at FROM ${this.qualified} WHERE cache_key = ?`).get(this.k(key)) as { expires_at: number | null } | null
    if (!row)
      return undefined
    const now = Date.now()
    if (row.expires_at != null && row.expires_at <= now) {
      this.db.query(`DELETE FROM ${this.qualified} WHERE cache_key = ? AND expires_at <= ?`).run(this.k(key), now)
      return undefined
    }
    // Contract mirrors ts-cache: 0 = no expiration, else the expiry in epoch ms.
    return row.expires_at == null ? 0 : row.expires_at
  }

  async ttl(key: string, ttl: number): Promise<boolean> {
    // SQLite counts rows matched, so an expiry the key already carries is
    // still a key that is there (the SingleStore driver has to ask again).
    return this.db.query(`UPDATE ${this.qualified} SET expires_at = ? WHERE cache_key = ? AND (expires_at IS NULL OR expires_at > ?)`)
      .run(this.expiryFor(ttl), this.k(key), Date.now()).changes > 0
  }

  /**
   * Store `value` only if the key is absent or expired; true when it stored.
   * One statement, so two writers (even in two processes) cannot both win.
   */
  async add<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    if (value === undefined)
      return false
    const now = Date.now()
    return this.db.query(`INSERT INTO ${this.qualified} (cache_key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at WHERE ${this.qualified}.expires_at IS NOT NULL AND ${this.qualified}.expires_at <= ?`)
      .run(this.k(key), JSON.stringify(value), this.expiryFor(ttl), now).changes > 0
  }

  /**
   * Add `amount` to an integer, creating it at `amount` (with the default TTL)
   * when absent or expired; an existing key keeps its expiry. Atomic across
   * processes: the read and write run in one immediate transaction.
   */
  async increment(key: string, amount = 1, ttl?: number): Promise<number> {
    if (!Number.isSafeInteger(amount))
      throw new TypeError(`Cannot increment cache key "${key}" by ${amount}: not an integer`)
    const k = this.k(key)
    const step = this.db.transaction((): number => {
      const now = Date.now()
      const row = this.db.query(`SELECT value, expires_at FROM ${this.qualified} WHERE cache_key = ?`).get(k) as { value: string, expires_at: number | null } | null
      if (!row || (row.expires_at != null && row.expires_at <= now)) {
        this.db.query(`INSERT INTO ${this.qualified} (cache_key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`)
          .run(k, JSON.stringify(amount), this.expiryFor(ttl))
        return amount
      }
      const current = JSON.parse(row.value) as unknown
      if (typeof current !== 'number' || !Number.isSafeInteger(current))
        throw new TypeError(`Cannot increment cache key "${key}": its value is not an integer`)
      const next = current + amount
      if (!Number.isSafeInteger(next))
        throw new RangeError(`Cannot increment cache key "${key}": the result is not a safe integer`)
      this.db.query(`UPDATE ${this.qualified} SET value = ? WHERE cache_key = ?`).run(JSON.stringify(next), k)
      return next
    })
    return step.immediate()
  }

  async decrement(key: string, amount = 1): Promise<number> {
    return this.increment(key, -amount)
  }

  /**
   * Atomically delete `key` only if its stored value equals `expectedOwner` and
   * has not expired. Used by `CacheAtomicLock.release()` for cross-process safety.
   */
  async compareAndDelete(key: string, expectedOwner: string): Promise<boolean> {
    return this.db.query(`DELETE FROM ${this.qualified} WHERE cache_key = ? AND value = ? AND (expires_at IS NULL OR expires_at > ?)`)
      .run(this.k(key), JSON.stringify(expectedOwner), Date.now()).changes > 0
  }

  /**
   * Atomically give `key` a new lifetime only if its stored value equals
   * `expectedOwner` and has not expired. Used by `CacheAtomicLock.refresh()`.
   */
  async compareAndExpire(key: string, expectedOwner: string, seconds: number): Promise<boolean> {
    return this.db.query(`UPDATE ${this.qualified} SET expires_at = ? WHERE cache_key = ? AND value = ? AND (expires_at IS NULL OR expires_at > ?)`)
      .run(this.expiryFor(seconds), this.k(key), JSON.stringify(expectedOwner), Date.now()).changes > 0
  }

  /**
   * Delete expired entries from the table (scoped to `prefix` when configured)
   * and return the number of rows removed.
   */
  async prune(): Promise<number> {
    const now = Date.now()
    if (this.prefix) {
      const prefix = `${this.prefix}:`
      return this.db.query(`DELETE FROM ${this.qualified} WHERE substr(cache_key, 1, length(?)) = ? AND expires_at IS NOT NULL AND expires_at <= ?`)
        .run(prefix, prefix, now).changes
    }
    return this.db.query(`DELETE FROM ${this.qualified} WHERE expires_at IS NOT NULL AND expires_at <= ?`)
      .run(now).changes
  }

  /** Alias for {@link prune}. */
  async pruneExpired(): Promise<number> {
    return await this.prune()
  }

  async take<T>(key: string): Promise<T | undefined> {
    const row = this.db.query(`DELETE FROM ${this.qualified} WHERE cache_key = ? RETURNING value, expires_at`)
      .get(this.k(key)) as { value: string, expires_at: number | null } | null
    if (!row || (row.expires_at != null && row.expires_at <= Date.now())) {
      this.misses++
      return undefined
    }
    this.hits++
    return JSON.parse(row.value) as T
  }

  async getStats(): Promise<CacheStatsShape> {
    const prefix = this.prefix ? `${this.prefix}:` : ''
    const row = this.db.query(`SELECT COUNT(*) AS n FROM ${this.qualified} WHERE substr(cache_key, 1, length(?)) = ? AND (expires_at IS NULL OR expires_at > ?)`)
      .get(prefix, prefix, Date.now()) as { n: number } | null
    return { hits: this.hits, misses: this.misses, keys: Number(row?.n ?? 0), ksize: 0, vsize: 0 }
  }

  async close(): Promise<void> {
    this.db.close()
  }
}
