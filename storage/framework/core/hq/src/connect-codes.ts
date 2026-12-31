import type { SqlClient, SqlDialectOption } from './types'
import { randomBytes } from 'node:crypto'
import { dialectOf, placeholder, runSql, tableName } from './sql'

const DEFAULT_CLAIM_TIMEOUT_MS = 30_000

/**
 * Build a 36-char timestamp-prefixed claim token (`<13-digit-epoch-ms>-<22-hex>`).
 * Fits in existing `CHAR(36)` SQL columns while supporting lexicographic stale-claim takeover
 * across SQLite, PostgreSQL, and MySQL without schema changes.
 */
function makeClaimToken(nowMs: number): string {
  const ts = String(Math.max(0, Math.floor(nowMs))).padStart(13, '0').slice(0, 13)
  return `${ts}-${randomBytes(11).toString('hex')}`
}

function staleClaimCutoff(staleBeforeMs: number): string {
  return `${String(Math.max(0, Math.floor(staleBeforeMs))).padStart(13, '0').slice(0, 13)}-`
}

/**
 * One pending or approved connect attempt.
 *
 * The code itself is never stored: `codeHash` is its SHA-256, and
 * `sealedGrant` is the keys encrypted under a key derived from the code. A
 * copy of this table therefore yields neither a code that can be polled nor
 * the keys an approved one is waiting to hand over.
 */
export type ConnectCodeStatus = 'pending' | 'approving' | 'approved' | 'locked'

export interface ConnectCodeClaimOptions {
  now?: number
  staleBefore?: number
}

export interface ConnectCodeRecord {
  codeHash: string
  /** The app the CLI named, shown on the approve page. */
  app: string
  status: ConnectCodeStatus
  sealedGrant: string | null
  /** Epoch milliseconds. */
  expiresAt: number
}

export interface ConnectCodeStore {
  create: (record: ConnectCodeRecord) => Promise<void>
  find: (codeHash: string) => Promise<ConnectCodeRecord | null>
  /**
   * Atomically claim a PENDING record (or reclaim a stale APPROVING record older than `staleBefore`)
   * before provisioning resources, preventing concurrent replays from double-provisioning.
   */
  claim?: (codeHash: string, options?: ConnectCodeClaimOptions) => Promise<string | null>
  /** Finalize a claimed record to APPROVED with its sealed grant. */
  completeApproval?: (codeHash: string, claimToken: string, sealedGrant: string) => Promise<boolean>
  /** Release an in-flight claim back to PENDING if provisioning failed. */
  releaseClaim?: (codeHash: string, claimToken: string) => Promise<void>
  /**
   * Record a failed confirmation attempt durably across workers and return the
   * updated attempt count. Once `count >= maxAttempts`, implementations lock
   * out the pending code so no replica can approve it.
   */
  recordFailedAttempt?: (codeHash: string, maxAttempts: number) => Promise<number>
  /** Move a PENDING record to approved. `false` when it is missing or already approved. */
  approve: (codeHash: string, sealedGrant: string) => Promise<boolean>
  /**
   * Take an APPROVED record, removing it. Must be atomic: of two concurrent
   * calls exactly one gets the record, which is what makes a code single-use.
   */
  consume: (codeHash: string) => Promise<ConnectCodeRecord | null>
  /** Drop records that expired before `now` (epoch ms). */
  prune: (now: number) => Promise<void>
}

