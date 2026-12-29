/**
 * SingleStore cache driver.
 *
 * Persists cache entries in a SingleStore rowstore table so a single
 * SingleStore cluster can back both an app's primary data and its cache.
 * SingleStore speaks the MySQL wire protocol, so we connect with Bun's built-in
 * `SQL` over `mysql://` and use `ON DUPLICATE KEY UPDATE` upserts.
 *
 * The table shape is a simple key/value/expiry triple:
 *
 *   CREATE ROWSTORE TABLE stacks_cache (
 *     cache_key   VARCHAR(255) NOT NULL,
 *     value       LONGTEXT NOT NULL,        -- JSON-serialized
 *     expires_at  BIGINT NULL,              -- epoch ms; NULL = never expires
 *     long_key    TEXT NULL,                -- the key, when over 255 characters
 *     PRIMARY KEY (cache_key)
 *   )
 *
 * Values are JSON-serialized on write and parsed on read. TTLs are in seconds
 * (matching the Stacks cache contract); `0`/omitted means "no expiration".
 *
 * The class implements the subset of `ts-cache`'s `CacheManager` surface that
 * `StacksCache` consumes (`CacheBackend`: get/mget/set/mset/del/has/flush/keys/
 * getTtl/ttl/take/getStats/close/emit), so it can be dropped into `new StacksCache(store)`
 * and inherit all of the stampede-protection + tag logic for free.
 */

import { EventEmitter } from 'node:events'
import { SQL } from 'bun'
import { escapeLike, likePattern } from '../sql-like'
import { assertCachePrefix, ensureLongKeyColumn, storedKey } from '../long-keys'

export interface SingleStoreCacheOptions {
  /** SingleStore host (MySQL wire protocol). @default '127.0.0.1' */
  host?: string
  /** SingleStore port. @default 3306 */
  port?: number
  /** SingleStore username. @default 'root' */
  username?: string
  /** SingleStore password. */
  password?: string
  /** Database holding the cache table. @default 'stacks' */
  database?: string
  /** Table used to store cache entries. @default 'stacks_cache' */
  table?: string
  /** Enable TLS (required by managed SingleStore / Helios). @default false */
  ssl?: boolean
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

/** Backticked identifier for safe interpolation of the configured table name. */
function quoteIdent(id: string): string {
  return `\`${id.replace(/`/g, '``')}\``
}

/**
 * An `EventEmitter`, as ts-cache's `CacheManager` is: `StacksCache` emits a
 * `fetch` event through its store when it computes a value, and listeners can
 * subscribe to it the same way on every driver.
 */
export class SingleStoreCacheStore extends EventEmitter {
  private readonly sql: SQL
  private readonly table: string
  private readonly qualified: string
  private readonly prefix: string
  private readonly stdTTL: number
  private ready: Promise<void> | null = null
  private longKeys = false

  private hits = 0
  private misses = 0

  constructor(options: SingleStoreCacheOptions = {}) {
    super()
    const {
      host = '127.0.0.1',
      port = 3306,
      username = 'root',
      password = '',
      database = 'stacks',
      table = 'stacks_cache',
      ssl = false,
    } = options

    this.table = table
    this.qualified = quoteIdent(table)
    this.prefix = options.prefix ?? ''
    assertCachePrefix(this.prefix)
    this.stdTTL = options.stdTTL ?? 0

    const user = encodeURIComponent(username)
    const auth = password ? `${user}:${encodeURIComponent(password)}` : user
    const authority = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
    const query = ssl ? '?ssl=true' : ''
    this.sql = new SQL(`mysql://${auth}@${authority}:${port}/${encodeURIComponent(database)}${query}`)
  }

