/**
 * Transactional Outbox Pattern.
 *
 * Persists domain events / integration messages in the `outbox_messages` table
 * inside the caller's database transaction so state changes and outgoing
 * messages commit or roll back atomically. A relay loop (`Outbox.relay`)
 * subsequently claims due pending rows and delivers them with at-least-once
 * semantics, exponential backoff retries, and dead-letter (`failed`) marking.
 */

import { mutationCount } from './affected-rows'
import { loadQueryBuilder } from './query-builder-lazy'
import { parseSqlDateTime } from './sql-helpers'
import { db, getDatabaseDialect } from './utils'

export type OutboxStatus = 'pending' | 'processing' | 'published' | 'failed'

export interface OutboxMessage<TPayload = unknown> {
  id: string
  topic: string
  payload: TPayload
  idempotencyKey: string | null
  status: OutboxStatus
  attempts: number
  maxAttempts: number
  availableAt: string
  publishedAt: string | null
  lastError: string | null
  createdAt: string
}

export interface OutboxRecordInput<TPayload = unknown> {
  topic: string
  payload: TPayload
  idempotencyKey?: string | null
  maxAttempts?: number
  availableAt?: Date | string
  id?: string
}

export interface OutboxRelayOptions<TPayload = unknown> {
  handler: (message: OutboxMessage<TPayload>) => void | Promise<void>
  batchSize?: number
  topic?: string
  now?: Date | string
  baseBackoffMs?: number
  maxBackoffMs?: number
  /** Fractional backoff jitter in [0, 1] (default: 0 when `now` is fixed for deterministic tests, else 0.2). */
  jitter?: number
  /** Milliseconds a claimed `'processing'` row may be held before a crashed worker's lease is reclaimed (default: 300000 = 5m). */
  leaseTimeoutMs?: number
  db?: unknown
}

export interface OutboxRelayResult {
  claimed: number
  published: number
  retried: number
  failed: number
  errors: Array<{ id: string, error: string }>
}

export interface OutboxPruneOptions {
  now?: Date | string
  includeFailed?: boolean
  db?: unknown
}

interface OutboxRow {
  id: string
  topic: string
  payload: string
  idempotency_key: string | null
  status: string
  attempts: number
  max_attempts: number
  available_at: string
  locked_until?: string | null
  published_at: string | null
  last_error: string | null
  created_at: string
}

function normalizeRows(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw)) return raw as Record<string, unknown>[]
  if (raw && typeof raw === 'object' && Array.isArray((raw as { rows?: unknown[] }).rows))
    return (raw as { rows: Record<string, unknown>[] }).rows

  return []
}

function isBunSqliteHandle(handle: unknown): handle is { query: (sql: string) => { all: (...params: unknown[]) => unknown[] }, run: (sql: string, ...params: unknown[]) => unknown } {
  return Boolean(
    handle
    && typeof handle === 'object'
    && typeof (handle as Record<string, unknown>).query === 'function'
    && typeof (handle as Record<string, unknown>).run === 'function'
    && typeof (handle as Record<string, unknown>).unsafe !== 'function',
  )
}

async function execQuery(handle: unknown, sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  if (isBunSqliteHandle(handle)) {
    return handle.query(sql).all(...params) as Record<string, unknown>[]
  }

  const target = (handle ?? db) as { unsafe: (q: string, p?: unknown[]) => { execute: () => Promise<unknown> } }
  const dialect = getDatabaseDialect() as 'sqlite' | 'postgres' | 'mysql'
  const adapted = loadQueryBuilder().toDialectPlaceholders(sql, dialect)
  return normalizeRows(await target.unsafe(adapted, params).execute())
}

