type UserModel = NonNullable<Awaited<ReturnType<typeof User.find>>>
import { HttpError } from '@stacksjs/error-handling'
import { log } from '@stacksjs/logging'
import { ormReady, User } from '@stacksjs/orm'
import { verifyHash } from '@stacksjs/security'
import { config } from '@stacksjs/config'
import { db, getDatabaseDialect, parseSqlDateTime, sqlDateTime, tableHasColumn } from '@stacksjs/database/runtime'
import { clientAddress, getCurrentRequest } from '@stacksjs/router'
import { authCookieToken } from './cookie'
import { DUMMY_BCRYPT_HASH } from './internal-constants'
import { findAuthUserRowByEmail, isDisabledAccount, normalizeAuthEmail } from './credential-user'
import { RateLimiter } from './rate-limiter'
import { withVerifiedPassword } from './credential-version'
import { signedIn } from './last-login'
import { announceSecurityEvent } from './security-events'
import { schedulePasswordRehash } from './password-rehash'
import { sessionCredentialIdentifier } from './session-credential'
import { idleTimeoutMs, sessionLifetimeMs } from './session-policy'

function sessionTable(identifier: string): 'sessions' | 'auth_browser_sessions' {
  return identifier.startsWith('bs1:') ? 'auth_browser_sessions' : 'sessions'
}

function generateSessionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Read the active request's IP + User-Agent for session fingerprinting.
 * Returns nulls when called outside a request scope.
 *
 * The previous implementation hardcoded both fields to `null`,
 * defeating hijack detection (a stolen sessionId from a coffee-shop
 * laptop is indistinguishable from the legitimate owner without
 * IP/UA fingerprints to compare against). See
 * stacksjs/stacks#1860 H-6.
 */
export function readRequestFingerprint(
  override?: { ip?: string | null, userAgent?: string | null },
): { ip: string | null, userAgent: string | null, inRequest?: boolean } {
  if (override) {
    return {
      ip: override.ip ?? null,
      userAgent: override.userAgent ?? null,
    }
  }
  const req = getCurrentRequest()
  if (!req) return { ip: null, userAgent: null, inRequest: false }

  // The address trusted proxies vouch for (`clientAddress()`). This read the
  // first `X-Forwarded-For` entry, which the client writes: whoever held a
  // stolen session id could name the owner's address and pass the IP check
  // that exists to stop them.
  const headers = req.headers
  const ip = clientAddress(req as Request)
  const userAgent = headers?.get?.('user-agent') || headers?.get?.('User-Agent') || null
  return { ip, userAgent, inRequest: true }
}

/**
 * Decide whether a stored session must be rejected because its captured
 * fingerprint no longer matches the current request (basic hijack detection,
 * stacksjs/stacks#1985 — H-6 stored these fields but never compared them).
 *
 * OFF by default: a legitimately changing client IP (mobile/VPN) would
 * otherwise lock the real user out. Opt in via
 * `config.auth.session.enforceFingerprint` — `true` enforces both fields, or
 * `{ ip, userAgent }` enforces each independently (userAgent-only is the
 * safest, since it rarely changes for a real user).
 *
 * A session logged in without a value is never compared on that field, and a
 * check outside any request compares nothing. Inside a request, a User-Agent
 * the session stored but the request lacks IS a mismatch: the header is the
 * client's to send or omit, so treating its absence as "nothing to compare"
 * let anyone holding a stolen session id pass the check by leaving it out.
 * A missing address is not, since the client cannot remove its own socket
 * peer - it is missing for every request or none. On mismatch we reject THIS
 * request but leave the session row intact - the real owner (original
 * fingerprint) keeps working; we don't punish them for an attacker's attempt.
 */
