import type { IdempotencyStore, StoredIdempotencyRecord } from './idempotency'
import { Database } from 'bun:sqlite'

/**
 * Crash-safe SQLite operational backing stores for Stacks security primitives.
 *
 * Provides durable key-value storage with TTL expiration, persistent
 * Idempotency-Key deduplication, and scheduled-job heartbeat storage using
 * Bun's built-in SQLite engine (`bun:sqlite`), with automatic table bootstrap
 * and graceful in-memory fallback when `:memory:` or no file path is passed.
 */

export interface SqliteKvEntry<T = unknown> {
  namespace: string
  key: string
  value: T
  expiresAtMs: number | null
  updatedAt: string
}

export interface SqliteKvStore {
  readonly path: string
  readonly walPath: string | null
  get: <T = unknown>(namespace: string, key: string, nowMs?: number, options?: { strict?: boolean }) => T | null
  set: <T = unknown>(namespace: string, key: string, value: T, ttlSeconds?: number | null, nowMs?: number) => void
  setIfAbsent: <T = unknown>(namespace: string, key: string, value: T, ttlSeconds?: number | null, nowMs?: number) => boolean
  transaction: <T>(fn: () => T) => T
  update: <T = unknown>(
    namespace: string,
    key: string,
    updater: (current: T | null) => T,
    ttlSeconds?: number | null,
    nowMs?: number,
  ) => T
  take: <T = unknown>(namespace: string, key: string, nowMs?: number) => T | null
  delete: (namespace: string, key: string) => boolean
  list: <T = unknown>(namespace: string, nowMs?: number) => Array<{ key: string, value: T, updatedAt: string, expiresAtMs: number | null }>
  purgeExpired: (nowMs?: number) => number
  count: (namespace?: string, nowMs?: number) => number
  ping: () => boolean
  close: () => void
}

const SAFE_TABLE_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/

function runPragmaWithBusyRetry(db: Database, sql: string, maxAttempts: number = 5): void {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      db.run(sql)
      return
    }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!/SQLITE_BUSY|database is locked/i.test(msg) || attempt >= maxAttempts) {
        throw err
      }
      // Brief synchronous backoff before retrying WAL negotiation under multi-worker startup.
      const until = Date.now() + attempt * 25
      while (Date.now() < until) { /* spin wait <= 125ms */ }
    }
  }
}

