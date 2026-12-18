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
  get: <T = unknown>(namespace: string, key: string, nowMs?: number) => T | null
  set: <T = unknown>(namespace: string, key: string, value: T, ttlSeconds?: number | null, nowMs?: number) => void
  delete: (namespace: string, key: string) => boolean
  list: <T = unknown>(namespace: string, nowMs?: number) => Array<{ key: string, value: T, updatedAt: string }>
  purgeExpired: (nowMs?: number) => number
  count: (namespace?: string, nowMs?: number) => number
  close: () => void
}

export function createSqliteKvStore(dbPath = ':memory:'): SqliteKvStore {
  const db = new Database(dbPath, { create: true })
  db.run('PRAGMA journal_mode = WAL;')
  db.run('PRAGMA busy_timeout = 5000;')
  db.run('PRAGMA secure_delete = ON;')
  db.run(`
    CREATE TABLE IF NOT EXISTS stacks_security_kv (
      namespace TEXT NOT NULL,
      item_key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      expires_at_ms INTEGER,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (namespace, item_key)
    );
    CREATE INDEX IF NOT EXISTS idx_stacks_security_kv_exp ON stacks_security_kv(expires_at_ms);
  `)

  const getStmt = db.query('SELECT value_json, expires_at_ms FROM stacks_security_kv WHERE namespace = ? AND item_key = ?')
  const setStmt = db.query(`
    INSERT INTO stacks_security_kv (namespace, item_key, value_json, expires_at_ms, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(namespace, item_key) DO UPDATE SET
      value_json = excluded.value_json,
      expires_at_ms = excluded.expires_at_ms,
      updated_at = excluded.updated_at
  `)
  const delStmt = db.query('DELETE FROM stacks_security_kv WHERE namespace = ? AND item_key = ?')
  const listStmt = db.query('SELECT item_key, value_json, updated_at FROM stacks_security_kv WHERE namespace = ? AND (expires_at_ms IS NULL OR expires_at_ms > ?) ORDER BY updated_at DESC')
  const purgeStmt = db.query('DELETE FROM stacks_security_kv WHERE expires_at_ms IS NOT NULL AND expires_at_ms <= ?')
  const countAllRawStmt = db.query('SELECT COUNT(*) as total FROM stacks_security_kv')
  const countNsRawStmt = db.query('SELECT COUNT(*) as total FROM stacks_security_kv WHERE namespace = ?')
  const countAllActiveStmt = db.query('SELECT COUNT(*) as total FROM stacks_security_kv WHERE expires_at_ms IS NULL OR expires_at_ms > ?')
  const countNsActiveStmt = db.query('SELECT COUNT(*) as total FROM stacks_security_kv WHERE namespace = ? AND (expires_at_ms IS NULL OR expires_at_ms > ?)')

  return {
    get<T = unknown>(namespace: string, key: string, nowMs = Date.now()): T | null {
      const row = getStmt.get(namespace, key) as { value_json: string, expires_at_ms: number | null } | null
      if (!row)
        return null
      if (row.expires_at_ms !== null && row.expires_at_ms <= nowMs) {
        delStmt.run(namespace, key)
        return null
      }
      try {
        return JSON.parse(row.value_json) as T
      }
      catch {
        return null
      }
    },

    set<T = unknown>(namespace: string, key: string, value: T, ttlSeconds?: number | null, nowMs = Date.now()): void {
      if (ttlSeconds !== null && ttlSeconds !== undefined) {
        if (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
          throw new RangeError('ttlSeconds must be a positive finite number when provided')
        }
      }
      const exp = ttlSeconds !== null && ttlSeconds !== undefined ? nowMs + ttlSeconds * 1000 : null
      setStmt.run(namespace, key, JSON.stringify(value), exp, new Date(nowMs).toISOString())
    },

    delete(namespace: string, key: string): boolean {
      const res = delStmt.run(namespace, key) as { changes?: number }
      return Number(res?.changes ?? 0) > 0
    },

    list<T = unknown>(namespace: string, nowMs = Date.now()): Array<{ key: string, value: T, updatedAt: string }> {
      const rows = listStmt.all(namespace, nowMs) as Array<{ item_key: string, value_json: string, updated_at: string }>
      const out: Array<{ key: string, value: T, updatedAt: string }> = []
      for (const row of rows) {
        try {
          out.push({ key: row.item_key, value: JSON.parse(row.value_json) as T, updatedAt: row.updated_at })
        }
        catch {}
      }
      return out
    },

    purgeExpired(nowMs = Date.now()): number {
      const res = purgeStmt.run(nowMs) as { changes?: number }
      return Number(res?.changes ?? 0)
    },

    count(namespace?: string, nowMs?: number): number {
      const row = (
        typeof nowMs === 'number' && Number.isFinite(nowMs)
          ? (namespace ? countNsActiveStmt.get(namespace, nowMs) : countAllActiveStmt.get(nowMs))
          : (namespace ? countNsRawStmt.get(namespace) : countAllRawStmt.get())
      ) as { total?: number } | null
      return Number(row?.total ?? 0)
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
    get(key: string, nowMs = Date.now()): StoredIdempotencyRecord | null {
      return kv.get<StoredIdempotencyRecord>(namespace, key, nowMs)
    },
    set(record: StoredIdempotencyRecord, nowMs = Date.now()): void {
      const ttlSeconds = Math.max(1, Math.ceil((record.expiresAtMs - nowMs) / 1000))
      kv.set(namespace, record.key, record, ttlSeconds, nowMs)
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