export function fingerprintMismatch(
  enforce: boolean | { ip?: boolean, userAgent?: boolean } | undefined | null,
  stored: { ip?: unknown, userAgent?: unknown },
  current: { ip: string | null, userAgent: string | null, inRequest?: boolean },
): boolean {
  if (!enforce)
    return false

  const enforceIp = enforce === true || !!enforce.ip
  const enforceUa = enforce === true || !!enforce.userAgent
  if (!enforceIp && !enforceUa)
    return false

  // A missing stored value (login without headers) is never compared, and
  // neither is anything outside a request. See the doc comment for the one
  // absence that does count: a User-Agent omitted inside a request.
  if (enforceIp && current.ip != null && stored.ip != null && String(stored.ip) !== current.ip)
    return true
  if (enforceUa && stored.userAgent != null && current.userAgent != null && String(stored.userAgent) !== current.userAgent)
    return true
  if (enforceUa && stored.userAgent != null && current.userAgent == null && current.inRequest === true)
    return true

  return false
}

function sessionFingerprintRejected(session: { ip_address?: unknown, user_agent?: unknown }): boolean {
  return fingerprintMismatch(
    config.auth?.session?.enforceFingerprint,
    { ip: session.ip_address, userAgent: session.user_agent },
    readRequestFingerprint(),
  )
}

const DEFAULT_DATABASE_SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000

/**
 * How long a database-backed browser session lasts, in milliseconds:
 * `override`, else `auth.session.lifetime`, else 24 hours. Every path that
 * writes a `sessions` row reads it here, so a lifetime set to meet an access
 * policy applies to all of them (stacksjs/stacks#3597).
 *
 * None lasts longer than `auth.sessionLifetime`, which is 12 hours under a
 * compliance profile (stacksjs/stacks#3602).
 */
export function databaseSessionLifetimeMs(override?: number): number {
  const lifetime = override ?? config.auth?.session?.lifetime ?? DEFAULT_DATABASE_SESSION_LIFETIME_MS
  if (!Number.isFinite(lifetime) || lifetime < 1000)
    throw new TypeError('[auth] Database browser-session lifetime must be at least one second in milliseconds.')
  const cap = sessionLifetimeMs()
  return cap > 0 ? Math.min(lifetime, cap) : lifetime
}

/**
 * Authenticate a user via email and password, creating a session.
 * Sessions are persisted to the database so they survive server restarts.
 *
 * The `fingerprint` override is mainly for tests; in normal HTTP
 * handling the active request's IP + UA are captured automatically.
 */