export function createSqliteKvStore(dbPath: string = ':memory:', options: { tableName?: string } = {}): SqliteKvStore {
  const table = options.tableName ?? 'stacks_security_kv'
  if (!SAFE_TABLE_NAME_RE.test(table)) {
    throw new RangeError(`Invalid SQLite KV tableName "${table}"`)
  }

  const db = new Database(dbPath, { create: true })

  try {
    // Set busy_timeout BEFORE switching journal_mode to WAL so concurrent workers do not throw SQLITE_BUSY.
    db.run('PRAGMA busy_timeout = 5000;')
    runPragmaWithBusyRetry(db, 'PRAGMA journal_mode = WAL;')
    db.run('PRAGMA synchronous = NORMAL;')
    db.run('PRAGMA secure_delete = ON;')
    db.run(`
      CREATE TABLE IF NOT EXISTS ${table} (
        namespace TEXT NOT NULL,
        item_key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        expires_at_ms INTEGER,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (namespace, item_key)
      );
      CREATE INDEX IF NOT EXISTS idx_${table}_exp ON ${table}(expires_at_ms);
    `)
  }
  catch (err) {
    try {
      db.close()
    }
    catch {}
    throw err
  }

  const getStmt = db.query(`SELECT value_json, expires_at_ms FROM ${table} WHERE namespace = ? AND item_key = ?`)
  const setStmt = db.query(`
    INSERT INTO ${table} (namespace, item_key, value_json, expires_at_ms, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(namespace, item_key) DO UPDATE SET
      value_json = excluded.value_json,
      expires_at_ms = excluded.expires_at_ms,
      updated_at = excluded.updated_at
  `)
  const setIfAbsentStmt = db.query(`
    INSERT INTO ${table} (namespace, item_key, value_json, expires_at_ms, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(namespace, item_key) DO UPDATE SET
      value_json = excluded.value_json,
      expires_at_ms = excluded.expires_at_ms,
      updated_at = excluded.updated_at
    WHERE ${table}.expires_at_ms IS NOT NULL AND ${table}.expires_at_ms <= ?
  `)
  const takeStmt = db.query(`DELETE FROM ${table} WHERE namespace = ? AND item_key = ? RETURNING value_json, expires_at_ms`)
  const delStmt = db.query(`DELETE FROM ${table} WHERE namespace = ? AND item_key = ?`)
  const listStmt = db.query(`SELECT item_key, value_json, updated_at, expires_at_ms FROM ${table} WHERE namespace = ? AND (expires_at_ms IS NULL OR expires_at_ms > ?) ORDER BY updated_at DESC`)
  const purgeStmt = db.query(`DELETE FROM ${table} WHERE expires_at_ms IS NOT NULL AND expires_at_ms <= ?`)
  const countAllActiveStmt = db.query(`SELECT COUNT(*) as total FROM ${table} WHERE expires_at_ms IS NULL OR expires_at_ms > ?`)
  const countNsActiveStmt = db.query(`SELECT COUNT(*) as total FROM ${table} WHERE namespace = ? AND (expires_at_ms IS NULL OR expires_at_ms > ?)`)
  const pingStmt = db.query('SELECT 1 as ok')

  function serializeValue(value: unknown): string {
    if (value === undefined) {
      throw new RangeError('SqliteKvStore value cannot be undefined')
    }

    const serialized = JSON.stringify(value)
    if (serialized === undefined) {
      throw new RangeError('SqliteKvStore value is not JSON-serializable')
    }

    return serialized
  }

  function resolveExpiry(ttlSeconds: number | null | undefined, nowMs: number): number | null {
    if (!Number.isFinite(nowMs)) {
      throw new RangeError('nowMs must be finite')
    }

    if (ttlSeconds !== null && ttlSeconds !== undefined) {
      if (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
        throw new RangeError('ttlSeconds must be a positive finite number when provided')
      }

      return nowMs + ttlSeconds * 1000
    }

    return null
  }

  let txDepth = 0
  const walPath = dbPath === ':memory:' || dbPath.startsWith('file::memory:') ? null : `${dbPath}-wal`

  function runTransaction<T>(fn: () => T): T {
    if (txDepth === 0) {
      db.run('BEGIN IMMEDIATE;')
      txDepth += 1

      try {
        const result = fn()
        db.run('COMMIT;')
        return result
      }
      catch (err) {
        try {
          db.run('ROLLBACK;')
        }
        catch {}
        throw err
      }
      finally {
        txDepth -= 1
      }
    }

    const savepoint = `sp_${txDepth}`
    db.run(`SAVEPOINT ${savepoint};`)
    txDepth += 1

    try {
      const result = fn()
      db.run(`RELEASE SAVEPOINT ${savepoint};`)
      return result
    }
    catch (err) {
      try {
        db.run(`ROLLBACK TO SAVEPOINT ${savepoint};`)
        db.run(`RELEASE SAVEPOINT ${savepoint};`)
      }
      catch {}
      throw err
    }
    finally {
      txDepth -= 1
    }
  }

  function getEntry<T = unknown>(namespace: string, key: string, nowMs: number = Date.now(), getOptions?: { strict?: boolean }): T | null {
    const row = getStmt.get(namespace, key) as { value_json: string, expires_at_ms: number | null } | null
    if (!row)
      return null

    if (row.expires_at_ms !== null && row.expires_at_ms <= nowMs) {
      return null
    }

    try {
      return JSON.parse(row.value_json) as T
    }
    catch (err) {
      if (getOptions?.strict)
        throw err

      return null
    }
  }

  function setEntry<T = unknown>(namespace: string, key: string, value: T, ttlSeconds?: number | null, nowMs: number = Date.now()): void {
    const exp = resolveExpiry(ttlSeconds, nowMs)
    setStmt.run(namespace, key, serializeValue(value), exp, new Date(nowMs).toISOString())
  }

  return {
    path: dbPath,
    walPath,
    get: getEntry,
    set: setEntry,

    setIfAbsent<T = unknown>(namespace: string, key: string, value: T, ttlSeconds?: number | null, nowMs: number = Date.now()): boolean {
      const exp = resolveExpiry(ttlSeconds, nowMs)
      const res = setIfAbsentStmt.run(namespace, key, serializeValue(value), exp, new Date(nowMs).toISOString(), nowMs) as { changes?: number }
      return Number(res?.changes ?? 0) > 0
    },

    transaction: runTransaction,

    update<T = unknown>(
      namespace: string,
      key: string,
      updater: (current: T | null) => T,
      ttlSeconds?: number | null,
      nowMs: number = Date.now(),
    ): T {
      return runTransaction(() => {
        const current = getEntry<T>(namespace, key, nowMs)
        const next = updater(current)
        setEntry(namespace, key, next, ttlSeconds, nowMs)
        return next
      })
    },

    take<T = unknown>(namespace: string, key: string, nowMs: number = Date.now()): T | null {
      const row = takeStmt.get(namespace, key) as { value_json: string, expires_at_ms: number | null } | null
      if (!row)
        return null
      if (row.expires_at_ms !== null && row.expires_at_ms <= nowMs)
        return null
      try {
        return JSON.parse(row.value_json) as T
      }
      catch {
        return null
      }
    },

    delete(namespace: string, key: string): boolean {
      const res = delStmt.run(namespace, key) as { changes?: number }
      return Number(res?.changes ?? 0) > 0
    },

    list<T = unknown>(namespace: string, nowMs: number = Date.now()): Array<{ key: string, value: T, updatedAt: string, expiresAtMs: number | null }> {
      const rows = listStmt.all(namespace, nowMs) as Array<{ item_key: string, value_json: string, updated_at: string, expires_at_ms: number | null }>
      const out: Array<{ key: string, value: T, updatedAt: string, expiresAtMs: number | null }> = []
      for (const row of rows) {
        try {
          out.push({ key: row.item_key, value: JSON.parse(row.value_json) as T, updatedAt: row.updated_at, expiresAtMs: row.expires_at_ms })
        }
        catch {}
      }
      return out
    },

    purgeExpired(nowMs: number = Date.now()): number {
      const res = purgeStmt.run(nowMs) as { changes?: number }
      return Number(res?.changes ?? 0)
    },

    count(namespace?: string, nowMs: number = Date.now()): number {
      const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now()
      const row = (namespace ? countNsActiveStmt.get(namespace, safeNow) : countAllActiveStmt.get(safeNow)) as { total?: number } | null
      return Number(row?.total ?? 0)
    },

    ping(): boolean {
      try {
        const row = pingStmt.get() as { ok?: number } | null
        return row?.ok === 1
      }
      catch {
        return false
      }
    },

    close(): void {
      db.close()
    },
  }
}