  /** Lazily create the cache table on first use (idempotent). */
  private async ensureReady(): Promise<void> {
    if (!this.ready) {
      this.ready = this.sql.unsafe(
        `CREATE ROWSTORE TABLE IF NOT EXISTS ${this.qualified} (`
        + ` cache_key VARCHAR(255) NOT NULL,`
        + ` value LONGTEXT NOT NULL,`
        + ` expires_at BIGINT NULL,`
        + ` long_key TEXT NULL,`
        + ` PRIMARY KEY (cache_key),`
        + ` KEY idx_expires_at (expires_at)`
        + ` )`,
      ).then(async () => {
        this.longKeys = await ensureLongKeyColumn({
          run: (sql, params) => this.sql.unsafe(sql, params as unknown[]),
          rows: result => Array.isArray(result) ? result : [],
          dialect: 'mysql',
          table: this.table,
          qualified: this.qualified,
          alter: true,
        })
      }).catch((error) => {
        this.ready = null
        throw error
      })
    }
    await this.ready
  }

  /** The key as its row has it. */
  private k(key: string): string {
    return storedKey(this.fullKey(key)).stored
  }

  private fullKey(key: string): string {
    return this.prefix ? `${this.prefix}:${key}` : key
  }

  /** `INSERT` for one entry, up to its `VALUES`, with the parameters it takes. */
  private insertion(verb: string, key: string, serialized: string, expiresAt: number | null): { sql: string, params: unknown[] } {
    const { stored, long } = storedKey(this.fullKey(key))
    const params: unknown[] = long === undefined ? [stored, serialized, expiresAt] : [stored, serialized, expiresAt, long]
    return {
      sql: `${verb} INTO ${this.qualified} (cache_key, value, expires_at${long === undefined ? '' : ', long_key'}) VALUES (${params.map(() => '?').join(', ')})`,
      params,
    }
  }

  private nowMs(): number {
    return Date.now()
  }

  /** Convert a seconds TTL into an absolute epoch-ms expiry (or null). */
  private expiryFor(ttl?: number): number | null {
    const seconds = ttl ?? this.stdTTL
    if (!seconds || seconds <= 0)
      return null
    return this.nowMs() + seconds * 1000
  }

  async get<T>(key: string): Promise<T | undefined> {
    await this.ensureReady()
    const rows = await this.sql.unsafe(
      `SELECT value, expires_at FROM ${this.qualified} WHERE cache_key = ? LIMIT 1`,
      [this.k(key)],
    ) as Array<{ value: string, expires_at: number | null }>

    const row = rows[0]
    if (!row) {
      this.misses++
      return undefined
    }
    if (row.expires_at != null && row.expires_at <= this.nowMs()) {
      // Lazily evict expired entries on read, fenced by expires_at so a
      // concurrent writer's fresh entry is never deleted.
      await this.sql.unsafe(
        `DELETE FROM ${this.qualified} WHERE cache_key = ? AND expires_at IS NOT NULL AND expires_at <= ?`,
        [this.k(key), this.nowMs()],
      )
      this.misses++
      return undefined
    }
    this.hits++
    return JSON.parse(row.value) as T
  }