export async function sessionLogin(
  email: string,
  password: string,
  fingerprint?: { ip?: string | null, userAgent?: string | null, previousSession?: string },
): Promise<{ user: UserModel, sessionId: string }> {
  // A misconfigured lifetime fails before any credential is checked.
  const lifetime = databaseSessionLifetimeMs()

  // Per-email brute-force lockout. The token-login path (Auth.attempt) has
  // always gated on RateLimiter; the session path previously did not, leaving
  // it open to unlimited credential stuffing. Mirror that path exactly,
  // including the ordering: check lockout state up front but enforce it only
  // AFTER the unconditional hash below, so a locked-out account and a
  // wrong-password attempt spend the same CPU and can't be told apart by
  // response timing (the lockout-timing oracle, stacksjs/stacks#1860 H-9).
  const normalizedEmail = normalizeAuthEmail(email || '')
  const isRateLimited = await RateLimiter.isRateLimited(normalizedEmail)

  // The row says whether the account is disabled; the model is built from it.
  const row = await findAuthUserRowByEmail(normalizedEmail)
  const user = row ? await User.make(row) as UserModel : undefined

  // Always run hash verification to prevent timing-based user enumeration
  const hashToVerify = user?.password || DUMMY_BCRYPT_HASH
  const isValid = await verifyHash(password, hashToVerify)

  if (isRateLimited) {
    announceSecurityEvent('user:login-failed', { id: user?.id ?? null, email: normalizedEmail || null, reason: 'locked' })
    throw new HttpError(429, 'Too many login attempts. Please try again later.')
  }

  if (!isValid || !user) {
    await RateLimiter.recordFailedAttempt(normalizedEmail)
    announceSecurityEvent('user:login-failed', { id: user?.id ?? null, email: normalizedEmail || null, reason: 'invalid-credentials' })
    throw new HttpError(401, 'Invalid credentials')
  }

  // The right password for a disabled account (stacksjs/stacks#3605) gets
  // the same answer as a wrong one, and is recorded as what it is.
  if (isDisabledAccount(row)) {
    announceSecurityEvent('user:login-failed', { id: user.id ?? null, email: normalizedEmail || null, reason: 'disabled' })
    throw new HttpError(401, 'Invalid credentials')
  }

  await RateLimiter.resetAttempts(normalizedEmail)

  // Mitigate session fixation: if the incoming request already carries a
  // `session_id` cookie (e.g. a pre-login or previously authenticated session),
  // revoke it before issuing the new session credential (matching
  // `startBrowserSession()`).
  const currentReq = getCurrentRequest()
  const previousSession = fingerprint?.previousSession
    ?? (currentReq ? (authCookieToken(currentReq, { name: 'session_id' }) ?? currentReq.cookie?.('session_id')) : undefined)

  const sessionId = generateSessionId()
  const expiresAt = new Date(Date.now() + lifetime)
  // Match renewal's representable deadline; MySQL TIMESTAMP would otherwise
  // round fractional seconds upward and extend the initial session lifetime.
  if (getDatabaseDialect() === 'mysql') expiresAt.setUTCMilliseconds(0)
  const { ip, userAgent } = readRequestFingerprint(fingerprint)

  // Persist session to database. Throw on failure rather than returning
  // an unusable sessionId (the previous code's "fall back to memory-only"
  // path was a lie — there was no in-memory store, so the caller got
  // a session ID that no subsequent `sessionCheck` could resolve and
  // the user appeared logged in for exactly one response).
  // See stacksjs/stacks#1860 H-6.
  let persisted: boolean | null
  try {
    persisted = await withVerifiedPassword(user.id!, hashToVerify, async () => {
      if (previousSession && previousSession !== sessionId) {
        try {
          await sessionLogout(previousSession)
        }
        catch (err) {
          // If a legacy app carries a `bs1_` cookie while only the `sessions`
          // table exists (or vice versa), do not let an absent sibling table
          // block login — re-throw any real revocation failure.
          const msg = err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err)
          const missingTable = /^(?:no such table:|relation "[^"]+" does not exist|Table '[^']+' doesn't exist)/i.test(msg)
          if (!missingTable) throw err
        }
      }
      await db.insertInto('sessions')
        .values({
          id: sessionId,
          user_id: user.id!,
          ip_address: ip,
          user_agent: userAgent,
          payload: '{}',
          last_activity: Math.floor(Date.now() / 1000),
          expires_at: sqlDateTime(expiresAt),
        })
        .execute()
      const stored = await db.primary.selectFrom('sessions')
        .where('id', '=', sessionId).select(['user_id', 'expires_at']).executeTakeFirst()
      if (!stored || String(stored.user_id) !== String(user.id)
        || parseSqlDateTime(stored.expires_at)?.getTime() !== expiresAt.getTime()
        || (parseSqlDateTime(stored.expires_at)?.getTime() ?? 0) <= Date.now())
        throw new Error('Session insert did not persist a usable credential for the verified user.')
      await signedIn({ id: user.id!, email: user.email })
      return true
    })
  }
  catch (err) {
    log.error(`[auth] Session persistence failed for user#${user.id}: ${(err as Error).message}`)
    throw new HttpError(500, 'Session could not be created. Ensure the `sessions` table exists (run `./buddy migrate`).')
  }
  if (!persisted)
    throw new HttpError(401, 'Invalid credentials')

  schedulePasswordRehash(user.id!, password, hashToVerify)
  log.debug(`[auth] Session created for user#${user.id}`)
  return { user, sessionId }
}

/**
 * Destroy the session for the given session ID.
 */