export function createMemoryConnectCodeStore(): ConnectCodeStore & { records: () => ConnectCodeRecord[] } {
  const records = new Map<string, ConnectCodeRecord>()
  const claims = new Map<string, { token: string, claimedAt: number }>()
  const failedAttempts = new Map<string, number>()
  return {
    async create(record) {
      records.set(record.codeHash, { ...record })
      failedAttempts.delete(record.codeHash)
    },
    async find(codeHash) {
      const record = records.get(codeHash)
      return record ? { ...record } : null
    },
    async claim(codeHash, opts) {
      const record = records.get(codeHash)
      if (!record)
        return null

      const nowMs = opts?.now ?? Date.now()
      const staleBefore = opts?.staleBefore ?? (nowMs - DEFAULT_CLAIM_TIMEOUT_MS)
      const currentClaim = claims.get(codeHash)
      const canReclaimStale = record.status === 'approving' && (!currentClaim || currentClaim.claimedAt <= staleBefore)
      if (record.status !== 'pending' && !canReclaimStale)
        return null

      const token = makeClaimToken(nowMs)
      records.set(codeHash, { ...record, status: 'approving' })
      claims.set(codeHash, { token, claimedAt: nowMs })
      return token
    },
    async completeApproval(codeHash, claimToken, sealedGrant) {
      const record = records.get(codeHash)
      if (!record || record.status !== 'approving' || claims.get(codeHash)?.token !== claimToken)
        return false

      claims.delete(codeHash)
      failedAttempts.delete(codeHash)
      records.set(codeHash, { ...record, status: 'approved', sealedGrant })
      return true
    },
    async releaseClaim(codeHash, claimToken) {
      const record = records.get(codeHash)
      if (!record || record.status !== 'approving' || claims.get(codeHash)?.token !== claimToken)
        return

      claims.delete(codeHash)
      records.set(codeHash, { ...record, status: 'pending' })
    },
    async recordFailedAttempt(codeHash, maxAttempts) {
      const record = records.get(codeHash)
      if (!record)
        return maxAttempts
      if (record.status === 'locked')
        return maxAttempts
      if (record.status !== 'pending')
        return maxAttempts

      const next = (failedAttempts.get(codeHash) ?? 0) + 1
      failedAttempts.set(codeHash, next)

      if (next >= maxAttempts) {
        records.set(codeHash, { ...record, status: 'locked' })
        claims.delete(codeHash)
      }

      return next
    },
    async approve(codeHash, sealedGrant) {
      const record = records.get(codeHash)
      if (!record || record.status !== 'pending')
        return false

      claims.delete(codeHash)
      failedAttempts.delete(codeHash)
      records.set(codeHash, { ...record, status: 'approved', sealedGrant })
      return true
    },
    async consume(codeHash) {
      const record = records.get(codeHash)
      if (!record || record.status !== 'approved')
        return null

      claims.delete(codeHash)
      failedAttempts.delete(codeHash)
      records.delete(codeHash)
      return { ...record }
    },
    async prune(now) {
      for (const [hash, record] of records) {
        if (record.expiresAt < now) {
          records.delete(hash)
          claims.delete(hash)
          failedAttempts.delete(hash)
        }
      }
    },
    records: () => [...records.values()].map(record => ({ ...record })),
  }
}

export const CONNECT_CODES_TABLE = 'hq_connect_codes'

export interface ConnectCodesSchemaOptions {
  table?: string
  /** `'auto'` asks the database on first use. Default `'sqlite'`. */
  dialect?: SqlDialectOption
}

/** The package-owned schema for connect codes, for a migration or `ensureConnectCodesTable`. */
export function connectCodesMigrationSql(options: ConnectCodesSchemaOptions = {}): string[] {
  const table = tableName(options.table ?? CONNECT_CODES_TABLE)
  return [
    `CREATE TABLE IF NOT EXISTS ${table} (`
    + 'code_hash CHAR(64) NOT NULL,'
    + 'app VARCHAR(64) NOT NULL,'
    + 'status VARCHAR(16) NOT NULL,'
    + 'sealed_grant TEXT,'
    + 'claim CHAR(36),'
    + 'failed_attempts INTEGER NOT NULL DEFAULT 0,'
    + 'expires_at BIGINT NOT NULL,'
    + 'PRIMARY KEY (code_hash)'
    + ')',
  ]
}

export async function ensureConnectCodesTable(client: SqlClient, options: ConnectCodesSchemaOptions = {}): Promise<void> {
  for (const sql of connectCodesMigrationSql(options))
    await runSql(client, sql)
}

/**
 * Idempotent additive migration for older `hq_connect_codes` tables that were
 * created before `failed_attempts` existed. Safe to run on fresh databases too.
 */
export function connectCodesAddFailedAttemptsMigrationSql(options: ConnectCodesSchemaOptions = {}): string {
  const table = tableName(options.table ?? CONNECT_CODES_TABLE)
  return `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS failed_attempts INTEGER NOT NULL DEFAULT 0;`
}