  async mget<T = unknown, const K extends string = string>(keys: readonly K[]): Promise<Partial<Record<K, T>>> {
    const out: Partial<Record<K, T>> = {}
    if (keys.length === 0)
      return out
    await this.ensureReady()
    const now = this.nowMs()
    const uniqueKeys = [...new Set(keys)]
    const prefixed = uniqueKeys.map(k => this.k(k))
    const byPrefixed = new Map<string, { value: string, expires_at: number | null }>()
    const CHUNK = 500
    for (let i = 0; i < prefixed.length; i += CHUNK) {
      const slice = prefixed.slice(i, i + CHUNK)
      const placeholders = slice.map(() => '?').join(', ')
      const rows = await this.sql.unsafe(
        `SELECT cache_key, value, expires_at FROM ${this.qualified} WHERE cache_key IN (${placeholders})`,
        slice,
      ) as Array<{ cache_key: string, value: string, expires_at: number | null }>
      for (const row of rows)
        byPrefixed.set(row.cache_key, row)
    }

    const expired: string[] = []
    for (const key of keys) {
      const row = byPrefixed.get(this.k(key))
      if (!row) {
        this.misses++
        continue
      }
      if (row.expires_at != null && row.expires_at <= now) {
        expired.push(this.k(key))
        this.misses++
        continue
      }
      this.hits++
      Object.defineProperty(out, key, {
        value: JSON.parse(row.value) as T,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }

    if (expired.length > 0) {
      const uniqueExpired = [...new Set(expired)]
      for (let i = 0; i < uniqueExpired.length; i += CHUNK) {
        const slice = uniqueExpired.slice(i, i + CHUNK)
        const placeholders = slice.map(() => '?').join(', ')
        await this.sql.unsafe(
          `DELETE FROM ${this.qualified} WHERE cache_key IN (${placeholders}) AND expires_at IS NOT NULL AND expires_at <= ?`,
          [...slice, now],
        )
      }
    }
    return out
  }

  async set<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    await this.ensureReady()
    if (value === undefined || (ttl !== undefined && ttl < 0)) {
      await this.del(key)
      return true
    }
    const serialized = JSON.stringify(value)
    const expiresAt = this.expiryFor(ttl)
    const insertion = this.insertion('INSERT', key, serialized, expiresAt)
    await this.sql.unsafe(
      `${insertion.sql} ON DUPLICATE KEY UPDATE value = VALUES(value), expires_at = VALUES(expires_at)`,
      insertion.params,
    )
    return true
  }

  async mset<T>(entries: ReadonlyArray<{ key: string, value: T, ttl?: number }>): Promise<boolean> {
    for (const e of entries)
      await this.set(e.key, e.value, e.ttl)
    return true
  }

  /** get-or-compute: return the cached value, else run `fn`, store, and return it. */
  async fetch<T>(key: string, fn: () => T | Promise<T>, ttl?: number): Promise<T> {
    const existing = await this.get<T>(key)
    if (existing !== undefined)
      return existing
    const computed = await fn()
    await this.set(key, computed, ttl)
    return computed
  }

  async del(keys: string | readonly string[]): Promise<number> {
    await this.ensureReady()
    const list: readonly string[] = Array.isArray(keys) ? keys : [keys as string]
    if (list.length === 0)
      return 0
    const CHUNK = 500
    let total = 0
    for (let i = 0; i < list.length; i += CHUNK) {
      const slice = list.slice(i, i + CHUNK)
      const placeholders = slice.map(() => '?').join(', ')
      const result = await this.sql.unsafe(
        `DELETE FROM ${this.qualified} WHERE cache_key IN (${placeholders})`,
        slice.map(k => this.k(k)),
      ) as { affectedRows?: number, count?: number, changes?: number } | Array<unknown>
      const meta = result as { affectedRows?: number, count?: number, changes?: number } | undefined
      const affected = typeof meta?.affectedRows === 'number'
        ? meta.affectedRows
        : (typeof meta?.count === 'number'
            ? meta.count
            : (typeof meta?.changes === 'number' ? meta.changes : 0))
      total += affected
    }
    return total
  }

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== undefined
  }

  async flush(): Promise<void> {
    await this.ensureReady()
    // TRUNCATE is the fast path; scope to the prefix when one is configured so
    // a shared cache table isn't wiped for every namespace. The prefix is
    // matched literally: `_` and `%` in it were wildcards, so `tenant_1` also
    // matched `tenantX1:...` and its flush deleted that namespace's keys.
    if (this.prefix) {
      await this.sql.unsafe(
        `DELETE FROM ${this.qualified} WHERE cache_key LIKE ?`,
        [`${escapeLike(this.prefix)}:%`],
      )
    }
    else {
      await this.sql.unsafe(`TRUNCATE TABLE ${this.qualified}`)
    }
  }

