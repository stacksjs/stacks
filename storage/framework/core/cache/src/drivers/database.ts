/**
 * SQL `database` cache driver over `@stacksjs/database/runtime` (`db`).
 *
 * Persists cache entries in any configured SQL database (SQLite, PostgreSQL,
 * or MySQL/SingleStore) using dialect-aware upserts, atomic `add()`, atomic
 * `increment()`, atomic `compareAndDelete()`, `pruneExpired()`, and `tags()`
 * compatibility via `StacksCache`.
 */

import { EventEmitter } from 'node:events'
import { escapeLike, likePattern, sqliteGlobPattern } from '../sql-like'

export type DatabaseCacheDialect = 'sqlite' | 'postgres' | 'mysql'

export interface DatabaseCacheClient {
  unsafe: (sql: string, params?: unknown[]) => Promise<unknown>
  transaction?: <T>(fn: (trx: DatabaseCacheClient) => Promise<T>) => Promise<T>
}

export interface DatabaseCacheOptions {
  /** Custom SQL client (defaults lazily to `@stacksjs/database/runtime` `db`). */
  db?: DatabaseCacheClient
  /** SQL dialect (defaults lazily to the configured `@stacksjs/database/runtime` dialect). */
  dialect?: DatabaseCacheDialect
  /** Table used to store cache entries. @default 'stacks_cache' */
  table?: string
  /** Key prefix for namespacing. */
  prefix?: string
  /** Default TTL in seconds (0 = no expiration). @default 0 */
  stdTTL?: number
  /** Automatically create the cache table on first use. @default true */
  autoCreate?: boolean
}

interface CacheStatsShape {
  hits: number
  misses: number
  keys: number
  ksize: number
  vsize: number
}

function normalizeDialect(raw: string | undefined): DatabaseCacheDialect {
  const value = (raw ?? 'sqlite').trim().toLowerCase()
  if (value === 'postgres' || value === 'postgresql' || value === 'pg')
    return 'postgres'
  if (value === 'mysql' || value === 'mariadb' || value === 'singlestore' || value === 'vitess')
    return 'mysql'
  return 'sqlite'
}

function quoteIdent(id: string, dialect: DatabaseCacheDialect): string {
  if (dialect === 'mysql')
    return `\`${id.replace(/`/g, '``')}\``
  return `"${id.replace(/"/g, '""')}"`
}

function expiryForSeconds(seconds: number): number | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0)
    throw new RangeError('Cache TTL must be a finite non-negative number of seconds')
  if (seconds === 0)
    return null
  const expiry = Date.now() + seconds * 1000
  if (!Number.isFinite(expiry) || expiry > Number.MAX_SAFE_INTEGER)
    throw new RangeError('Cache TTL exceeds the supported expiry range')
  return expiry
}

function extractRows<T>(result: unknown): T[] {
  if (!result)
    return []
  if (Array.isArray(result))
    return result as T[]
  if (typeof result === 'object' && 'rows' in result && Array.isArray((result as { rows: unknown[] }).rows))
    return (result as { rows: T[] }).rows
  return []
}

function affectedCount(result: unknown): number {
  if (typeof result === 'number')
    return Number.isFinite(result) ? result : 0
  if (typeof result === 'bigint')
    return Number(result)
  if (!result || typeof result !== 'object')
    return 0
  const record = result as Record<string, unknown>
  for (const key of ['changes', 'affectedRows', 'count', 'rowCount', 'numAffectedRows', 'numDeletedRows', 'numUpdatedRows']) {
    if (record[key] !== undefined && record[key] !== null)
      return affectedCount(record[key])
  }
  if (Array.isArray(result))
    return result.length
  return 0
}

export class DatabaseCacheStore extends EventEmitter {
  private readonly tableName: string
  private readonly prefix: string
  private readonly stdTTL: number
  private readonly autoCreate: boolean
  private providedDb?: DatabaseCacheClient
  private providedDialect?: DatabaseCacheDialect
  private resolvedPromise: Promise<{ db: DatabaseCacheClient, dialect: DatabaseCacheDialect, qualified: string }> | null = null