export async function sessionLogout(sessionId: string): Promise<void> {
  const identifier = sessionCredentialIdentifier(sessionId)
  if (!identifier) return
  sessionId = identifier
  // A failed delete must reach the caller: otherwise a copied cookie remains
  // valid while the user is told they signed out (stacksjs/stacks#2599).
  await db.transaction(async () => {
    let observed = db.primary.selectFrom(sessionTable(sessionId)).where('id', '=', sessionId).select('id')
    if (getDatabaseDialect() !== 'sqlite') observed = observed.lockForUpdate()
    const current = await observed.executeTakeFirst()
    // Opaque credentials are byte-sensitive even with a case/accent-insensitive
    // database collation. A metadata identifier's Unicode alias is not a cookie.
    if (!current || String(current.id) !== sessionId) return
    await db.deleteFrom(sessionTable(sessionId)).where('id', '=', sessionId).execute()
    // A trigger can suppress a DELETE without throwing. Check the committed
    // outcome we promise, not merely whether the statement returned normally.
    const remaining = await db.primary.selectFrom(sessionTable(sessionId))
      .where('id', '=', sessionId).select('id').executeTakeFirst()
    if (remaining)
      throw new HttpError(500, 'Session could not be destroyed.')
  })
  log.debug('[auth] Session destroyed')
}

/**
 * Destroy every session for a user — the credential-change sweep.
 * Sessions are validated purely on row existence + `expires_at`, never
 * re-checked against the password hash, so without this a stolen
 * session cookie survives a password reset for up to 24h
 * (stacksjs/stacks#1947).
 *
 * Like `sessionLogout`, real failures propagate (fail loud): a reset
 * that reports success while the attacker's session lives would be a
 * lie. An absent legacy `sessions` table, an application's own table of
 * that name (one with no `user_id`), or an unapplied browser-session
 * migration has no credential to revoke. A missing trigger dependency is
 * still a real failure and rolls back both credential families.
 */
export async function sessionDestroyAll(userId: number, options: { exceptId?: string } = {}): Promise<void> {
  const exceptId = options.exceptId?.startsWith('bs1_')
    ? sessionCredentialIdentifier(options.exceptId)
    : options.exceptId
  if (options.exceptId?.startsWith('bs1_') && !exceptId)
    throw new TypeError('[auth] Invalid browser session credential to preserve.')
  await db.transaction(async () => {
    for (const table of ['sessions', 'auth_browser_sessions'] as const) {
      // `sessions` is the legacy store's name, and an application can own a
      // table of that name for something else (an analytics product's visitor
      // sessions). Without a `user_id` column it cannot hold a legacy auth
      // session, since sessionLogin's insert names that column, so there is
      // nothing here to revoke. Asked of the catalog first: a DELETE that
      // fails on the missing column would roll the password change back.
      if (table === 'sessions' && !(await tableHasColumn('sessions', 'user_id'))) continue
      try {
        // A savepoint permits an absent legacy table without poisoning the
        // PostgreSQL transaction or skipping the other credential family.
        await db.transaction(async () => {
          let removal = db.deleteFrom(table).where('user_id', '=', userId)
          if (exceptId !== undefined) removal = removal.where('id', '!=', exceptId)
          await removal.execute()
          let check = db.primary.selectFrom(table).where('user_id', '=', userId)
          if (exceptId !== undefined) check = check.where('id', '!=', exceptId)
          if (await check.select('id').executeTakeFirst())
            throw new HttpError(500, 'Sessions could not be destroyed.')
        })
      }
      catch (error) {
        if (missingSessionTable(error) !== table) throw error
      }
    }
  })
}

function errorText(error: unknown): string {
  return error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error)
}

/** The session table an error says does not exist, if it says so. */
function missingSessionTable(error: unknown): 'sessions' | 'auth_browser_sessions' | undefined {
  const missing = /^(?:no such table: (?:main\.)?(sessions|auth_browser_sessions)|relation "(sessions|auth_browser_sessions)" does not exist|Table '(?:[^'.]+\.)?(sessions|auth_browser_sessions)' doesn't exist)$/i.exec(errorText(error))
  const table = missing?.slice(1).find(name => name !== undefined)?.toLowerCase()
  return table === 'sessions' || table === 'auth_browser_sessions' ? table : undefined
}

/**
 * Delete a session that is refused anyway, if the database takes the write.
 * The refusal is the answer. A delete that fails is tried again by the next
 * request that presents the session, and is no reason to report the lookup
 * as failed.
 */