export interface JobHeartbeatRecord {
  jobName: string
  status: 'ok' | 'failed'
  durationMs: number
  lastRunAt: string
  detail?: Record<string, unknown>
}

export interface SqliteJobHeartbeatStore {
  record: (record: Omit<JobHeartbeatRecord, 'lastRunAt'> & { lastRunAt?: string }, nowMs?: number) => JobHeartbeatRecord
  get: (jobName: string) => JobHeartbeatRecord | null
  list: () => JobHeartbeatRecord[]
}

export function createSqliteIdempotencyStore(
  kv: SqliteKvStore,
  options: { namespace?: string } = {},
): IdempotencyStore {
  const namespace = options.namespace ?? 'http_idempotency'
  return {
    get(key: string, nowMs: number = Date.now()): StoredIdempotencyRecord | null {
      return kv.get<StoredIdempotencyRecord>(namespace, key, nowMs)
    },
    set(record: StoredIdempotencyRecord, nowMs: number = Date.now()): void {
      const ttlSeconds = Math.max(1, Math.ceil((record.expiresAtMs - nowMs) / 1000))
      kv.set(namespace, record.key, record, ttlSeconds, nowMs)
    },
    claim(record: StoredIdempotencyRecord, nowMs: number = Date.now()): boolean {
      const ttlSeconds = Math.max(1, Math.ceil((record.expiresAtMs - nowMs) / 1000))
      return kv.setIfAbsent(namespace, record.key, record, ttlSeconds, nowMs)
    },
    delete(key: string): boolean {
      return kv.delete(namespace, key)
    },
  }
}

export function createSqliteJobHeartbeatStore(
  kv: SqliteKvStore,
  options: { namespace?: string, ttlSeconds?: number } = {},
): SqliteJobHeartbeatStore {
  const namespace = options.namespace ?? 'job_heartbeats'
  const ttlSeconds = options.ttlSeconds ?? 30 * 86_400
  return {
    record(input, nowMs = Date.now()): JobHeartbeatRecord {
      const entry: JobHeartbeatRecord = {
        jobName: input.jobName,
        status: input.status,
        durationMs: Number.isFinite(input.durationMs) ? Math.max(0, Math.round(input.durationMs)) : 0,
        lastRunAt: input.lastRunAt ?? new Date(nowMs).toISOString(),
        ...(input.detail ? { detail: input.detail } : {}),
      }
      kv.set(namespace, entry.jobName, entry, ttlSeconds, nowMs)
      return entry
    },
    get(jobName: string): JobHeartbeatRecord | null {
      return kv.get<JobHeartbeatRecord>(namespace, jobName)
    },
    list(): JobHeartbeatRecord[] {
      return kv.list<JobHeartbeatRecord>(namespace).map(item => item.value)
    },
  }
}
