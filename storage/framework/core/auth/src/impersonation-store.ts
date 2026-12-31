import type { ImpersonationSession, ImpersonationStore } from './impersonation'
import { appendToAuditChain, db, getDatabaseDialect, markContextWrote, sqlHelpers } from '@stacksjs/database/runtime'
import { config } from '@stacksjs/config'

interface Connection {
  unsafe(statement: string, parameters?: unknown[]): Promise<unknown>
}

/**
 * Record a platform operation before releasing protected data. Errors propagate.
 *
 * `auth_privileged_audits` is a hash chain (stacksjs/stacks#3611): each row
 * is appended as the next link, so `buddy audit-log:verify` shows an edit or a
 * deletion.
 */
export async function recordPrivilegedAccess(actorId: number, action: string, subjectId: number | null = null): Promise<void> {
  if (!Number.isSafeInteger(actorId) || actorId <= 0 || !/^[a-z][a-z0-9.:-]{1,63}$/.test(action)
    || (subjectId !== null && (!Number.isSafeInteger(subjectId) || subjectId <= 0)))
    throw new TypeError('Invalid privileged access audit.')

  await appendToAuditChain('auth_privileged_audits', {
    id: crypto.randomUUID(), session_id: null, actor_id: actorId, subject_id: subjectId, event: action, occurred_at: Date.now(), details: '{}',
  })
  markContextWrote()
}

function fromRow(row: Record<string, unknown>): ImpersonationSession {
  return {
    id: String(row.id), actorId: Number(row.actor_id), actorSessionId: String(row.actor_session_id),
    subjectId: Number(row.subject_id), reason: String(row.reason), expiresAt: Number(row.expires_at),
    endedAt: row.ended_at == null ? null : Number(row.ended_at),
  }
}

/** Explicit installation step, never invoked during an authentication request. */
export async function migrateImpersonationTables(): Promise<void> {
  await db.unsafe(`CREATE TABLE IF NOT EXISTS auth_impersonations (
    id VARCHAR(36) PRIMARY KEY, credential_hash VARCHAR(64) NOT NULL UNIQUE,
    actor_id BIGINT NOT NULL, actor_session_id VARCHAR(255) NOT NULL,
    subject_id BIGINT NOT NULL, reason VARCHAR(500) NOT NULL,
    expires_at BIGINT NOT NULL, ended_at BIGINT
  )`).execute()
  await db.unsafe(`CREATE TABLE IF NOT EXISTS auth_privileged_audits (
    id VARCHAR(36) PRIMARY KEY, session_id VARCHAR(36),
    actor_id BIGINT NOT NULL, subject_id BIGINT, event VARCHAR(64) NOT NULL,
    occurred_at BIGINT NOT NULL, details TEXT NOT NULL
  )`).execute()
}

/** Framework migration hook for applications opting into support viewing. */
export async function migrateEnabledImpersonationTables(): Promise<void> {
  if (config.auth.impersonation?.enabled) await migrateImpersonationTables()
}

/** Database transactions make session transitions and their audits inseparable. */
export function createDatabaseImpersonationStore(): ImpersonationStore {
  const sql = () => sqlHelpers(getDatabaseDialect())
  // Inside the caller's transaction (as a savepoint), so the session change
  // and its chained audit row commit or roll back together.
  async function audit(session: ImpersonationSession, event: string, now: number, details: unknown) {
    await appendToAuditChain('auth_privileged_audits', {
      id: crypto.randomUUID(), session_id: session.id, actor_id: session.actorId, subject_id: session.subjectId, event, occurred_at: now, details: JSON.stringify(details),
    })
  }

  async function locked(tx: Connection, id: string): Promise<ImpersonationSession | null> {
    const helpers = sql()
    const rows = await tx.unsafe(`SELECT id, actor_id, actor_session_id, subject_id, reason, expires_at, ended_at
      FROM auth_impersonations WHERE id = ${helpers.param(1)}${helpers.isPostgres || helpers.isMysql ? ' FOR UPDATE' : ''}`, [id]) as Record<string, unknown>[]
    return rows[0] ? fromRow(rows[0]) : null
  }

  return {
    async create(session, credentialHash) {
      await db.transaction(async raw => {
        const tx = raw as unknown as Connection
        const values = sql().params(session.id, credentialHash, session.actorId, session.actorSessionId,
          session.subjectId, session.reason, session.expiresAt)
        await tx.unsafe(`INSERT INTO auth_impersonations
          (id, credential_hash, actor_id, actor_session_id, subject_id, reason, expires_at)
          VALUES (${values.sql})`, values.values)
        await audit(session, 'started', Date.now(), { reason: session.reason })
      })
      markContextWrote()
    },
    async find(hash) {
      const rows = await db.primary.unsafe(`SELECT id, actor_id, actor_session_id, subject_id, reason, expires_at, ended_at
        FROM auth_impersonations WHERE credential_hash = ${sql().param(1)}`, [hash]) as Record<string, unknown>[]
      return rows[0] ? fromRow(rows[0]) : null
    },
    async acceptAccess(id, access, now) {
      const accepted = await db.transaction(async raw => {
        const tx = raw as unknown as Connection
        const session = await locked(tx, id)
        const acceptedAt = Math.max(now, Date.now())
        if (!session || session.endedAt !== null || session.expiresAt <= acceptedAt) return false

        await audit(session, 'accessed', acceptedAt, access)
        return true
      })
      if (accepted) markContextWrote()
      return accepted
    },
    async end(id, actorId, now) {
      await db.transaction(async raw => {
        const tx = raw as unknown as Connection
        const session = await locked(tx, id)
        if (!session || session.actorId !== actorId || session.endedAt !== null) return

        const values = sql().params(now, id)
        await tx.unsafe(`UPDATE auth_impersonations SET ended_at = ${sql().param(1)} WHERE id = ${sql().param(2)}`, values.values)
        await audit(session, 'ended', now, {})
      })
      markContextWrote()
    },
  }
}