async function forgetRefusedSession(cleanup: Promise<void>): Promise<void> {
  try {
    await cleanup
  }
  catch (error) {
    log.warn(`[auth] Could not delete a refused session, which stays refused: ${errorText(error)}`)
  }
}

/** Delete the observed expired version without removing a concurrent renewal. */
async function deleteObservedExpiredSession(sessionId: string, expiresAt: unknown): Promise<void> {
  const cleanup = db.deleteFrom(sessionTable(sessionId)).where('id', '=', sessionId)
  await (expiresAt == null
    ? cleanup.whereNull('expires_at')
    : cleanup.where('expires_at', '=', expiresAt)).execute()
}

/** Delete only the orphaned session version whose absent owner we observed. */
async function deleteObservedOrphanedSession(
  sessionId: string,
  userId: number,
  expiresAt: unknown,
): Promise<void> {
  let cleanup = db.deleteFrom(sessionTable(sessionId))
    .where('id', '=', sessionId)
    .where('user_id', '=', userId)
  cleanup = expiresAt == null
    ? cleanup.whereNull('expires_at')
    : cleanup.where('expires_at', '=', expiresAt)
  await cleanup.execute()
}

/**
 * Whether the session's owner may still use it: the account exists and is
 * not disabled (stacksjs/stacks#3605). Disabling deletes an account's
 * sessions; this also ends one that was being created while it ran. Every
 * column is read, so a schema without `disabled_at` behaves as before. The
 * caller deletes a session that fails: enabling the account again does not
 * bring one back.
 */
async function sessionOwnerUsable(userId: number, lock = false): Promise<boolean> {
  let query = db.primary.selectFrom('users')
    .where('id', '=', userId)
    .selectAll()
  if (lock && getDatabaseDialect() !== 'sqlite') query = query.lockForUpdate()
  const owner = await query.executeTakeFirst() as Record<string, unknown> | undefined
  return owner !== undefined && !isDisabledAccount(owner)
}

function sessionIdleTimeoutExceeded(lastActivity: unknown): boolean {
  // The idle timeout as the compliance profile resolves it (stacksjs/stacks#3602).
  const idleMs = idleTimeoutMs()
  if (idleMs <= 0)
    return false

  const seconds = Number(lastActivity)
  if (!Number.isFinite(seconds) || seconds <= 0)
    return true
  return Date.now() - seconds * 1000 > idleMs
}

async function deleteObservedIdleSession(sessionId: string, userId: number, expiresAt: unknown, lastActivity: unknown): Promise<void> {
  let cleanup = db.deleteFrom(sessionTable(sessionId))
    .where('id', '=', sessionId)
    .where('user_id', '=', userId)
  cleanup = expiresAt == null
    ? cleanup.whereNull('expires_at')
    : cleanup.where('expires_at', '=', expiresAt)
  cleanup = lastActivity == null
    ? cleanup.whereNull('last_activity')
    : cleanup.where('last_activity', '=', lastActivity)
  await cleanup.execute()
}

const DEFAULT_SESSION_TOUCH_INTERVAL_MS = 60_000

/**
 * Resolve the minimum age (in milliseconds) `last_activity` must reach before
 * `touchSessionActivity()` issues an `UPDATE`. Defaults to 60 seconds so GET
 * traffic does not contend on row writes on every request.
 *
 * Configurable via:
 * - explicit `overrideMs` option
 * - `config.auth.session.touchInterval` (ms) / `activityTouchInterval` (ms)
 * - `AUTH_SESSION_TOUCH_INTERVAL_MS` (ms) or `AUTH_SESSION_TOUCH_INTERVAL` (seconds)
 */