  private hits = 0
  private misses = 0

  constructor(options: DatabaseCacheOptions = {}) {
    super()
    this.stdTTL = options.stdTTL === undefined ? 0 : options.stdTTL
    expiryForSeconds(this.stdTTL)
    this.tableName = options.table ?? 'stacks_cache'
    this.prefix = options.prefix ?? ''
    this.autoCreate = options.autoCreate ?? true
    this.providedDb = options.db
    this.providedDialect = options.dialect ? normalizeDialect(options.dialect) : undefined
  }

  private async ensureReady(): Promise<{ db: DatabaseCacheClient, dialect: DatabaseCacheDialect, qualified: string }> {
    if (!this.resolvedPromise) {
      this.resolvedPromise = (async () => {
        let client = this.providedDb
        let dialect = this.providedDialect

        if (!client || !dialect) {
          const runtime = await import('@stacksjs/database/runtime') as {
            db?: DatabaseCacheClient
            resolvedDatabaseDriver?: () => string
          }
          if (!client) {
            if (!runtime.db || typeof runtime.db.unsafe !== 'function')
              throw new Error('[cache] DatabaseCacheStore requires a SQL database client from @stacksjs/database/runtime')
            client = runtime.db
          }
          if (!dialect) {
            dialect = normalizeDialect(typeof runtime.resolvedDatabaseDriver === 'function' ? runtime.resolvedDatabaseDriver() : undefined)
          }
        }

        const qualified = quoteIdent(this.tableName, dialect)

        if (this.autoCreate) {
          const idxName = quoteIdent(`idx_${this.tableName}_expires_at`, dialect)
          const ddl = dialect === 'mysql'
            ? `CREATE TABLE IF NOT EXISTS ${qualified} (cache_key VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, value LONGTEXT NOT NULL, expires_at BIGINT NULL, PRIMARY KEY (cache_key), INDEX ${idxName} (expires_at))`
            : dialect === 'postgres'
              ? `CREATE TABLE IF NOT EXISTS ${qualified} (cache_key VARCHAR(255) PRIMARY KEY, value TEXT NOT NULL, expires_at BIGINT NULL)`
              : `CREATE TABLE IF NOT EXISTS ${qualified} (cache_key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NULL)`
          await client.unsafe(ddl)
          if (dialect !== 'mysql') {
            await client.unsafe(`CREATE INDEX IF NOT EXISTS ${idxName} ON ${qualified} (expires_at)`)
          }
        }

        return { db: client, dialect, qualified }
      })().catch((error) => {
        this.resolvedPromise = null
        throw error
      })
    }

    return await this.resolvedPromise
  }

  private k(key: string): string {
    return this.prefix ? `${this.prefix}:${key}` : key
  }

  private expiryFor(ttl?: number): number | null {
    return expiryForSeconds(ttl === undefined ? this.stdTTL : ttl)
  }

  private ph(dialect: DatabaseCacheDialect, index: number): string {
    return dialect === 'postgres' ? `$${index}` : '?'
  }

  private placeholders(dialect: DatabaseCacheDialect, count: number, startIndex = 1): string {
    return Array.from({ length: count }, (_, i) => this.ph(dialect, startIndex + i)).join(', ')
  }

  async get<T>(key: string): Promise<T | undefined> {
    const { db, dialect, qualified } = await this.ensureReady()
    const fullKey = this.k(key)
    const rows = extractRows<{ value: string, expires_at: number | null }>(
      await db.unsafe(
        `SELECT value, expires_at FROM ${qualified} WHERE cache_key = ${this.ph(dialect, 1)} LIMIT 1`,
        [fullKey],
      ),
    )
    const row = rows[0]
    if (!row) {
      this.misses++
      return undefined
    }
    const now = Date.now()
    if (row.expires_at != null && Number(row.expires_at) <= now) {
      await db.unsafe(
        `DELETE FROM ${qualified} WHERE cache_key = ${this.ph(dialect, 1)} AND expires_at IS NOT NULL AND expires_at <= ${this.ph(dialect, 2)}`,
        [fullKey, now],
      )
      this.misses++
      return undefined
    }
    this.hits++
    return JSON.parse(row.value) as T
  }