async function execWrite(handle: unknown, sql: string, params: unknown[] = []): Promise<number> {
  if (isBunSqliteHandle(handle)) {
    const res = handle.run(sql, ...params)
    return mutationCount(res)
  }

  const target = (handle ?? db) as { unsafe: (q: string, p?: unknown[]) => { execute: () => Promise<unknown> } }
  const dialect = getDatabaseDialect() as 'sqlite' | 'postgres' | 'mysql'
  const adapted = loadQueryBuilder().toDialectPlaceholders(sql, dialect)
  return mutationCount(await target.unsafe(adapted, params).execute())
}

/**
 * A timestamp option read as an instant. A zoneless string is UTC, the form
 * sqlDateTime() writes: `new Date()` read it as the server's local time, so
 * west of UTC a message's availableAt landed hours late and relays skipped it.
 */
function toOutboxDate(value: Date | string | number): Date | null {
  return parseSqlDateTime(value)
}

function toIsoTimestamp(value?: Date | string): string {
  if (!value) return new Date().toISOString()
  if (value instanceof Date) return value.toISOString()

  const parsed = toOutboxDate(value)
  return parsed ? parsed.toISOString() : String(value)
}

function serializePayload(payload: unknown): string {
  if (typeof payload === 'string') return payload

  return JSON.stringify(payload ?? null)
}

function deserializePayload<TPayload = unknown>(raw: string): TPayload {
  try {
    return JSON.parse(raw) as TPayload
  }
  catch {
    return raw as unknown as TPayload
  }
}

function rowToMessage<TPayload = unknown>(row: OutboxRow): OutboxMessage<TPayload> {
  return {
    id: String(row.id),
    topic: String(row.topic),
    payload: deserializePayload<TPayload>(String(row.payload ?? 'null')),
    idempotencyKey: row.idempotency_key ?? null,
    status: (row.status as OutboxStatus) ?? 'pending',
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? 5),
    availableAt: String(row.available_at),
    publishedAt: row.published_at ?? null,
    lastError: row.last_error ?? null,
    createdAt: String(row.created_at),
  }
}

/**
 * Ensure the `outbox_messages` table and scheduling index exist.
 */
export async function ensureOutboxTable(dbHandle?: unknown): Promise<void> {
  const dialect = isBunSqliteHandle(dbHandle) ? 'sqlite' : getDatabaseDialect()

  if (dialect === 'mysql') {
    await execWrite(dbHandle, `CREATE TABLE IF NOT EXISTS outbox_messages (
      id VARCHAR(64) PRIMARY KEY,
      topic VARCHAR(255) NOT NULL,
      payload LONGTEXT NOT NULL,
      idempotency_key VARCHAR(255) UNIQUE NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'pending',
      attempts INT NOT NULL DEFAULT 0,
      max_attempts INT NOT NULL DEFAULT 5,
      available_at VARCHAR(64) NOT NULL,
      locked_until VARCHAR(64) NULL,
      published_at VARCHAR(64) NULL,
      last_error TEXT NULL,
      created_at VARCHAR(64) NOT NULL
    )`)
    const cols = await execQuery(dbHandle, `SHOW COLUMNS FROM outbox_messages LIKE 'locked_until'`)

    if (cols.length === 0) {
      await execWrite(dbHandle, 'ALTER TABLE outbox_messages ADD COLUMN locked_until VARCHAR(64) NULL')
    }

    const idxs = await execQuery(dbHandle, `SHOW INDEX FROM outbox_messages WHERE Key_name = 'idx_outbox_messages_status_available'`)

    if (idxs.length === 0) {
      await execWrite(dbHandle, 'CREATE INDEX idx_outbox_messages_status_available ON outbox_messages (status, available_at)')
    }

    return
  }

  await execWrite(dbHandle, `CREATE TABLE IF NOT EXISTS outbox_messages (
    id TEXT PRIMARY KEY,
    topic TEXT NOT NULL,
    payload TEXT NOT NULL,
    idempotency_key TEXT UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 5,
    available_at TEXT NOT NULL,
    locked_until TEXT,
    published_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL
  )`)

  if (dialect === 'postgres') {
    // Postgres supports ADD COLUMN IF NOT EXISTS natively, avoiding 42701 errors
    // that would abort an active surrounding transaction (SQLSTATE 25P02).
    await execWrite(dbHandle, 'ALTER TABLE outbox_messages ADD COLUMN IF NOT EXISTS locked_until TEXT')
  }
  else {
    // SQLite: inspect table_info before ALTER TABLE so we never raise an error inside a transaction.
    const cols = await execQuery(dbHandle, 'PRAGMA table_info(outbox_messages)')
    const hasLockedUntil = cols.some(c => String(c.name ?? '').toLowerCase() === 'locked_until')

    if (!hasLockedUntil) {
      await execWrite(dbHandle, 'ALTER TABLE outbox_messages ADD COLUMN locked_until TEXT')
    }
  }

  await execWrite(dbHandle, 'CREATE INDEX IF NOT EXISTS idx_outbox_messages_status_available ON outbox_messages (status, available_at)')
}

