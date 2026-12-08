import type { ImpersonationSession } from '@stacksjs/auth'
import { createHash } from 'node:crypto'
import { Action } from '@stacksjs/actions/runtime'
import { createDatabaseImpersonationStore, IMPERSONATION_HEADER, requestImpersonation } from '@stacksjs/auth'
import { clearRequestImpersonation } from '@stacksjs/auth/impersonation-auth'
import { db, getDatabaseDialect, sqlHelpers } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'
import { hasFullAccountAccess } from './token-request'

const IMPERSONATION_COOKIE_NAME = 'stacks_impersonation'

function isHttpsRequest(request: RequestInstance): boolean {
  const req = request as unknown as { url?: string, header?: (name: string) => string | undefined, headers?: Headers }
  const proto = req.header?.('x-forwarded-proto') ?? req.headers?.get?.('x-forwarded-proto')
  if (typeof proto === 'string' && proto.split(',')[0]?.trim().toLowerCase() === 'https')
    return true
  return typeof req.url === 'string' && req.url.startsWith('https://')
}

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
  const req = request as unknown as {
    header?: (name: string) => string | undefined
    headers?: Headers
    cookie?: (name: string) => string | undefined
    get?: (key: string) => unknown
    input?: (key: string) => unknown
  }
  const fromHeader = req.header?.(IMPERSONATION_HEADER) ?? req.headers?.get?.(IMPERSONATION_HEADER)
  if (typeof fromHeader === 'string' && fromHeader.trim())
    return fromHeader.trim()

  const fromCookie = req.cookie?.(IMPERSONATION_COOKIE_NAME)
  if (typeof fromCookie === 'string' && fromCookie.trim())
    return fromCookie.trim()

  const fromBody = req.input?.('credential') ?? req.get?.('credential')
  if (typeof fromBody === 'string' && fromBody.trim())
    return fromBody.trim()

  return null
}

function hashCredential(credential: string): string {
  return createHash('sha256').update(credential).digest('hex')
}

async function findActiveSessionForActor(actorId: number, sessionId?: string): Promise<ImpersonationSession | null> {
  try {
    const sql = sqlHelpers(getDatabaseDialect())
    const rows = sessionId
      ? await db.primary.unsafe(
          `SELECT id, actor_id, actor_session_id, subject_id, reason, expires_at, ended_at
           FROM auth_impersonations
           WHERE id = ${sql.param(1)} AND actor_id = ${sql.param(2)} AND ended_at IS NULL
           LIMIT 1`,
          [sessionId, actorId],
        ) as unknown as Record<string, unknown>[]
      : await db.primary.unsafe(
          `SELECT id, actor_id, actor_session_id, subject_id, reason, expires_at, ended_at
           FROM auth_impersonations
           WHERE actor_id = ${sql.param(1)} AND ended_at IS NULL
           ORDER BY expires_at DESC LIMIT 1`,
          [actorId],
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
 * End the active impersonation (support-view) session and record the closure
 * in the tamper-evident privileged audit chain.
 */
export default new Action({
  name: 'StopImpersonationAction',
  description: 'End the active impersonation session and return to the operator session',
  method: 'POST',

  async handle(request: RequestInstance) {
    const user = await request.user()
    if (!user)
      return response.unauthorized('Unauthorized')
    if (!await hasFullAccountAccess(request))
      return response.forbidden('A full-access session is required to manage impersonation.')

    // When `requestImpersonation()` is present, `Auth.getUserFromToken()` has already
    // verified the underlying bearer/session belongs to `verifiedImpersonation.actorId`,
    // while `request.user()` resolves to the impersonated subject (`subjectId`).
    const verifiedImpersonation = requestImpersonation()
    const actorId = verifiedImpersonation ? verifiedImpersonation.actorId : Number(user.id)
    const store = createDatabaseImpersonationStore()
    let session: ImpersonationSession | null = verifiedImpersonation

    if (!session) {
      const credential = readImpersonationCredential(request)
      if (credential) {
        try {
          session = await store.find(hashCredential(credential))
        }
        catch (err) {
          if (!isMissingTableError(err))
            throw err
        }
      }
    }

    if (!session && Number.isSafeInteger(actorId) && actorId > 0) {
      const req = request as unknown as { input?: (k: string) => unknown, get?: (k: string) => unknown }
      const rawSessionId = req.input?.('sessionId') ?? req.get?.('sessionId')
      const requestedSessionId = typeof rawSessionId === 'string' && rawSessionId.trim() ? rawSessionId.trim() : undefined
      session = await findActiveSessionForActor(actorId, requestedSessionId)
    }

    const secureAttr = isHttpsRequest(request) ? '; Secure' : ''
    const headers: Record<string, string> = {
      'Cache-Control': 'private, no-store',
      'Set-Cookie': `${IMPERSONATION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secureAttr}`,
    }

    if (!session) {
      clearRequestImpersonation()
      return response.json({ active: false, ended: false }, { headers })
    }

    if (session.actorId !== actorId) {
      return response.json(
        { error: 'Only the initiating operator can end this impersonation session.' },
        { status: 403, headers: { 'Cache-Control': 'private, no-store' } },
      )
    }

    if (session.endedAt === null) {
      await store.end(session.id, actorId, Date.now())
    }

    clearRequestImpersonation()

    return response.json(
      {
        active: false,
        ended: true,
        sessionId: session.id,
      },
      { headers },
    )
  },
})