  async mget<T>(keys: string[]): Promise<Record<string, T>> {
    const out: Record<string, T> = {}
    if (keys.length === 0)
      return out
    const { db, dialect, qualified } = await this.ensureReady()
    const now = Date.now()
    const uniqueKeys = [...new Set(keys)]
    const prefixed = uniqueKeys.map(k => this.k(k))
    const byPrefixed = new Map<string, { value: string, expires_at: number | null }>()

    const CHUNK = 500
    for (let i = 0; i < prefixed.length; i += CHUNK) {
      const slice = prefixed.slice(i, i + CHUNK)
      const rows = extractRows<{ cache_key: string, value: string, expires_at: number | null }>(
        await db.unsafe(
          `SELECT cache_key, value, expires_at FROM ${qualified} WHERE cache_key IN (${this.placeholders(dialect, slice.length)})`,
          slice,
        ),
      )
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
      if (row.expires_at != null && Number(row.expires_at) <= now) {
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
        await db.unsafe(
          `DELETE FROM ${qualified} WHERE cache_key IN (${this.placeholders(dialect, slice.length)}) AND expires_at IS NOT NULL AND expires_at <= ${this.ph(dialect, slice.length + 1)}`,
          [...slice, now],
        )
      }
    }

    return out
  }

  private async upsert(
    client: DatabaseCacheClient,
    dialect: DatabaseCacheDialect,
    qualified: string,
    fullKey: string,
    serialized: string,
    expiresAt: number | null,
  ): Promise<void> {
    if (dialect === 'mysql') {
      await client.unsafe(
        `INSERT INTO ${qualified} (cache_key, value, expires_at) VALUES (?, ?, ?)`
        + ` ON DUPLICATE KEY UPDATE value = VALUES(value), expires_at = VALUES(expires_at)`,
        [fullKey, serialized, expiresAt],
      )
      return
    }
    await client.unsafe(
      `INSERT INTO ${qualified} (cache_key, value, expires_at) VALUES (${this.ph(dialect, 1)}, ${this.ph(dialect, 2)}, ${this.ph(dialect, 3)})`
      + ` ON CONFLICT(cache_key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`,
      [fullKey, serialized, expiresAt],
    )
  }