  async keys(pattern?: string): Promise<string[]> {
    await this.ensureReady()
    // Translate a glob-ish `*` pattern into SQL LIKE, escaping LIKE wildcards
    // (`%`, `_`, `\`) in both the prefix and pattern so only `*` acts as wildcard.
    const like = `${this.prefix ? `${escapeLike(this.prefix)}:` : ''}${pattern === undefined ? '%' : likePattern(pattern)}`
    const column = this.longKeys ? 'COALESCE(long_key, cache_key)' : 'cache_key'
    const rows = await this.sql.unsafe(
      `SELECT ${column} AS cache_key FROM ${this.qualified} WHERE ${column} LIKE ? AND (expires_at IS NULL OR expires_at > ?)`,
      [like, this.nowMs()],
    ) as Array<{ cache_key: string }>
    const strip = this.prefix ? this.prefix.length + 1 : 0
    return rows.map(r => (strip ? r.cache_key.slice(strip) : r.cache_key))
  }

  async getTtl(key: string): Promise<number | undefined> {
    await this.ensureReady()
    const now = this.nowMs()
    const rows = await this.sql.unsafe(
      `SELECT expires_at FROM ${this.qualified} WHERE cache_key = ? LIMIT 1`,
      [this.k(key)],
    ) as Array<{ expires_at: number | null }>
    const row = rows[0]
    if (!row)
      return undefined
    if (row.expires_at != null && row.expires_at <= now)
      return undefined
    // Contract mirrors ts-cache: 0 = no expiration, else remaining epoch ms.
    return row.expires_at == null ? 0 : row.expires_at
  }

  async ttl(key: string, ttl: number): Promise<boolean> {
    await this.ensureReady()
    const now = this.nowMs()
    const expiresAt = this.expiryFor(ttl)
    const result = await this.sql.unsafe(
      `UPDATE ${this.qualified} SET expires_at = ? WHERE cache_key = ? AND (expires_at IS NULL OR expires_at > ?)`,
      [expiresAt, this.k(key), now],
    ) as { affectedRows?: number }
    if ((result.affectedRows ?? 0) > 0)
      return true

    /*
     * A count of zero does not mean the key is missing.
     *
     * The MySQL wire protocol reports rows CHANGED, not rows MATCHED, so
     * writing an expiry a key already carries reports zero - and
     * `ttl(key, 0)` on a key that never had one writes NULL over NULL, which
     * is the most ordinary call there is. Measured over that protocol,
     * `ttl(key, 60)` answered true and an immediate repeat answered false,
     * for a key sitting in the table with exactly the requested expiry
     * (stacksjs/stacks#2639).
     *
     * The question this method is being asked is whether the key is there, so
     * ask that. Only the zero path pays for the extra read.
     */
    const rows = await this.sql.unsafe(
      `SELECT 1 FROM ${this.qualified} WHERE cache_key = ? AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`,
      [this.k(key), now],
    ) as Array<unknown>
    return Array.isArray(rows) && rows.length > 0
  }