export function resolveSessionTouchIntervalMs(overrideMs?: number): number {
  if (overrideMs !== undefined) {
    if (!Number.isFinite(overrideMs) || overrideMs < 0)
      throw new TypeError('[auth] Session activity touch interval must be a non-negative number of milliseconds.')
    return overrideMs
  }

  const sessionCfg = config.auth?.session as { touchInterval?: number, activityTouchInterval?: number } | undefined
  const configured = sessionCfg?.touchInterval ?? sessionCfg?.activityTouchInterval
  if (configured !== undefined && Number.isFinite(configured) && configured >= 0)
    return configured

  const envMs = process.env.AUTH_SESSION_TOUCH_INTERVAL_MS
  if (envMs !== undefined && envMs.trim() !== '') {
    const parsed = Number(envMs)
    if (Number.isFinite(parsed) && parsed >= 0)
      return parsed
  }

  const envSec = process.env.AUTH_SESSION_TOUCH_INTERVAL
  if (envSec !== undefined && envSec.trim() !== '') {
    const parsed = Number(envSec)
    if (Number.isFinite(parsed) && parsed >= 0)
      return parsed * 1000
  }

  return DEFAULT_SESSION_TOUCH_INTERVAL_MS
}

async function touchSessionActivity(
  sessionId: string,
  expiresAt: unknown,
  lastActivity: unknown,
  touchIntervalMs?: number,
): Promise<boolean> {
  const idleMs = idleTimeoutMs()
  if (idleMs <= 0 && !sessionId.startsWith('bs1:'))
    return false

  const baseIntervalMs = resolveSessionTouchIntervalMs(touchIntervalMs)
  // Keep idle-timeout accuracy when an idle timeout shorter than 2x the touch
  // debounce is configured so active users are never prematurely expired.
  const effectiveIntervalMs = idleMs > 0
    ? Math.min(baseIntervalMs, Math.floor(idleMs / 2))
    : baseIntervalMs

  const nowSec = Math.floor(Date.now() / 1000)
  const lastSec = Number(lastActivity)
  if (effectiveIntervalMs > 0 && Number.isFinite(lastSec) && lastSec > 0) {
    const ageMs = (nowSec - lastSec) * 1000
    if (ageMs < effectiveIntervalMs)
      return false
  }

  let touch = db.updateTable(sessionTable(sessionId))
    .set({ last_activity: nowSec })
    .where('id', '=', sessionId)
  touch = expiresAt == null ? touch.whereNull('expires_at') : touch.where('expires_at', '=', expiresAt)
  touch = lastActivity == null ? touch.whereNull('last_activity') : touch.where('last_activity', '=', lastActivity)
  try {
    await touch.execute()
  }
  catch (error) {
    // Bookkeeping, as a token's last use is: a write the database does not
    // take leaves the session signed in with the activity it last recorded,
    // and the idle timeout counting from there.
    log.warn(`[auth] Could not record activity on a session, which keeps its last recorded activity: ${errorText(error)}`)
    return false
  }
  return true
}

/** Get the authenticated user from a session ID. */
export async function sessionUser(
  sessionId: string,
  options?: { touchIntervalMs?: number },
): Promise<UserModel | undefined> {
  const identifier = sessionCredentialIdentifier(sessionId)
  if (!identifier) return undefined
  sessionId = identifier
  try {
    const query = db.primary.selectFrom(sessionTable(sessionId)).where('id', '=', sessionId)
    const session = config.auth?.session?.enforceFingerprint
      ? await query.select(['id', 'user_id', 'expires_at', 'last_activity', 'ip_address', 'user_agent']).executeTakeFirst()
      : await query.select(['id', 'user_id', 'expires_at', 'last_activity']).executeTakeFirst()

    if (!session || String(session.id) !== sessionId)
      return undefined

    const expiresAt = parseSqlDateTime(session.expires_at)?.getTime() ?? 0
    if (Date.now() >= expiresAt) {
      // Delete only the expired version we read. A concurrent refresh may have
      // renewed this session before the cleanup reaches the database.
      await forgetRefusedSession(deleteObservedExpiredSession(sessionId, session.expires_at))
      return undefined
    }

    if (sessionIdleTimeoutExceeded(session.last_activity)) {
      await forgetRefusedSession(deleteObservedIdleSession(sessionId, session.user_id as number, session.expires_at, session.last_activity))
      return undefined
    }

    if (sessionFingerprintRejected(session)) {
      log.warn(`[auth] Session fingerprint mismatch - rejecting request (possible hijack, session left intact)`)
      return undefined
    }

    const userId = session.user_id as number
    if (!await sessionOwnerUsable(userId)) {
      await forgetRefusedSession(deleteObservedOrphanedSession(sessionId, userId, session.expires_at))
      return undefined
    }
    if (typeof User.find !== 'function')
      await ormReady
    const user = await User.find(userId)
    if (!user) {
      await forgetRefusedSession(deleteObservedOrphanedSession(sessionId, userId, session.expires_at))
      return undefined
    }
    await touchSessionActivity(sessionId, session.expires_at, session.last_activity, options?.touchIntervalMs)
    return user
  }
  catch (error) {
    // No sessions table, no database sessions: nobody signed in with one.
    // Any other failure is a lookup that could not be made, which says
    // nothing about the visitor. Answered as "nobody", a database that was
    // busy for a moment signed out every session it touched (the page gate
    // sent them to sign in). The caller decides what a failed check means.
    if (missingSessionTable(error) === sessionTable(sessionId))
      return undefined
    throw error
  }
}

