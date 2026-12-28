import type { ImpersonationSession } from '@stacksjs/auth'
import { createHash } from 'node:crypto'
import { Action } from '@stacksjs/actions/runtime'
import { createDatabaseImpersonationStore, IMPERSONATION_HEADER, requestImpersonation } from '@stacksjs/auth'
import { db, getDatabaseDialect, sqlHelpers } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'
import { hasFullAccountAccess } from './token-request'

const IMPERSONATION_COOKIE_NAME = 'stacks_impersonation'

function isMissingTableError(err: unknown): boolean {
  const e = err as { message?: string, code?: string } | null
  const msg = String(e?.message ?? err ?? '').toLowerCase()
  return e?.code === '42P01'
    || e?.code === 'ER_NO_SUCH_TABLE'
    || msg.includes('no such table')
    || msg.includes("doesn't exist")
    || /relation "[^"]*" does not exist/i.test(msg)
}

function readImpersonationCredential(request: RequestInstance): string | null {
  const fromHeader = request.header?.(IMPERSONATION_HEADER) ?? request.headers?.get?.(IMPERSONATION_HEADER)
  if (typeof fromHeader === 'string' && fromHeader.trim())
    return fromHeader.trim()

  const cookieFn = (request as RequestInstance & { cookie?: (name: string) => string | null | undefined }).cookie
  const fromCookie = typeof cookieFn === 'function'
    ? cookieFn.call(request, IMPERSONATION_COOKIE_NAME)
    : request.cookies?.get?.(IMPERSONATION_COOKIE_NAME)
  if (typeof fromCookie === 'string' && fromCookie.trim())
    return fromCookie.trim()

  return null
}

function hashCredential(credential: string): string {
  return createHash('sha256').update(credential).digest('hex')
}

async function resolveUserLabel(userId: number): Promise<string | undefined> {
  try {
    const row = await db
      .selectFrom('users')
      .select(['name', 'email'])
      .where('id', '=', userId)
      .executeTakeFirst() as { name?: string | null, email?: string | null } | undefined
    if (!row)
      return undefined
    return row.email || row.name || undefined
  }
  catch {
    return undefined
  }
}

async function findActiveSessionForActor(actorId: number, now: number): Promise<ImpersonationSession | null> {
  try {
    const sql = sqlHelpers(getDatabaseDialect())
    const rows = await db.primary.unsafe(
      `SELECT id, actor_id, actor_session_id, subject_id, reason, expires_at, ended_at
       FROM auth_impersonations
       WHERE actor_id = ${sql.param(1)} AND ended_at IS NULL AND expires_at > ${sql.param(2)}
       ORDER BY expires_at DESC LIMIT 1`,
      [actorId, now],
    ) as unknown as Record<string, unknown>[]
    const row = rows[0]
    if (!row)
      return null
    return {
      id: String(row.id),
      actorId: Number(row.actor_id),
      actorSessionId: String(row.actor_session_id),
      subjectId: Number(row.subject_id),
      reason: String(row.reason),
      expiresAt: Number(row.expires_at),
      endedAt: row.ended_at == null ? null : Number(row.ended_at),
    }
  }
  catch (err) {
    if (isMissingTableError(err))
      return null
    throw err
  }
}

/**
 * Report whether the current authenticated request or operator has an active
 * impersonation (support-view) session, matching `<ImpersonationBanner />`.
 */
export default new Action({
  name: 'ImpersonationStatusAction',
  description: 'Return active impersonation status for the signed-in session',
  method: 'GET',

  async handle(request: RequestInstance) {
    const user = await request.user()
    if (!user)
      return response.unauthorized('Unauthorized')
    if (!await hasFullAccountAccess(request))
      return response.forbidden('A full-access session is required to read impersonation status.')

    const userId = Number(user.id)
    const now = Date.now()
    let session: ImpersonationSession | null = requestImpersonation()

    if (!session) {
      const credential = readImpersonationCredential(request)
      if (credential) {
        try {
          const found = await createDatabaseImpersonationStore().find(hashCredential(credential))
          if (
            found
            && found.endedAt === null
            && found.expiresAt > now
            && (found.actorId === userId || found.subjectId === userId)
          ) {
            session = found
          }
        }
        catch (err) {
          if (!isMissingTableError(err))
            throw err
        }
      }
    }

    if (!session && Number.isSafeInteger(userId) && userId > 0) {
      session = await findActiveSessionForActor(userId, now)
    }

    if (!session || session.endedAt !== null || session.expiresAt <= now) {
      return response.json(
        { active: false },
        { headers: { 'Cache-Control': 'private, no-store' } },
      )
    }

    const [subjectLabel, actorLabel] = await Promise.all([
      resolveUserLabel(session.subjectId),
      resolveUserLabel(session.actorId),
    ])

    return response.json(
      {
        active: true,
        sessionId: session.id,
        subjectId: session.subjectId,
        subject: subjectLabel ?? `User #${session.subjectId}`,
        actorId: session.actorId,
        ...(actorLabel ? { actor: actorLabel } : {}),
        reason: session.reason,
        expiresAt: session.expiresAt,
      },
      { headers: { 'Cache-Control': 'private, no-store' } },
    )
  },
})