/**
 * A `ConnectCodeStore` over `hq_connect_codes`.
 *
 * `approve` and `consume` each win or lose by writing a random claim in a
 * guarded UPDATE and reading it back. That needs neither RETURNING nor an
 * affected-row count, so one implementation is atomic on all three dialects.
 */
export function sqlConnectCodeStore(client: SqlClient, options: ConnectCodesSchemaOptions = {}): ConnectCodeStore {
  const table = tableName(options.table ?? CONNECT_CODES_TABLE)
  const dialect = dialectOf(client, options.dialect)
  const columns = 'code_hash, app, status, sealed_grant, claim, expires_at'

  const placeholders = async (): Promise<(n: number) => string> => {
    const spoken = await dialect()
    return n => placeholder(spoken, n)
  }

  const toRecord = (row: Record<string, unknown>): ConnectCodeRecord => ({
    codeHash: String(row.code_hash),
    app: String(row.app),
    status: row.status === 'approved' || row.status === 'consumed'
      ? 'approved'
      : row.status === 'approving'
        ? 'approving'
        : row.status === 'locked'
          ? 'locked'
          : 'pending',
    sealedGrant: row.sealed_grant == null ? null : String(row.sealed_grant),
    expiresAt: Number(row.expires_at),
  })

  async function row(codeHash: string): Promise<Record<string, unknown> | null> {
    const p = await placeholders()
    return (await runSql(client, `SELECT ${columns} FROM ${table} WHERE code_hash = ${p(1)} LIMIT 1`, [codeHash]))[0] ?? null
  }

  /** Move a record from one status to another; true only for the caller whose claim landed. */
  async function transition(codeHash: string, from: string, to: string, sealedGrant?: string): Promise<Record<string, unknown> | null> {
    const claim = crypto.randomUUID()
    const p = await placeholders()

    if (sealedGrant === undefined) {
      await runSql(client, `UPDATE ${table} SET status = ${p(1)}, claim = ${p(2)} WHERE code_hash = ${p(3)} AND status = ${p(4)}`, [to, claim, codeHash, from])
    }
    else {
      await runSql(client, `UPDATE ${table} SET status = ${p(1)}, claim = ${p(2)}, sealed_grant = ${p(3)} WHERE code_hash = ${p(4)} AND status = ${p(5)}`, [to, claim, sealedGrant, codeHash, from])
    }

    const after = await row(codeHash)
    return after && after.status === to && after.claim === claim ? after : null
  }

  const MAX_FALLBACK_ATTEMPTS = 10_000
  const fallbackAttempts = new Map<string, number>()
  let warnedMissingFailedAttempts = false

  return {
    async create(record) {
      const p = await placeholders()
      await runSql(
        client,
        `INSERT INTO ${table} (code_hash, app, status, sealed_grant, expires_at) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)})`,
        [record.codeHash, record.app, record.status, record.sealedGrant, record.expiresAt],
      )
    },
    async find(codeHash) {
      const found = await row(codeHash)
      // A consumed row is on its way out; to a reader it is already gone.
      return found && found.status !== 'consumed' ? toRecord(found) : null
    },
    async claim(codeHash, opts) {
      const nowMs = opts?.now ?? Date.now()
      const staleBefore = opts?.staleBefore ?? (nowMs - DEFAULT_CLAIM_TIMEOUT_MS)
      const claim = makeClaimToken(nowMs)
      const cutoff = staleClaimCutoff(staleBefore)
      const p = await placeholders()
      await runSql(
        client,
        `UPDATE ${table} SET status = ${p(1)}, claim = ${p(2)} WHERE code_hash = ${p(3)} AND (status = ${p(4)} OR (status = ${p(5)} AND (claim IS NULL OR claim < ${p(6)})))`,
        ['approving', claim, codeHash, 'pending', 'approving', cutoff],
      )
      const after = await row(codeHash)
      return after && after.status === 'approving' && after.claim === claim ? claim : null
    },
    async completeApproval(codeHash, claimToken, sealedGrant) {
      const p = await placeholders()
      // Two-step dialect-safe completion:
      // 1) Write sealed_grant while still in 'approving' so pollConnect() cannot
      //    consume/delete the row before our ownership check.
      // 2) Verify we still hold the exclusive 'approving' claim with our sealed_grant.
      // 3) Transition 'approving' -> 'approved' without a racy post-approved SELECT.
      await runSql(
        client,
        `UPDATE ${table} SET sealed_grant = ${p(1)} WHERE code_hash = ${p(2)} AND status = ${p(3)} AND claim = ${p(4)}`,
        [sealedGrant, codeHash, 'approving', claimToken],
      )
      const verified = await row(codeHash)
      if (!verified || verified.status !== 'approving' || verified.claim !== claimToken || verified.sealed_grant !== sealedGrant)
        return false

      await runSql(
        client,
        `UPDATE ${table} SET status = ${p(1)} WHERE code_hash = ${p(2)} AND status = ${p(3)} AND claim = ${p(4)}`,
        ['approved', codeHash, 'approving', claimToken],
      )
      return true
    },
    async releaseClaim(codeHash, claimToken) {
      const p = await placeholders()
      await runSql(
        client,
        `UPDATE ${table} SET status = ${p(1)}, claim = NULL WHERE code_hash = ${p(2)} AND status = ${p(3)} AND claim = ${p(4)}`,
        ['pending', codeHash, 'approving', claimToken],
      )
    },
    async recordFailedAttempt(codeHash, maxAttempts) {
      const p = await placeholders()
      let count: number

      try {
        await runSql(
          client,
          `UPDATE ${table} SET failed_attempts = COALESCE(failed_attempts, 0) + 1 WHERE code_hash = ${p(1)} AND status = ${p(2)}`,
          [codeHash, 'pending'],
        )
        const rows = await runSql(
          client,
          `SELECT failed_attempts FROM ${table} WHERE code_hash = ${p(1)} LIMIT 1`,
          [codeHash],
        )
        count = rows[0] ? Number(rows[0].failed_attempts ?? 1) : maxAttempts
      }
      catch {
        // Older table without failed_attempts column: degrade gracefully while still locking out in DB.
        if (!warnedMissingFailedAttempts) {
          warnedMissingFailedAttempts = true
          console.warn(`[hq] "${table}" is missing the failed_attempts column; falling back to in-memory lockout tracking until migrated.`)
        }

        if (fallbackAttempts.size >= MAX_FALLBACK_ATTEMPTS && !fallbackAttempts.has(codeHash)) {
          const oldest = fallbackAttempts.keys().next().value
          if (oldest !== undefined)
            fallbackAttempts.delete(oldest)
        }

        count = (fallbackAttempts.get(codeHash) ?? 0) + 1
        fallbackAttempts.set(codeHash, count)
      }

      if (count >= maxAttempts) {
        fallbackAttempts.delete(codeHash)
        await runSql(
          client,
          `UPDATE ${table} SET status = ${p(1)}, claim = NULL WHERE code_hash = ${p(2)} AND status = ${p(3)}`,
          ['locked', codeHash, 'pending'],
        )
      }

      return count
    },
    async approve(codeHash, sealedGrant) {
      // Claim via 'approving' first so a concurrent CLI poll/consume cannot
      // overwrite the claim or delete the row before the read-back check.
      const claimed = await transition(codeHash, 'pending', 'approving', sealedGrant)
      if (!claimed)
        return false

      const p = await placeholders()
      await runSql(
        client,
        `UPDATE ${table} SET status = ${p(1)} WHERE code_hash = ${p(2)} AND status = ${p(3)} AND claim = ${p(4)}`,
        ['approved', codeHash, 'approving', claimed.claim],
      )
      return true
    },
    async consume(codeHash) {
      const taken = await transition(codeHash, 'approved', 'consumed')
      if (!taken)
        return null

      const p = await placeholders()
      await runSql(client, `DELETE FROM ${table} WHERE code_hash = ${p(1)}`, [codeHash])
      return toRecord(taken)
    },
    async prune(now) {
      const p = await placeholders()
      await runSql(client, `DELETE FROM ${table} WHERE expires_at < ${p(1)}`, [now])
      if (fallbackAttempts.size > 0)
        fallbackAttempts.clear()
    },
  }
}