  /**
   * Store `value` only if the key is absent or expired; true when it stored.
   * An expired row is cleared first (fenced on its expiry); `INSERT IGNORE`
   * then lets exactly one of two racing writers win.
   */
  async add<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    await this.ensureReady()
    await this.sql.unsafe(
      `DELETE FROM ${this.qualified} WHERE cache_key = ? AND expires_at IS NOT NULL AND expires_at <= ?`,
      [this.k(key), this.nowMs()],
    )
    const insertion = this.insertion('INSERT IGNORE', key, JSON.stringify(value), this.expiryFor(ttl))
    const result = await this.sql.unsafe(insertion.sql, insertion.params) as { affectedRows?: number }
    return (result.affectedRows ?? 0) > 0
  }

  /**
   * Atomically delete `key` only if its stored value matches `expectedOwner`
   * and has not expired. Used by `CacheAtomicLock.release()`.
   */
  async compareAndDelete(key: string, expectedOwner: string): Promise<boolean> {
    await this.ensureReady()
    const result = await this.sql.unsafe(
      `DELETE FROM ${this.qualified} WHERE cache_key = ? AND value = ? AND (expires_at IS NULL OR expires_at > ?)`,
      [this.k(key), JSON.stringify(expectedOwner), this.nowMs()],
    ) as { affectedRows?: number }
    return (result.affectedRows ?? 0) > 0
  }

  /**
   * Atomically give `key` a new lifetime only if its stored value equals
   * `expectedOwner` and has not expired. Used by `CacheAtomicLock.refresh()`.
   */
  async compareAndExpire(key: string, expectedOwner: string, seconds: number): Promise<boolean> {
    await this.ensureReady()
    const result = await this.sql.unsafe(
      `UPDATE ${this.qualified} SET expires_at = ? WHERE cache_key = ? AND value = ? AND (expires_at IS NULL OR expires_at > ?)`,
      [this.expiryFor(seconds), this.k(key), JSON.stringify(expectedOwner), this.nowMs()],
    ) as { affectedRows?: number }
    // MySQL reports no change when the new expiry equals the old one.
    return (result.affectedRows ?? 0) > 0 || await this.get<string>(key) === expectedOwner
  }

  /**
   * Remove expired rows (scoped to `prefix` when configured).
   */
  async prune(): Promise<number> {
    await this.ensureReady()
    const now = this.nowMs()
    const result = this.prefix
      ? await this.sql.unsafe(
          `DELETE FROM ${this.qualified} WHERE cache_key LIKE ? AND expires_at IS NOT NULL AND expires_at <= ?`,
          [`${escapeLike(this.prefix)}:%`, now],
        ) as { affectedRows?: number }
      : await this.sql.unsafe(
          `DELETE FROM ${this.qualified} WHERE expires_at IS NOT NULL AND expires_at <= ?`,
          [now],
        ) as { affectedRows?: number }
    return result.affectedRows ?? 0
  }

  /** Alias for {@link prune}. */
  async pruneExpired(): Promise<number> {
    return await this.prune()
  }

  /**
   * Add `amount` to an integer atomically (using a transaction with `FOR UPDATE`
   * when supported by the SQL client), creating it at `amount` when absent or
   * expired; an existing key keeps its expiry.
   */
  async increment(key: string, amount = 1): Promise<number> {
    if (!Number.isSafeInteger(amount))
      throw new TypeError(`Cannot increment cache key "${key}" by ${amount}: not an integer`)
    await this.ensureReady()
    const fullKey = this.k(key)

    const runStep = async (runner: { unsafe: (q: string, p?: unknown[]) => Promise<unknown> }): Promise<number> => {
      const now = this.nowMs()
      const defaultExpiry = this.expiryFor(undefined)
      const cold = this.insertion('INSERT IGNORE', key, JSON.stringify(amount), defaultExpiry)
      const inserted = await runner.unsafe(cold.sql, cold.params) as { affectedRows?: number, changes?: number }
      if (Number(inserted?.affectedRows ?? inserted?.changes ?? 0) > 0)
        return amount

      const existing = await runner.unsafe(
        `SELECT value, expires_at FROM ${this.qualified} WHERE cache_key = ? LIMIT 1 FOR UPDATE`,
        [fullKey],
      ) as Array<{ value: string, expires_at: number | null }>
      const current = existing[0]
      if (!current || (current.expires_at != null && current.expires_at <= now)) {
        const insertion = this.insertion('INSERT', key, JSON.stringify(amount), defaultExpiry)
        await runner.unsafe(
          insertion.sql
          + ` ON DUPLICATE KEY UPDATE value = VALUES(value), expires_at = VALUES(expires_at)`,
          insertion.params,
        )
        return amount
      }
      if (!/^-?\d+$/.test(current.value.trim()) || !Number.isSafeInteger(Number(current.value)))
        throw new TypeError(`Cannot increment cache key "${key}": its value is not an integer`)
      const next = Number(current.value) + amount
      if (!Number.isSafeInteger(next))
        throw new RangeError(`Cannot increment cache key "${key}": the result is not a safe integer`)
      await runner.unsafe(
        `UPDATE ${this.qualified} SET value = ? WHERE cache_key = ?`,
        [JSON.stringify(next), fullKey],
      )
      return next
    }

    const sqlAny = this.sql as unknown as { begin?: <T>(fn: (tx: { unsafe: (q: string, p?: unknown[]) => Promise<unknown> }) => Promise<T>) => Promise<T> }
    if (typeof sqlAny.begin === 'function') {
      return await sqlAny.begin(async tx => await runStep(tx))
    }

    // Fallback when running over a lightweight/mocked SQL client without `begin`:
    // validate then perform the single-statement upsert + read.
    const now = this.nowMs()
    const existing = await this.sql.unsafe(
      `SELECT value, expires_at FROM ${this.qualified} WHERE cache_key = ? LIMIT 1`,
      [fullKey],
    ) as Array<{ value: string, expires_at: number | null }>
    const current = existing[0]
    if (current && (current.expires_at == null || current.expires_at > now)) {
      if (!/^-?\d+$/.test(current.value.trim()) || !Number.isSafeInteger(Number(current.value)))
        throw new TypeError(`Cannot increment cache key "${key}": its value is not an integer`)
    }
    const expired = `(expires_at IS NOT NULL AND expires_at <= ${Number(now)})`
    const insertion = this.insertion('INSERT', key, JSON.stringify(amount), this.expiryFor(undefined))
    await this.sql.unsafe(
      insertion.sql
      + ` ON DUPLICATE KEY UPDATE value = IF(${expired}, VALUES(value), CAST(CAST(value AS SIGNED) + ? AS CHAR)),`
      + ` expires_at = IF(${expired}, VALUES(expires_at), expires_at)`,
      [...insertion.params, amount],
    )
    const rows = await this.sql.unsafe(`SELECT value FROM ${this.qualified} WHERE cache_key = ? LIMIT 1`, [fullKey]) as Array<{ value: string }>
    const next = Number(rows[0]?.value)
    if (!Number.isSafeInteger(next))
      throw new TypeError(`Cannot increment cache key "${key}": its value is not an integer`)
    return next
  }

  async decrement(key: string, amount = 1): Promise<number> {
    return this.increment(key, -amount)
  }

  /**
   * Atomically read and remove `key` using compare-and-delete so two concurrent
   * callers cannot both claim the same value and a newer write is never clobbered.
   */
  async take<T>(key: string): Promise<T | undefined> {
    await this.ensureReady()
    const fullKey = this.k(key)
    const now = this.nowMs()
    const rows = await this.sql.unsafe(
      `SELECT value, expires_at FROM ${this.qualified} WHERE cache_key = ? LIMIT 1`,
      [fullKey],
    ) as Array<{ value: string, expires_at: number | null }>
    const row = rows[0]
    if (!row || (row.expires_at != null && row.expires_at <= now)) {
      this.misses++
      return undefined
    }
    const deleted = await this.sql.unsafe(
      `DELETE FROM ${this.qualified} WHERE cache_key = ? AND value = ? AND (expires_at IS NULL OR expires_at > ?)`,
      [fullKey, row.value, now],
    ) as { affectedRows?: number }
    if ((deleted.affectedRows ?? 0) === 0) {
      this.misses++
      return undefined
    }
    this.hits++
    return JSON.parse(row.value) as T
  }

  async getStats(): Promise<CacheStatsShape> {
    await this.ensureReady()
    const rows = this.prefix
      ? await this.sql.unsafe(
        `SELECT COUNT(*) AS n FROM ${this.qualified} WHERE cache_key LIKE ? AND (expires_at IS NULL OR expires_at > ?)`,
        [`${escapeLike(this.prefix)}:%`, this.nowMs()],
      ) as Array<{ n: number }>
      : await this.sql.unsafe(
        `SELECT COUNT(*) AS n FROM ${this.qualified} WHERE expires_at IS NULL OR expires_at > ?`,
        [this.nowMs()],
      ) as Array<{ n: number }>
    return {
      hits: this.hits,
      misses: this.misses,
      keys: Number(rows[0]?.n ?? 0),
      ksize: 0,
      vsize: 0,
    }
  }

  async close(): Promise<void> {
    await this.sql.end()
  }
}