export interface OutboxService {
  ensureTable: typeof ensureOutboxTable
  record<TPayload = unknown>(input: OutboxRecordInput<TPayload>, tx?: unknown): Promise<OutboxMessage<TPayload>>
  relay<TPayload = unknown>(options: OutboxRelayOptions<TPayload>): Promise<OutboxRelayResult>
  prune(olderThanHours?: number, options?: OutboxPruneOptions): Promise<number>
  pendingCount(topic?: string, dbHandle?: unknown): Promise<number>
}

/**
 * Transactional Outbox service.
 */
export const Outbox: OutboxService = {
  /**
   * Ensure the `outbox_messages` table exists.
   */
  ensureTable: ensureOutboxTable,

  /**
   * Record a message in `outbox_messages`.
   *
   * When invoked inside `db.transaction(...)` (or passed an explicit `tx`),
   * the insert participates in the surrounding transaction and rolls back
   * atomically if the transaction aborts.
   *
   * When `idempotencyKey` matches an existing row, the existing message is
   * returned without creating a duplicate.
   */
  async record<TPayload = unknown>(
    input: OutboxRecordInput<TPayload>,
    tx?: unknown,
  ): Promise<OutboxMessage<TPayload>> {
    if (!input?.topic || typeof input.topic !== 'string')
      throw new Error('[outbox] Outbox.record() requires a non-empty topic')

    const id = input.id ?? crypto.randomUUID()
    const createdAt = new Date().toISOString()
    const availableAt = toIsoTimestamp(input.availableAt ?? createdAt)
    const rawMaxAttempts = input.maxAttempts
    const maxAttempts = rawMaxAttempts !== undefined && Number.isFinite(rawMaxAttempts)
      ? Math.max(1, Math.floor(rawMaxAttempts))
      : 5
    const idempotencyKey = input.idempotencyKey ?? null
    const serialized = serializePayload(input.payload)

    const dialect = isBunSqliteHandle(tx) ? 'sqlite' : getDatabaseDialect()

    if (idempotencyKey !== null) {
      // Use dialect-native conflict-ignoring INSERT so concurrent duplicate
      // idempotency keys never raise 23505 and abort a surrounding Postgres
      // transaction (SQLSTATE 25P02).
      const insertSql = dialect === 'mysql'
        ? `INSERT IGNORE INTO outbox_messages (
            id, topic, payload, idempotency_key, status, attempts, max_attempts, available_at, published_at, last_error, created_at
          ) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, NULL, NULL, ?)`
        : `INSERT INTO outbox_messages (
            id, topic, payload, idempotency_key, status, attempts, max_attempts, available_at, published_at, last_error, created_at
          ) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, NULL, NULL, ?)
          ON CONFLICT (idempotency_key) DO NOTHING`

      const inserted = await execWrite(
        tx,
        insertSql,
        [id, input.topic, serialized, idempotencyKey, maxAttempts, availableAt, createdAt],
      )

      if (inserted === 0) {
        const existing = await execQuery(
          tx,
          'SELECT * FROM outbox_messages WHERE idempotency_key = ? LIMIT 1',
          [idempotencyKey],
        )
        if (existing.length > 0)
          return rowToMessage<TPayload>(existing[0] as unknown as OutboxRow)
        throw new Error(`Outbox idempotency conflict for key "${idempotencyKey}": existing row is not visible in the current transaction snapshot`)
      }
    }
    else {
      await execWrite(
        tx,
        `INSERT INTO outbox_messages (
          id, topic, payload, idempotency_key, status, attempts, max_attempts, available_at, published_at, last_error, created_at
        ) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, NULL, NULL, ?)`,
        [id, input.topic, serialized, idempotencyKey, maxAttempts, availableAt, createdAt],
      )
    }

    return {
      id,
      topic: input.topic,
      payload: input.payload,
      idempotencyKey,
      status: 'pending',
      attempts: 0,
      maxAttempts,
      availableAt,
      publishedAt: null,
      lastError: null,
      createdAt,
    }
  },

  /**
   * Claim due pending messages and deliver them via `handler(msg)`.
   *
   * - Successful delivery marks the row `published` with `published_at`.
   * - Failures increment `attempts`, capture `last_error`, and either
   *   reschedule with exponential backoff (`status = 'pending'`) or
   *   transition to dead-letter (`status = 'failed'`) once `attempts >= max_attempts`.
   */
  async relay<TPayload = unknown>(options: OutboxRelayOptions<TPayload>): Promise<OutboxRelayResult> {
    const {
      handler,
      batchSize = 50,
      topic,
      baseBackoffMs = 1000,
      maxBackoffMs = 3_600_000,
      leaseTimeoutMs = 300_000,
      db: dbHandle,
    } = options

    if (typeof handler !== 'function')
      throw new Error('[outbox] Outbox.relay() requires a handler function')

    const fixedNow = options.now !== undefined
      ? (options.now instanceof Date ? options.now : (toOutboxDate(options.now) ?? new Date(Number.NaN)))
      : undefined
    const currentDate = () => fixedNow ? new Date(fixedNow.getTime()) : new Date()
    const nowDate = currentDate()
    const nowIso = nowDate.toISOString()
    const safeLeaseMs = Number.isFinite(leaseTimeoutMs) && leaseTimeoutMs > 0 ? Math.floor(leaseTimeoutMs) : 300_000
    const leaseUntilIso = new Date(nowDate.getTime() + safeLeaseMs).toISOString()
    const limit = Number.isFinite(batchSize) ? Math.max(1, Math.floor(batchSize)) : 50
    const jitterFactor = options.jitter !== undefined
      ? Math.min(1, Math.max(0, Number.isFinite(options.jitter) ? options.jitter : 0))
      : (fixedNow ? 0 : 0.2)

    // Reclaim stale 'processing' rows whose worker crashed past locked_until.
    try {
      const topicFilter = topic ? ' AND topic = ?' : ''
      const reclaimParams = topic ? [nowIso, nowIso, topic] : [nowIso, nowIso]
      await execWrite(
        dbHandle,
        `UPDATE outbox_messages SET status = 'pending', locked_until = NULL, available_at = ? WHERE status = 'processing' AND (locked_until IS NULL OR locked_until <= ?) AND attempts < max_attempts${topicFilter}`,
        reclaimParams,
      )
      const failParams = topic ? [nowIso, topic] : [nowIso]
      await execWrite(
        dbHandle,
        `UPDATE outbox_messages SET status = 'failed', locked_until = NULL, last_error = COALESCE(last_error, 'Processing lease expired') WHERE status = 'processing' AND (locked_until IS NULL OR locked_until <= ?) AND attempts >= max_attempts${topicFilter}`,
        failParams,
      )
    }
    catch (reclaimErr) {
      // Only tolerate legacy tables missing the `locked_until` column; rethrow
      // connection failures, deadlocks, or permission errors.
      const msg = reclaimErr instanceof Error ? reclaimErr.message : String(reclaimErr)
      if (!/locked_until|no such column|unknown column|does not exist/i.test(msg))
        throw reclaimErr
    }

    const whereClause = topic
      ? `status = 'pending' AND available_at <= ? AND topic = ?`
      : `status = 'pending' AND available_at <= ?`
    const selectParams = topic ? [nowIso, topic, limit] : [nowIso, limit]
    const dialect = isBunSqliteHandle(dbHandle) ? 'sqlite' : getDatabaseDialect()

    let candidates: Record<string, unknown>[]
    let preClaimed = false

    if (dialect === 'postgres') {
      // Claim due rows atomically with FOR UPDATE SKIP LOCKED so concurrent
      // workers do not contend on the same batch of rows. An attempt is counted
      // when a message is delivered, not here: a relay that stops part way
      // through its batch has not tried the messages it never reached.
      const pgParams = topic
        ? [leaseUntilIso, nowIso, topic, limit]
        : [leaseUntilIso, nowIso, limit]
      candidates = await execQuery(
        dbHandle,
        `UPDATE outbox_messages
         SET status = 'processing', locked_until = ?
         WHERE id IN (
           SELECT id FROM outbox_messages
           WHERE ${whereClause}
           ORDER BY available_at ASC, created_at ASC
           LIMIT ?
           FOR UPDATE SKIP LOCKED
         )
         RETURNING *`,
        pgParams,
      )
      preClaimed = true
      // RETURNING gives the rows in whatever order they were updated.
      const position = (row: Record<string, unknown>): string => `${toIsoTimestamp(row.available_at as string)} ${toIsoTimestamp(row.created_at as string)}`
      candidates.sort((a, b) => position(a) < position(b) ? -1 : position(a) > position(b) ? 1 : 0)
    }
    else {
      candidates = await execQuery(
        dbHandle,
        `SELECT * FROM outbox_messages WHERE ${whereClause} ORDER BY available_at ASC, created_at ASC LIMIT ?`,
        selectParams,
      )
    }

    const result: OutboxRelayResult = {
      claimed: 0,
      published: 0,
      retried: 0,
      failed: 0,
      errors: [],
    }

    for (const rawRow of candidates) {
      const row = rawRow as unknown as OutboxRow
      let attemptNumber: number
      let rowLeaseUntil = leaseUntilIso

      if (preClaimed) {
        const priorAttempts = Number(row.attempts ?? 0)
        attemptNumber = priorAttempts + 1
        // The batch was claimed under one lease and is delivered one at a time.
        // Start each message on a full lease, and leave it alone if the wait
        // was long enough for another relay to have taken it.
        rowLeaseUntil = new Date(currentDate().getTime() + safeLeaseMs).toISOString()
        const started = await execWrite(
          dbHandle,
          `UPDATE outbox_messages SET attempts = attempts + 1, locked_until = ? WHERE id = ? AND status = 'processing' AND attempts = ? AND locked_until = ?`,
          [rowLeaseUntil, row.id, priorAttempts, leaseUntilIso],
        )
        if (started === 0) continue
      }
      else {
        const claimNow = currentDate()
        rowLeaseUntil = new Date(claimNow.getTime() + safeLeaseMs).toISOString()
        // Atomic claim with lease prevents duplicate concurrent processing and enables crash recovery.
        const claimedCount = await execWrite(
          dbHandle,
          `UPDATE outbox_messages SET status = 'processing', attempts = attempts + 1, locked_until = ? WHERE id = ? AND status = 'pending'`,
          [rowLeaseUntil, row.id],
        )
        if (claimedCount === 0) continue

        attemptNumber = Number(row.attempts ?? 0) + 1
      }

      result.claimed++
      const maxAttempts = Number(row.max_attempts ?? 5)
      const message = rowToMessage<TPayload>({
        ...row,
        status: 'processing',
        attempts: attemptNumber,
      })

      try {
        await handler(message)
        const publishedAt = currentDate().toISOString()
        // Fence on active lease (status + attempt number + locked_until) so a stalled
        // worker whose lease was reclaimed cannot overwrite a peer's newer attempt.
        const updated = await execWrite(
          dbHandle,
          `UPDATE outbox_messages SET status = 'published', locked_until = NULL, published_at = ?, last_error = NULL WHERE id = ? AND status = 'processing' AND attempts = ? AND locked_until = ?`,
          [publishedAt, row.id, attemptNumber, rowLeaseUntil],
        )
        if (updated > 0)
          result.published++
      }
      catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err)
        result.errors.push({ id: row.id, error: errorMessage })

        if (attemptNumber >= maxAttempts) {
          const updated = await execWrite(
            dbHandle,
            `UPDATE outbox_messages SET status = 'failed', locked_until = NULL, last_error = ? WHERE id = ? AND status = 'processing' AND attempts = ? AND locked_until = ?`,
            [errorMessage, row.id, attemptNumber, rowLeaseUntil],
          )
          if (updated > 0)
            result.failed++
        }
        else {
          const safeBase = Number.isFinite(baseBackoffMs) ? Math.max(0, baseBackoffMs) : 1000
          const safeMax = Number.isFinite(maxBackoffMs) ? Math.max(0, maxBackoffMs) : 3_600_000
          const rawDelay = safeBase === 0 ? 0 : safeBase * (2 ** Math.min(60, Math.max(0, attemptNumber - 1)))
          const cappedDelay = Math.min(safeMax, Number.isFinite(rawDelay) ? rawDelay : safeMax)
          const jitterSpread = jitterFactor > 0 ? Math.floor(cappedDelay * jitterFactor * Math.random()) : 0
          const delayMs = Math.min(safeMax, cappedDelay + jitterSpread)
          const nextAvailable = new Date(currentDate().getTime() + delayMs).toISOString()
          const updated = await execWrite(
            dbHandle,
            `UPDATE outbox_messages SET status = 'pending', locked_until = NULL, available_at = ?, last_error = ? WHERE id = ? AND status = 'processing' AND attempts = ? AND locked_until = ?`,
            [nextAvailable, errorMessage, row.id, attemptNumber, rowLeaseUntil],
          )
          if (updated > 0)
            result.retried++
        }
      }
    }

    return result
  },

  /**
   * Delete published (and optionally failed) outbox rows older than `olderThanHours`.
   */
  async prune(olderThanHours: number = 24, options: OutboxPruneOptions = {}): Promise<number> {
    const nowMs = options.now ? (toOutboxDate(options.now)?.getTime() ?? Number.NaN) : Date.now()
    const safeHours = Number.isFinite(olderThanHours) ? Math.max(0, olderThanHours) : 0
    const cutoffIso = new Date(nowMs - safeHours * 3_600_000).toISOString()

    if (options.includeFailed) {
      return await execWrite(
        options.db,
        `DELETE FROM outbox_messages WHERE (status = 'published' AND COALESCE(published_at, created_at) <= ?) OR (status = 'failed' AND created_at <= ?)`,
        [cutoffIso, cutoffIso],
      )
    }

    return await execWrite(
      options.db,
      `DELETE FROM outbox_messages WHERE status = 'published' AND COALESCE(published_at, created_at) <= ?`,
      [cutoffIso],
    )
  },

  /**
   * Count messages currently in `pending` status (optionally filtered by topic).
   */
  async pendingCount(topic?: string, dbHandle?: unknown): Promise<number> {
    const rows = topic
      ? await execQuery(dbHandle, `SELECT COUNT(*) AS count FROM outbox_messages WHERE status = 'pending' AND topic = ?`, [topic])
      : await execQuery(dbHandle, `SELECT COUNT(*) AS count FROM outbox_messages WHERE status = 'pending'`)
    const first = rows[0]
    return Number(first?.count ?? first?.['COUNT(*)'] ?? 0)
  },
}