/**
 * Check if a session is authenticated.
 */
export async function sessionCheck(
  sessionId: string,
  options?: { touchIntervalMs?: number },
): Promise<boolean> {
  const identifier = sessionCredentialIdentifier(sessionId)
  if (!identifier) return false
  sessionId = identifier
  try {
    const query = db.primary.selectFrom(sessionTable(sessionId)).where('id', '=', sessionId)
    const session = config.auth?.session?.enforceFingerprint
      ? await query.select(['id', 'user_id', 'expires_at', 'last_activity', 'ip_address', 'user_agent']).executeTakeFirst()
      : await query.select(['id', 'user_id', 'expires_at', 'last_activity']).executeTakeFirst()

    if (!session || String(session.id) !== sessionId)
      return false

    const expiresAt = parseSqlDateTime(session.expires_at)?.getTime() ?? 0
    if (Date.now() >= expiresAt) {
      await forgetRefusedSession(deleteObservedExpiredSession(sessionId, session.expires_at))
      return false
    }

    if (sessionIdleTimeoutExceeded(session.last_activity)) {
      await forgetRefusedSession(deleteObservedIdleSession(sessionId, session.user_id as number, session.expires_at, session.last_activity))
      return false
    }

    if (sessionFingerprintRejected(session))
      return false

    const userId = session.user_id as number
    if (!await sessionOwnerUsable(userId)) {
      await forgetRefusedSession(deleteObservedOrphanedSession(sessionId, userId, session.expires_at))
      return false
    }

    await touchSessionActivity(sessionId, session.expires_at, session.last_activity, options?.touchIntervalMs)

    return true
  }
  catch (error) {
    // As in `sessionUser`: only a missing sessions table means nobody.
    if (missingSessionTable(error) === sessionTable(sessionId))
      return false
    throw error
  }
}

/**
 * Refresh a session's expiry time.
 * Non-positive or non-finite TTLs are rejected without changing the session.
 *
 * Under a session lifetime (`auth.sessionLifetime`, 12 hours under a
 * compliance profile) a refresh counts as activity and never moves the
 * deadline later, so no session outlives the lifetime its sign-in set
 * (stacksjs/stacks#3602).
 */