  async set<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    const { db, dialect, qualified } = await this.ensureReady()
    const fullKey = this.k(key)
    if (value === undefined) {
      await db.unsafe(`DELETE FROM ${qualified} WHERE cache_key = ${this.ph(dialect, 1)}`, [fullKey])
      return true
    }
    await this.upsert(db, dialect, qualified, fullKey, JSON.stringify(value), this.expiryFor(ttl))
    return true
  }

  async mset<T>(entries: Array<{ key: string, value: T, ttl?: number }>): Promise<boolean> {
    // Validate TTLs upfront so a bad entry never partially mutates state.
    for (const entry of entries)
      this.expiryFor(entry.ttl)

    const { db, dialect, qualified } = await this.ensureReady()
    const run = async (client: DatabaseCacheClient): Promise<void> => {
      for (const entry of entries) {
        const fullKey = this.k(entry.key)
        if (entry.value === undefined) {
          await client.unsafe(`DELETE FROM ${qualified} WHERE cache_key = ${this.ph(dialect, 1)}`, [fullKey])
        }
        else {
          await this.upsert(client, dialect, qualified, fullKey, JSON.stringify(entry.value), this.expiryFor(entry.ttl))
        }
      }
    }

    if (typeof db.transaction === 'function')
      await db.transaction(run)
    else
      await run(db)

    return true
  }

  async del(keys: string | string[]): Promise<number> {
    const list = Array.isArray(keys) ? keys : [keys]
    if (list.length === 0)
      return 0
    const { db, dialect, qualified } = await this.ensureReady()
    const CHUNK = 500
    let total = 0
    for (let i = 0; i < list.length; i += CHUNK) {
      const slice = list.slice(i, i + CHUNK)
      const res = await db.unsafe(
        `DELETE FROM ${qualified} WHERE cache_key IN (${this.placeholders(dialect, slice.length)})`,
        slice.map(k => this.k(k)),
      )
      total += affectedCount(res)
    }
    return total
  }

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== undefined
  }

  async flush(): Promise<void> {
    const { db, dialect, qualified } = await this.ensureReady()
    if (!this.prefix) {
      await db.unsafe(`DELETE FROM ${qualified}`)
      return
    }
    const prefix = `${this.prefix}:`
    if (dialect === 'sqlite') {
      await db.unsafe(
        `DELETE FROM ${qualified} WHERE substr(cache_key, 1, length(?)) = ?`,
        [prefix, prefix],
      )
    }
    else if (dialect === 'postgres') {
      await db.unsafe(
        `DELETE FROM ${qualified} WHERE cache_key LIKE $1 ESCAPE '\\'`,
        [`${escapeLike(this.prefix)}:%`],
      )
    }
    else {
      // BINARY, as pruneExpired() does: the default MySQL collation is case-
      // insensitive, so prefix `App` would also flush another app's `app:` keys.
      await db.unsafe(
        `DELETE FROM ${qualified} WHERE BINARY cache_key LIKE ? ESCAPE '\\\\'`,
        [`${escapeLike(this.prefix)}:%`],
      )
    }
  }

  async keys(pattern?: string): Promise<string[]> {
    const { db, dialect, qualified } = await this.ensureReady()
    const now = Date.now()
    const prefix = this.prefix ? `${this.prefix}:` : ''
    let rows: Array<{ cache_key: string }>

    if (dialect === 'sqlite') {
      const glob = pattern === undefined ? '*' : sqliteGlobPattern(pattern)
      rows = extractRows<{ cache_key: string }>(
        await db.unsafe(
          `SELECT cache_key FROM ${qualified} WHERE substr(cache_key, 1, length(?)) = ? AND substr(cache_key, length(?) + 1) GLOB ? AND (expires_at IS NULL OR expires_at > ?)`,
          [prefix, prefix, prefix, glob, now],
        ),
      )
    }
    else {
      const like = `${this.prefix ? `${escapeLike(this.prefix)}:` : ''}${pattern === undefined ? '%' : likePattern(pattern)}`
      const sql = dialect === 'postgres'
        ? `SELECT cache_key FROM ${qualified} WHERE cache_key LIKE $1 ESCAPE '\\' AND (expires_at IS NULL OR expires_at > $2)`
        : `SELECT cache_key FROM ${qualified} WHERE BINARY cache_key LIKE ? ESCAPE '\\\\' AND (expires_at IS NULL OR expires_at > ?)`
      rows = extractRows<{ cache_key: string }>(await db.unsafe(sql, [like, now]))
    }

    const strip = this.prefix ? this.prefix.length + 1 : 0
    return rows.map(row => (strip ? row.cache_key.slice(strip) : row.cache_key))
  }

  async getTtl(key: string): Promise<number | undefined> {
    const { db, dialect, qualified } = await this.ensureReady()
    const fullKey = this.k(key)
    const rows = extractRows<{ expires_at: number | null }>(
      await db.unsafe(
        `SELECT expires_at FROM ${qualified} WHERE cache_key = ${this.ph(dialect, 1)} LIMIT 1`,
        [fullKey],
      ),
    )
    const row = rows[0]
    if (!row)
      return undefined
    const now = Date.now()
    if (row.expires_at != null && Number(row.expires_at) <= now) {
      await db.unsafe(
        `DELETE FROM ${qualified} WHERE cache_key = ${this.ph(dialect, 1)} AND expires_at IS NOT NULL AND expires_at <= ${this.ph(dialect, 2)}`,
        [fullKey, now],
      )
      return undefined
    }
    return row.expires_at == null ? 0 : Number(row.expires_at)
  }

  async ttl(key: string, ttl: number): Promise<boolean> {
    const { db, dialect, qualified } = await this.ensureReady()
    const now = Date.now()
    const expiresAt = this.expiryFor(ttl)
    const fullKey = this.k(key)
    const res = await db.unsafe(
      `UPDATE ${qualified} SET expires_at = ${this.ph(dialect, 1)} WHERE cache_key = ${this.ph(dialect, 2)} AND (expires_at IS NULL OR expires_at > ${this.ph(dialect, 3)})`,
      [expiresAt, fullKey, now],
    )
    if (affectedCount(res) > 0)
      return true

    if (dialect === 'mysql') {
      // MySQL reports changed rows rather than matched rows; verify presence.
      const rows = extractRows<unknown>(
        await db.unsafe(
          `SELECT 1 FROM ${qualified} WHERE cache_key = ? AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`,
          [fullKey, now],
        ),
      )
      return rows.length > 0
    }
    return false
  }

  /**
   * Atomically store `value` only if `key` is absent or expired.
   */
  async add<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    if (value === undefined)
      return false
    const { db, dialect, qualified } = await this.ensureReady()
    const fullKey = this.k(key)
    const serialized = JSON.stringify(value)
    const expiresAt = this.expiryFor(ttl)
    const now = Date.now()

    if (dialect === 'mysql') {
      await db.unsafe(
        `DELETE FROM ${qualified} WHERE cache_key = ? AND expires_at IS NOT NULL AND expires_at <= ?`,
        [fullKey, now],
      )
      const res = await db.unsafe(
        `INSERT IGNORE INTO ${qualified} (cache_key, value, expires_at) VALUES (?, ?, ?)`,
        [fullKey, serialized, expiresAt],
      )
      return affectedCount(res) > 0
    }

    const res = await db.unsafe(
      `INSERT INTO ${qualified} (cache_key, value, expires_at) VALUES (${this.ph(dialect, 1)}, ${this.ph(dialect, 2)}, ${this.ph(dialect, 3)})`
      + ` ON CONFLICT(cache_key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`
      + ` WHERE ${qualified}.expires_at IS NOT NULL AND ${qualified}.expires_at <= ${this.ph(dialect, 4)}`,
      [fullKey, serialized, expiresAt, now],
    )
    return affectedCount(res) > 0
  }

  /**
   * Atomically delete `key` only if its stored value equals `expectedOwner` and
   * has not expired. Used by `CacheAtomicLock.release()` for cross-process safety.
   */
  async compareAndDelete(key: string, expectedOwner: string): Promise<boolean> {
    const { db, dialect, qualified } = await this.ensureReady()
    const res = await db.unsafe(
      `DELETE FROM ${qualified} WHERE cache_key = ${this.ph(dialect, 1)} AND value = ${this.ph(dialect, 2)} AND (expires_at IS NULL OR expires_at > ${this.ph(dialect, 3)})`,
      [this.k(key), JSON.stringify(expectedOwner), Date.now()],
    )
    return affectedCount(res) > 0
  }

  /**
   * Atomically increment an integer entry inside a transaction (with cold-key
   * conflict-free insertion, row locking on Postgres/MySQL, and BEGIN IMMEDIATE
   * on SQLite), creating it at `amount` when absent or expired.
   */
  async increment(key: string, amount = 1, ttl?: number): Promise<number> {
    if (!Number.isSafeInteger(amount))
      throw new TypeError(`Cannot increment cache key "${key}" by ${amount}: not an integer`)

    const { db, dialect, qualified } = await this.ensureReady()
    const fullKey = this.k(key)

    const step = async (client: DatabaseCacheClient): Promise<number> => {
      const now = Date.now()
      const defaultExpiry = this.expiryFor(ttl)

      // Cold-key atomic insert-if-absent eliminates lost updates when two concurrent
      // callers both see no row before taking a row lock on Postgres/MySQL.
      const insertSql = dialect === 'mysql'
        ? `INSERT IGNORE INTO ${qualified} (cache_key, value, expires_at) VALUES (?, ?, ?)`
        : `INSERT INTO ${qualified} (cache_key, value, expires_at) VALUES (${this.ph(dialect, 1)}, ${this.ph(dialect, 2)}, ${this.ph(dialect, 3)}) ON CONFLICT(cache_key) DO NOTHING`
      const inserted = await client.unsafe(insertSql, [fullKey, JSON.stringify(amount), defaultExpiry])
      if (affectedCount(inserted) > 0)
        return amount

      // Row exists: lock it exclusively on Postgres/MySQL (or inside BEGIN IMMEDIATE on SQLite).
      const lockSuffix = dialect === 'sqlite' ? '' : ' FOR UPDATE'
      const rows = extractRows<{ value: string, expires_at: number | null }>(
        await client.unsafe(
          `SELECT value, expires_at FROM ${qualified} WHERE cache_key = ${this.ph(dialect, 1)} LIMIT 1${lockSuffix}`,
          [fullKey],
        ),
      )
      const row = rows[0]
      if (!row || (row.expires_at != null && Number(row.expires_at) <= now)) {
        await this.upsert(client, dialect, qualified, fullKey, JSON.stringify(amount), defaultExpiry)
        return amount
      }
      const current = JSON.parse(row.value) as unknown
      if (typeof current !== 'number' || !Number.isSafeInteger(current))
        throw new TypeError(`Cannot increment cache key "${key}": its value is not an integer`)
      const next = current + amount
      if (!Number.isSafeInteger(next))
        throw new RangeError(`Cannot increment cache key "${key}": the result is not a safe integer`)
      await client.unsafe(
        `UPDATE ${qualified} SET value = ${this.ph(dialect, 1)} WHERE cache_key = ${this.ph(dialect, 2)}`,
        [JSON.stringify(next), fullKey],
      )
      return next
    }

    if (typeof db.transaction === 'function') {
      const txFn = db.transaction as (cb: (tx: DatabaseCacheClient) => Promise<number>, opts?: { sqliteMode?: string }) => Promise<number>
      return dialect === 'sqlite'
        ? await txFn.call(db, step, { sqliteMode: 'immediate' })
        : await txFn.call(db, step)
    }
    return await step(db)
  }

  async decrement(key: string, amount = 1): Promise<number> {
    return await this.increment(key, -amount)
  }

  async take<T>(key: string): Promise<T | undefined> {
    const { db, dialect, qualified } = await this.ensureReady()
    const fullKey = this.k(key)
    const now = Date.now()

    if (dialect === 'sqlite' || dialect === 'postgres') {
      const rows = extractRows<{ value: string, expires_at: number | null }>(
        await db.unsafe(
          `DELETE FROM ${qualified} WHERE cache_key = ${this.ph(dialect, 1)} RETURNING value, expires_at`,
          [fullKey],
        ),
      )
      const row = rows[0]
      if (!row || (row.expires_at != null && Number(row.expires_at) <= now)) {
        this.misses++
        return undefined
      }
      this.hits++
      return JSON.parse(row.value) as T
    }

    // MySQL: read then compare-and-delete so concurrent take() cannot return the same row twice.
    const rows = extractRows<{ value: string, expires_at: number | null }>(
      await db.unsafe(
        `SELECT value, expires_at FROM ${qualified} WHERE cache_key = ? LIMIT 1`,
        [fullKey],
      ),
    )
    const row = rows[0]
    if (!row || (row.expires_at != null && Number(row.expires_at) <= now)) {
      this.misses++
      return undefined
    }
    const delRes = await db.unsafe(
      `DELETE FROM ${qualified} WHERE cache_key = ? AND value = ? AND (expires_at IS NULL OR expires_at > ?)`,
      [fullKey, row.value, now],
    )
    if (affectedCount(delRes) === 0) {
      this.misses++
      return undefined
    }
    this.hits++
    return JSON.parse(row.value) as T
  }

  /**
   * Delete expired cache rows (scoped to `prefix` when configured) and return
   * the number of rows removed.
   */
  async pruneExpired(): Promise<number> {
    const { db, dialect, qualified } = await this.ensureReady()
    const now = Date.now()

    if (!this.prefix) {
      const res = await db.unsafe(
        `DELETE FROM ${qualified} WHERE expires_at IS NOT NULL AND expires_at <= ${this.ph(dialect, 1)}`,
        [now],
      )
      return affectedCount(res)
    }

    const prefix = `${this.prefix}:`
    if (dialect === 'sqlite') {
      const res = await db.unsafe(
        `DELETE FROM ${qualified} WHERE substr(cache_key, 1, length(?)) = ? AND expires_at IS NOT NULL AND expires_at <= ?`,
        [prefix, prefix, now],
      )
      return affectedCount(res)
    }

    const sql = dialect === 'postgres'
      ? `DELETE FROM ${qualified} WHERE cache_key LIKE $1 ESCAPE '\\' AND expires_at IS NOT NULL AND expires_at <= $2`
      : `DELETE FROM ${qualified} WHERE BINARY cache_key LIKE ? ESCAPE '\\\\' AND expires_at IS NOT NULL AND expires_at <= ?`
    const res = await db.unsafe(sql, [`${escapeLike(this.prefix)}:%`, now])
    return affectedCount(res)
  }

  /** Alias for {@link pruneExpired}. */
  async prune(): Promise<number> {
    return await this.pruneExpired()
  }

  async getStats(): Promise<CacheStatsShape> {
    const { db, dialect, qualified } = await this.ensureReady()
    const now = Date.now()
    let rows: Array<{ n: number | string }>

    if (!this.prefix) {
      rows = extractRows<{ n: number | string }>(
        await db.unsafe(
          `SELECT COUNT(*) AS n FROM ${qualified} WHERE expires_at IS NULL OR expires_at > ${this.ph(dialect, 1)}`,
          [now],
        ),
      )
    }
    else if (dialect === 'sqlite') {
      const prefix = `${this.prefix}:`
      rows = extractRows<{ n: number | string }>(
        await db.unsafe(
          `SELECT COUNT(*) AS n FROM ${qualified} WHERE substr(cache_key, 1, length(?)) = ? AND (expires_at IS NULL OR expires_at > ?)`,
          [prefix, prefix, now],
        ),
      )
    }
    else {
      const sql = dialect === 'postgres'
        ? `SELECT COUNT(*) AS n FROM ${qualified} WHERE cache_key LIKE $1 ESCAPE '\\' AND (expires_at IS NULL OR expires_at > $2)`
        : `SELECT COUNT(*) AS n FROM ${qualified} WHERE BINARY cache_key LIKE ? ESCAPE '\\\\' AND (expires_at IS NULL OR expires_at > ?)`
      rows = extractRows<{ n: number | string }>(await db.unsafe(sql, [`${escapeLike(this.prefix)}:%`, now]))
    }

    return {
      hits: this.hits,
      misses: this.misses,
      keys: Number(rows[0]?.n ?? 0),
      ksize: 0,
      vsize: 0,
    }
  }

  async close(): Promise<void> {
    // Shared application database connection is managed by @stacksjs/database.
  }
}