export async function sessionRefresh(sessionId: string, ttlMs: number = 24 * 60 * 60 * 1000): Promise<boolean> {
  const identifier = sessionCredentialIdentifier(sessionId)
  if (!identifier) return false
  sessionId = identifier
  if (!Number.isFinite(ttlMs) || ttlMs <= 0)
    return false

  try {
    const query = db.primary.selectFrom(sessionTable(sessionId)).where('id', '=', sessionId)
    const session = config.auth?.session?.enforceFingerprint
      ? await query.select(['id', 'user_id', 'expires_at', 'last_activity', 'ip_address', 'user_agent']).executeTakeFirst()
      : await query.select(['id', 'user_id', 'expires_at', 'last_activity']).executeTakeFirst()

    if (!session || String(session.id) !== sessionId)
      return false

    const expiresAt = parseSqlDateTime(session.expires_at)?.getTime() ?? 0
    if (Date.now() >= expiresAt) {
      await deleteObservedExpiredSession(sessionId, session.expires_at)
      return false
    }

    if (sessionIdleTimeoutExceeded(session.last_activity)) {
      await deleteObservedIdleSession(sessionId, session.user_id as number, session.expires_at, session.last_activity)
      return false
    }

    if (sessionFingerprintRejected(session))
      return false

    return await db.transaction(async () => {
      const mysql = getDatabaseDialect() === 'mysql'
      if (mysql) {
        // MySQL emulates RETURNING with reads. Lock the observed version first
        // so a repeatable-read snapshot cannot report a concurrently deleted
        // or replaced session as an updated row.
        const current = await db.primary.selectFrom(sessionTable(sessionId))
          .where('id', '=', sessionId).where('expires_at', '=', session.expires_at)
          .select('id').lockForUpdate().executeTakeFirst()
        if (!current || String(current.id) !== sessionId) return false
      }
      const userId = session.user_id as number
      if (!await sessionOwnerUsable(userId, true)) {
        await deleteObservedOrphanedSession(sessionId, userId, session.expires_at)
        return false
      }
      const requestedExpiry = Date.now() + ttlMs
      const newExpiry = new Date(sessionLifetimeMs() > 0 ? Math.min(requestedExpiry, expiresAt) : requestedExpiry)
      // MySQL's whole-second TIMESTAMP must not round the promised deadline
      // upward. An unrepresentably short TTL must leave the session intact.
      // UTC avoids reinterpreting the repeated local hour at DST fallback.
      if (mysql) newExpiry.setUTCMilliseconds(0)
      if (!Number.isFinite(newExpiry.getTime()) || newExpiry.getTime() <= Date.now())
        return false
      const lastActivity = Math.floor(Date.now() / 1000)
      const result = await db.updateTable(sessionTable(sessionId))
        .set({
          expires_at: sqlDateTime(newExpiry),
          last_activity: lastActivity,
        })
        .where('id', '=', sessionId)
        .where('expires_at', '=', session.expires_at)
        .where('user_id', '=', session.user_id)
        .returning('id')
        .executeTakeFirst()

      // Do not revive a session which expired while the UPDATE waited. Throw
      // inside the transaction so its writes roll back before returning false.
      if (Date.now() >= expiresAt || Date.now() >= newExpiry.getTime())
        throw new Error('[auth] Session expired during renewal.')

      // Compare against the observed version: another refresh or expiry
      // change must not be overwritten by this stale reader. Returning a row
      // preserves same-value MySQL refreshes, unlike changed-row counts.
      if (!result) return false

      // RETURNING may be emulated, and a trigger may alter or suppress the
      // update. Verify the actual stored credential before committing it.
      let storedQuery = db.primary.selectFrom(sessionTable(sessionId)).where('id', '=', sessionId)
        .select(['id', 'user_id', 'expires_at', 'last_activity'])
      if (mysql) storedQuery = storedQuery.lockForUpdate()
      const stored = await storedQuery.executeTakeFirst()
      if (!stored || String(stored.id) !== sessionId || String(stored.user_id) !== String(session.user_id)
        || parseSqlDateTime(stored.expires_at)?.getTime() !== newExpiry.getTime()
        || Number(stored.last_activity) !== lastActivity
        || Date.now() >= Math.min(expiresAt, newExpiry.getTime()))
        throw new Error('[auth] Session renewal did not persist the requested credential.')
      if (!await sessionOwnerUsable(userId, true))
        throw new Error('[auth] Session owner disappeared or was disabled during renewal.')
      return true
    })
  }
  catch {
    return false
  }
}

export interface SessionAuthFacade {
  login: typeof sessionLogin
  logout: typeof sessionLogout
  destroyAll: typeof sessionDestroyAll
  user: typeof sessionUser
  check: typeof sessionCheck
  refresh: typeof sessionRefresh
}

export const SessionAuth: SessionAuthFacade = {
  login: sessionLogin,
  logout: sessionLogout,
  destroyAll: sessionDestroyAll,
  user: sessionUser,
  check: sessionCheck,
  refresh: sessionRefresh,
}
