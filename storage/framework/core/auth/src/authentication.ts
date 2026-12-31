
type UserModel = NonNullable<Awaited<ReturnType<typeof User.find>>>
import type {
  AuthCredentials,
  AuthenticatedUser,
  AuthToken,
  NewAccessToken,
  OAuthClientRow,
  PersonalAccessToken,
  TokenCreateOptions,
} from '@stacksjs/types'
import { config } from '@stacksjs/config'
import { db, getDatabaseDialect, isInTransaction, parseSqlDateTime } from '@stacksjs/database/runtime'
import { HttpError } from '@stacksjs/error-handling'
import type { EnhancedRequest } from '@stacksjs/bun-router'
import { formatDate, hydrateRow, User } from '@stacksjs/orm'
import { getCurrentRequest, request } from '@stacksjs/router'
import { requestToken } from './request-token'
import { signInTokenOptions } from './request-fingerprint'
import { sessionDestroyAll, sessionLogout, sessionUser } from './session-auth'
import { idleTimeoutMs, idleTooLong } from './session-policy'
import { revokeTokenPair, revokeTokenPairs } from './token-revocation'
import { Buffer } from 'node:buffer'
import { createHash, timingSafeEqual } from 'node:crypto'
import { decrypt, encrypt, verifyHash } from '@stacksjs/security'
import { log } from '@stacksjs/logging'
import { DUMMY_BCRYPT_HASH } from './internal-constants'
import { findAuthUserByEmail, findAuthUserRowByEmail, isDisabledAccount, isUserDisabled, normalizeAuthEmail } from './credential-user'
import { RateLimiter } from './rate-limiter'
import { withVerifiedPassword } from './credential-version'
import { signedIn } from './last-login'
import { announceSecurityEvent } from './security-events'
import { tokenDate, tokenTimestamps } from './token-dates'
import { schedulePasswordRehash } from './password-rehash'
import { IMPERSONATION_HEADER } from './impersonation'
import type { ImpersonationGrant } from './impersonation'
import { authenticatedImpersonationService, clearRequestImpersonation, resolveRequestImpersonation } from './impersonation-auth'
import type { AuthGuard, AuthGuardFactory, AuthGuardName } from './guards'
import { StatefulAuthGuard } from './guards'
import type { RememberTokenStore } from './remember-me'
import { extractRememberCookie, getDefaultRememberTokenStore, REMEMBER_ROTATION_GRACE_SECONDS, revokePresentedRememberToken, revokeRememberTokens, setDefaultRememberTokenStore, verifyRememberCookie } from './remember-me'

/**
 * The signed-in user on a request is the User model row this class resolves
 * (stacksjs/stacks#3236).
 *
 * The router cannot name it, since this package depends on the router, so it
 * declares `RequestTypeRegistry` for the owner of the user to fill. It is the
 * row `User.find` returns, the same type `user()` and `getUserFromToken()`
 * answer with, so an app's own User model and its columns come through.
 */
declare module '@stacksjs/router' {
  interface RequestTypeRegistry {
    user: UserModel
  }
}

interface VerifiedCredentials {
  user: UserModel
  plaintext: string
  hash: string
}

/**
 * Per-request auth state, scoped to the active `EnhancedRequest` via
 * a Symbol-keyed slot on the request object. Replaces the three
 * `private static` fields on `Auth` (`authUser`, `currentToken`,
 * `clientSecret`) that were shared across every concurrent request
 * in the process — a textbook cross-tenant state-leak vector.
 *
 * The container is lazily allocated on first read inside a request
 * scope. Outside a request scope (CLI scripts, queued jobs, tests
 * that don't call `runWithRequest`) `authStateOrNull()` returns
 * `null`, which the `Auth` methods interpret as "no caching" — every
 * lookup hits the DB. See stacksjs/stacks#1860 A-2.
 */
interface RequestAuthState {
  authUser?: UserModel
  currentToken?: PersonalAccessToken
  clientSecret?: string
  /** Whether the current request user was authenticated via remember-me cookie. */
  viaRemember?: boolean
  /** Freshly rotated remember-me Set-Cookie header when authenticated via remember cookie. */
  rotatedRememberCookie?: string
  /** Request-scoped default guard override set by `Auth.shouldUse()`. */
  defaultGuard?: string
  /**
   * The bearer this request already resolved with `getUserFromToken`, so the
   * auth middleware and the action that asks again share one lookup (and one
   * last-seen write) instead of each doing it.
   */
  resolvedToken?: { token: string, user: UserModel, accessToken: PersonalAccessToken }
}

const REQUEST_AUTH_STATE_KEY = Symbol.for('stacks.requestAuthState')

function authStateOrNull(): RequestAuthState | null {
  const req = getCurrentRequest() as (EnhancedRequest & { [k: symbol]: unknown }) | undefined
  if (!req) return null

  let state = req[REQUEST_AUTH_STATE_KEY] as RequestAuthState | undefined

  if (!state) {
    state = {}
    ;(req as Record<symbol, unknown>)[REQUEST_AUTH_STATE_KEY] = state
  }

  return state
}

/**
 * Hash a token using SHA-256 before storing in the database.
 * The plain token is returned to the user; only the hash is persisted.
 */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/**
 * The activity columns of an `oauth_access_tokens` row, as a raw read returns
 * them. `unknown` on purpose: `db.primary` rows are untyped, and the
 * timestamps are strings on SQLite but may come back as `Date` elsewhere, so a
 * `string | null` here promised a shape the read never checked.
 * `parseSqlDateTime` takes either, and the revoke compares against the value
 * exactly as it was read.
 */
interface AccessTokenActivity {
  id?: unknown
  created_at?: unknown
  updated_at?: unknown
}

/** Whether the token sat unused past the idle timeout, as the compliance profile resolves it (stacksjs/stacks#3602). */
function accessTokenExceededIdleTimeout(accessToken: AccessTokenActivity): boolean {
  return idleTooLong(parseSqlDateTime(accessToken.updated_at ?? accessToken.created_at))
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function revokeObservedIdleAccessToken(accessToken: AccessTokenActivity): Promise<void> {
  let revoke = db.updateTable('oauth_access_tokens')
    .set({ revoked: true })
    .where('id', '=', accessToken.id as number)
    .where('revoked', '=', false)

  // `== null`: a row read without the column is as unseen as one holding NULL,
  // and `updated_at = undefined` would match nothing.
  revoke = accessToken.updated_at == null
    ? revoke.whereNull('updated_at')
    : revoke.where('updated_at', '=', accessToken.updated_at as string | Date)

  try {
    await revoke.execute()
  }
  catch (error) {
    // Refused either way: the token is idle by its own last use, and the
    // next lookup finds it so and tries the revoke again.
    log.warn(`[auth] Could not revoke idle token#${String(accessToken.id)}, which stays refused: ${errorText(error)}`)
  }
}

/**
 * Record that a token was used, if the database takes the write.
 *
 * The last use is bookkeeping, not part of whether the token is good. A
 * write that fails (a locked SQLite file, a database refusing writes for a
 * moment) leaves the old value and the owner signed in. Thrown, it read as
 * "no such user" to every caller that catches, and the page gate sent valid
 * sessions to sign in. An idle timeout still counts from the last use that
 * was written, so a database that never takes the write ends the session at
 * the timeout instead of keeping it open.
 */
async function touchAccessToken(id: unknown, at: string): Promise<boolean> {
  try {
    await db.updateTable('oauth_access_tokens')
      .set({ updated_at: at })
      .where('id', '=', id as number)
      .execute()
    return true
  }
  catch (error) {
    log.warn(`[auth] Could not record the use of token#${String(id)}, which keeps its last recorded use: ${errorText(error)}`)
    return false
  }
}
import { createToken as createRawToken, DEFAULT_TOKENABLE_TYPE, deleteExpiredTokens, deleteRevokedTokens, getTokenOwnerCredentialState, isIssuedBeforePasswordChange, parseScopes } from './tokens'


const BEARER_COLUMNS = ['id', 'user_id', 'oauth_client_id', 'name', 'scopes', 'tokenable_type', 'tokenable_id', 'revoked', 'expires_at', 'created_at', 'updated_at'] as const

/** A bearer token's row, as every check of it reads it. */
interface BearerRow extends AccessTokenActivity {
  id: number
  user_id: unknown
  oauth_client_id: unknown
  name: unknown
  scopes: string | null
  tokenable_type: unknown
  tokenable_id: unknown
  revoked: unknown
  expires_at: unknown
}

/**
 * The row of a bearer token that may sign its user in, before its owner and
 * its age are looked at.
 *
 * Ordinary user authentication never accepts resource-bound OAuth delegation.
 * Protected resources must use authorizeOAuthDelegatedToken with their exact
 * audience, resource, workspace and scopes instead of promoting the bearer to
 * a browser session. Legacy user tokens still respect client revocation. That
 * was a second query on every authenticated request.
 */
async function readBearerRow(token: string): Promise<BearerRow | undefined> {
  const row = await db.primary.selectFrom('oauth_access_tokens')
    .leftJoin('oauth_clients', 'oauth_clients.id', '=', 'oauth_access_tokens.oauth_client_id')
    .where('oauth_access_tokens.token', '=', hashToken(token))
    .select([
      ...BEARER_COLUMNS.map(column => `oauth_access_tokens.${column} as ${column}`),
      'oauth_access_tokens.oauth_grant_id as oauth_grant_id',
      'oauth_clients.revoked as client_revoked',
    ] as never)
    .executeTakeFirst() as unknown as (BearerRow & { oauth_grant_id: unknown, client_revoked: unknown }) | undefined

  // This facade resolves User records. A polymorphic token's numeric owner
  // ID alone must never select an unrelated user from a different table.
  if (!row || row.tokenable_type !== DEFAULT_TOKENABLE_TYPE || row.revoked)
    return undefined

  if (row.oauth_grant_id != null || row.client_revoked)
    return undefined

  // An expired access credential can still own a live refresh grant.
  // Reject its use without deleting the row needed for the next exchange.
  if (row.expires_at != null && (parseSqlDateTime(row.expires_at) ?? new Date(0)) <= new Date())
    return undefined

  return row
}

/**
 * Record that a token was used, at most once a minute so busy API traffic does
 * not write on every request, and at least four times within the idle timeout
 * so that a token in use never looks idle. Returns the last use now stored.
 */
async function recordTokenUse(row: BearerRow): Promise<unknown> {
  const idle = idleTimeoutMs()
  const every = idle > 0 ? Math.min(60_000, Math.max(1_000, Math.floor(idle / 4))) : 60_000
  const last = parseSqlDateTime(row.updated_at ?? row.created_at)
  const now = new Date()
  if (last && now.getTime() - last.getTime() < every)
    return row.updated_at

  const at = formatDate(now)
  return await touchAccessToken(row.id, at) ? at : row.updated_at
}

export class Auth {
  // Per-request state lives on the request object via `authStateOrNull()`
  // (stacksjs/stacks#1860 A-2). The previous `private static` fields
  // (`authUser`, `currentToken`, `clientSecret`) were shared across
  // every concurrent request in the process — a cross-request leak
  // where one request's user could surface in another's `Auth.user()`
  // call if the second request raced the first's middleware.

  private static customGuards = new Map<string, AuthGuard<unknown, unknown, never> | AuthGuardFactory<unknown, unknown, never>>()
  private static resolvedGuards = new Map<string, AuthGuard<unknown, unknown, never>>()
  private static defaultGuardName: string | undefined

  private static isDefaultApiGuard(): boolean {
    return this.defaultGuard() === 'api'
  }

  /**
   * The user a sign-in by id, a remembered sign-in and the web guard's
   * provider resolve. A disabled account (stacksjs/stacks#3605) is no one to
   * sign in as, so it is not found; its state is read from the row, not off
   * the model.
   */
  private static async findUserById(userId: number): Promise<UserModel | null | undefined> {
    const definition: { table?: string, primaryKey?: string, traits?: { useSoftDeletes?: unknown } }
      = typeof User.getDefinition === 'function' ? User.getDefinition() : {}
    let query = db.primary.selectFrom(definition.table || 'users')
      .where(definition.primaryKey || 'id', '=', userId)
      .selectAll()
    if (definition.traits?.useSoftDeletes)
      query = query.whereNull('deleted_at')
    const row = await query.executeTakeFirst() as Record<string, unknown> | undefined
    if (!row || isDisabledAccount(row))
      return null

    return isInTransaction()
      ? hydrateRow(User, row) as UserModel
      : await User.make(row) as UserModel
  }

  private static createApiGuard(): AuthGuard<
    UserModel,
    { user: UserModel, token: AuthToken, refreshToken?: string, expiresIn?: number } | null,
    TokenCreateOptions
  > {
    return {
      name: 'api',
      check: () => this.apiCheck(),
      guest: async () => !(await this.apiCheck()),
      user: () => this.apiUser(),
      id: async () => (await this.apiUser())?.id,
      validate: (credentials: AuthCredentials) => this.apiValidate(credentials),
      attempt: (credentials: AuthCredentials) => this.apiAttempt(credentials),
      setUser: (user: UserModel | undefined) => this.apiSetUser(user),
      login: (credentials: AuthCredentials, options?: TokenCreateOptions) => this.apiLogin(credentials, options),
      loginUsingId: (id: number | string, options?: TokenCreateOptions) => this.apiLoginUsingId(Number(id), options),
      once: (credentials: AuthCredentials) => this.apiOnce(credentials),
      onceUsingId: (id: number | string) => this.apiOnceUsingId(id),
      logout: () => this.apiLogout(),
      viaRemember: () => this.apiViaRemember(),
    }
  }

  private static createWebGuard(): StatefulAuthGuard<UserModel> {
    return new StatefulAuthGuard<UserModel>('web', {
      provider: {
        retrieveById: async (id: number | string) => {
          const numericId = Number(id)
          if (!Number.isFinite(numericId))
            return null

          return (await this.findUserById(numericId)) ?? null
        },
        retrieveByCredentials: async (credentials: AuthCredentials) => {
          const username = config.auth.username || 'email'
          const rawEmail = credentials[username]
          if (!rawEmail)
            return null

          return (await findAuthUserByEmail(normalizeAuthEmail(rawEmail))) ?? null
        },
        validateCredentials: async (user: UserModel, credentials: AuthCredentials) => {
          const passwordField = config.auth.password || 'password'
          const authPass = credentials[passwordField] || ''
          const hashToVerify = (user as { password?: string })?.password || DUMMY_BCRYPT_HASH
          return await verifyHash(authPass, hashToVerify)
        },
        verifyCredentials: async (credentials: AuthCredentials) => {
          const verified = await this.verifyCredentials(credentials)
          if (!verified)
            return null

          schedulePasswordRehash(verified.user.id!, verified.plaintext, verified.hash)
          return verified.user
        },
      },
      ownerType: 'users',
      resolveRequestUser: async (req) => {
        const sessionId = req.cookie?.('session_id')
        if (!sessionId)
          return undefined

        return await sessionUser(sessionId)
      },
      // The API guard announces these where it issues and revokes its
      // credentials; this guard's sign-ins and sign-outs end here
      // (stacksjs/stacks#3608). `recordSignIn: false` is someone acting as
      // the user, as the debugbar's "Sign in as" is.
      onLogin: (user, options) => {
        if ((options as { recordSignIn?: boolean } | undefined)?.recordSignIn === false || user.id == null)
          return

        announceSecurityEvent('user:logged-in', { id: user.id, email: typeof user.email === 'string' ? user.email : '' })
      },
      onLogout: async (user) => {
        const sessionId = getCurrentRequest()?.cookie?.('session_id')
        if (sessionId)
          await sessionLogout(sessionId)
        if (user?.id != null)
          announceSecurityEvent('user:logged-out', { id: user.id })
      },
    })
  }

  // ============================================================================
  // INTERNAL HELPERS
  // ============================================================================

  /**
   * The access token for the current request, from the Authorization header
   * or, failing that, the auth cookie.
   *
   * The cookie fallback is what makes `user()`, `currentAccessToken()` and
   * `logout()` work for a server-rendered page. Those pages carry the same
   * personal access token in an httpOnly cookie precisely because a browser
   * following a redirect cannot set a header, so a header-only lookup reported
   * every one of them as signed out — `logout()` most damagingly, since it
   * found no token, revoked nothing, and still answered 200 (#2306).
   *
   * The header is still checked first, so nothing that works today changes.
   */
  private static getBearerToken(): string | null {
    return requestToken(request)
  }

  /**
   * Parse a token string into its components
   * Token format: {jwt}:{encryptedId} where encryptedId may contain colons
   */
  private static parseToken(token: string): { plainToken: string, encryptedId: string } | null {
    const firstColonIndex = token.indexOf(':')
    if (firstColonIndex === -1)
      return null

    const plainToken = token.substring(0, firstColonIndex)
    const encryptedId = token.substring(firstColonIndex + 1)

    if (!plainToken || !encryptedId)
      return null

    return { plainToken, encryptedId }
  }

  private static async getClientSecret(): Promise<string> {
    const state = authStateOrNull()
    if (state?.clientSecret)
      return state.clientSecret

    const client = await this.getPersonalAccessClient()
    if (state) state.clientSecret = client.secret
    return client.secret
  }

  /**
   * Encrypt the bearer token's embedded numeric DB id.
   *
   * Uses the framework-wide `config.app.key` as the passphrase rather
   * than the OAuth client's secret (the old behaviour). Two reasons:
   *
   *   1. Decouples token encryption from the secret, so the secret
   *      can be hashed at rest (stacksjs/stacks#1861 M-1).
   *   2. Removes the static `Auth.clientSecret` cache from the hot
   *      path of every token mint/verify.
   *
   * Tokens minted before the change decrypt via {@link decryptTokenId}'s
   * fallback path.
   */
  private static async encryptTokenId(id: string | number): Promise<string> {
    return await encrypt(String(id))
  }

  /**
   * Decrypt a bearer-token-embedded id with backward-compat for tokens
   * minted before the key swap. Returns the plaintext id string on
   * success or `null` on failure; never throws.
   */
  private static async decryptTokenId(encryptedId: string): Promise<string | null> {
    try {
      return await decrypt(encryptedId)
    }
    catch {
      // Backward-compat: tokens minted before stacksjs/stacks#1861 M-1
      // were encrypted with the OAuth client's plaintext secret as the
      // passphrase. Try that once so existing sessions survive the
      // upgrade. After every active session naturally rotates onto
      // the new key, this branch can be deleted.
      try {
        const clientSecret = await this.getClientSecret()
        return await decrypt(encryptedId, clientSecret)
      }
      catch {
        return null
      }
    }
  }

  private static async getPersonalAccessClient(): Promise<OAuthClientRow> {
    try {
      const client = await db.primary.selectFrom('oauth_clients')
        .where('personal_access_client', '=', true)
        .where('revoked', '=', false)
        .select(['id', 'secret'])
        .executeTakeFirst()

      if (!client)
        throw new HttpError(500, 'No personal access client found. Please run `./buddy auth:setup` first.')

      return client as unknown as OAuthClientRow
    }
    catch (error) {
      // Check if the error is due to missing table
      if (error instanceof Error && error.message.includes('does not exist'))
        throw new HttpError(500, 'OAuth tables not found. Please run `./buddy auth:setup` first.')

      throw error
    }
  }

  private static async verifiedClient(clientId: number, clientSecret: string): Promise<OAuthClientRow | null> {
    // Filter by `revoked = false` at the DB layer so a revoked client
    // can't validate even with a correct secret. The previous code
    // only checked secret equality, so `revokeClient()` flips
    // `oauth_clients.revoked = true` but `requestToken` continued to
    // mint tokens for the revoked client. See stacksjs/stacks#1860 H-4.
    const client = await db.primary.selectFrom('oauth_clients')
      .where('id', '=', clientId)
      .where('revoked', '=', false)
      .select(['id', 'secret'])
      .executeTakeFirst()

    // Always run a cost-12 bcrypt comparison on the missing-client branch so the
    // missing-client and wrong-secret branches spend comparable CPU (~250ms)
    // and cannot be used as a client-ID enumeration oracle. See #1861 L-2.
    const dummyClientHash = DUMMY_BCRYPT_HASH
    const provided = Buffer.from(clientSecret)

    if (!client?.secret) {
      await verifyHash(clientSecret.slice(0, 72), dummyClientHash).catch(() => false)
      return null
    }

    const stored = String(client.secret)

    // bcrypt hashes always start with `$2`. Rows inserted before
    // stacksjs/stacks#1861 M-1 hold the plaintext secret and don't
    // match that prefix; rows inserted after hold the bcrypt hash.
    // Reject >72-byte candidate secrets so bcrypt truncation cannot match
    // secrets with arbitrary trailing suffixes.
    if (stored.startsWith('$2')) {
      if (provided.length > 72) {
        await verifyHash(clientSecret.slice(0, 32), dummyClientHash).catch(() => false)
        return null
      }

      return await verifyHash(clientSecret, stored) ? client as unknown as OAuthClientRow : null
    }

    const storedBuf = Buffer.from(stored)

    if (storedBuf.length !== provided.length) {
      timingSafeEqual(storedBuf, storedBuf)
      return null
    }

    return timingSafeEqual(storedBuf, provided) ? client as unknown as OAuthClientRow : null
  }

  private static async getTokenFromId(tokenId: number): Promise<PersonalAccessToken | null> {
    const result = await db.primary.selectFrom('oauth_access_tokens')
      .where('id', '=', tokenId)
      .select(['id', 'user_id', 'oauth_client_id', 'name', 'scopes', 'revoked', 'expires_at', 'created_at', 'updated_at'])
      .executeTakeFirst()

    if (!result)
      return null

    return this.tokenFromRow(result as Record<string, unknown>)
  }

  private static tokenFromRow(token: Record<string, unknown>): PersonalAccessToken {
    return {
      id: token.id as number,
      userId: token.user_id as number,
      clientId: token.oauth_client_id as number,
      name: (token.name as string) || 'auth-token',
      scopes: parseScopes(token.scopes as string),
      abilities: parseScopes(token.scopes as string),
      expiresAt: token.expires_at == null ? null : tokenDate(token.expires_at),
      ...tokenTimestamps(token),
      revoked: !!token.revoked,
    }
  }

  // ============================================================================
  // AUTHENTICATION METHODS
  // ============================================================================

  /**
   * Attempt to authenticate with credentials
   * Similar to Laravel's Auth::attempt()
   */
  public static async attempt(credentials: AuthCredentials): Promise<boolean> {
    if (!this.isDefaultApiGuard()) {
      const guard = this.guard()
      if (typeof guard.attempt === 'function')
        return await guard.attempt(credentials)

      return Boolean(await guard.login(credentials))
    }

    return this.apiAttempt(credentials)
  }

  private static async apiAttempt(credentials: AuthCredentials): Promise<boolean> {
    const verified = await this.verifyCredentials(credentials)
    if (!verified) return false

    schedulePasswordRehash(verified.user.id!, verified.plaintext, verified.hash)
    const state = authStateOrNull()

    if (state) {
      state.authUser = verified.user
      state.viaRemember = false
      state.rotatedRememberCookie = undefined
    }

    return true
  }

  /** Return the exact user/password snapshot checked by bcrypt. */
  private static async verifyCredentials(credentials: AuthCredentials): Promise<VerifiedCredentials | null> {
    const username = config.auth.username || 'email'
    const password = config.auth.password || 'password'

    const rawEmail = credentials[username]

    // Validate email first to avoid unnecessary work and prevent timing leaks
    if (!rawEmail)
      return null

    const email = normalizeAuthEmail(rawEmail)

    // Per-email lockout enforcement. Without this check the framework
    // recorded failed attempts but never actually refused new ones, so
    // an attacker who'd burned through MAX_ATTEMPTS could keep trying.
    // The per-IP throttle middleware on /api/auth/login is the first
    // line; this is the second (in case the attacker rotates IPs but
    // keeps targeting one inbox).
    const isRateLimited = await RateLimiter.isRateLimited(email)

    // The row says whether the account is disabled; the model is built from it.
    const row = await findAuthUserRowByEmail(email)
    const user = row ? hydrateRow(User, row) as UserModel : undefined
    const authPass = credentials[password] || ''

    // Always run hash verification to prevent timing-based user enumeration
    // AND to close the lockout-timing oracle (stacksjs/stacks#1860 H-9):
    // the previous early-return on rate-limit skipped the hash entirely,
    // so an attacker could distinguish "locked out" (fast response) from
    // "wrong password" (slow bcrypt) and confirm which accounts they'd
    // already triggered the lockout on. Running the hash unconditionally
    // makes both paths spend the same CPU.
    const hashToVerify = user?.password || DUMMY_BCRYPT_HASH
    const hashCheck = await verifyHash(authPass, hashToVerify)

    // If the account is currently locked out, refuse — AFTER the dummy
    // hash above so the response timing matches the wrong-password branch.
    // Every refusal is a security event (stacksjs/stacks#3608), whichever
    // guard asked: the web guard checks credentials through here too.
    //
    // Asked again after the hash: guesses sent together all pass the first
    // check, and each has to count against the limit before it is answered.
    const matches = hashCheck && user !== undefined
    const locked = isRateLimited || (matches ? await RateLimiter.isRateLimited(email) : !await RateLimiter.recordFailedAttempt(email))

    if (locked) {
      announceSecurityEvent('user:login-failed', { id: user?.id ?? null, email, reason: 'locked' })
      return null
    }

    if (hashCheck && user) {
      // The right password for a disabled account (stacksjs/stacks#3605) is
      // refused like a wrong one, after the same work, and recorded as what
      // it is. Nobody guessed, so it neither counts toward a lockout nor
      // clears one.
      if (isDisabledAccount(row)) {
        announceSecurityEvent('user:login-failed', { id: user.id ?? null, email, reason: 'disabled' })
        return null
      }

      await RateLimiter.resetAttempts(email)
      return { user, plaintext: authPass, hash: hashToVerify }
    }

    announceSecurityEvent('user:login-failed', { id: user?.id ?? null, email, reason: 'invalid-credentials' })
    return null
  }

  /**
   * Validate credentials without logging in
   * Similar to Laravel's Auth::validate()
   */
  public static async validate(credentials: AuthCredentials): Promise<boolean> {
    if (!this.isDefaultApiGuard())
      return this.guard().validate(credentials)

    return this.apiValidate(credentials)
  }

  private static async apiValidate(credentials: AuthCredentials): Promise<boolean> {
    const verified = await this.verifyCredentials(credentials)
    return verified !== null
  }

  /**
   * Verify a password and issue a credential or challenge while its owner is
   * locked on primary. The callback runs in the database transaction and must
   * keep non-database side effects outside it. Returns null for invalid or
   * concurrently changed credentials; storage failures propagate.
   */
  public static async withVerifiedCredentials<T>(credentials: AuthCredentials, issue: (user: UserModel) => Promise<T>): Promise<T | null> {
    const verified = await this.verifyCredentials(credentials)
    if (!verified) return null
    const result = await withVerifiedPassword(verified.user.id!, verified.hash, () => issue(verified.user))
    if (result !== null)
      schedulePasswordRehash(verified.user.id!, verified.plaintext, verified.hash)
    return result
  }

  /**
   * Login and return user with token
   * Similar to Laravel's Auth::login() + token creation
   *
   * Returns both an access token and a paired refresh token (unless the
   * caller opts out via `options.withRefreshToken: false`). The access
   * token has the standard short-lived expiry; the refresh token is
   * single-use and rotates on every `/auth/refresh` exchange.
   */
  public static async login(credentials: AuthCredentials, options?: TokenCreateOptions): Promise<
    { user: UserModel, token: AuthToken, refreshToken?: string, expiresIn?: number } | null
  > {
    if (!this.isDefaultApiGuard()) {
      return await this.guard().login(credentials, options) as {
        user: UserModel
        token: AuthToken
        refreshToken?: string
        expiresIn?: number
      } | null
    }
    return this.apiLogin(credentials, options)
  }

  private static async apiLogin(credentials: AuthCredentials, options?: TokenCreateOptions): Promise<
    { user: UserModel, token: AuthToken, refreshToken?: string, expiresIn?: number } | null
  > {
    const result = await this.withVerifiedCredentials(credentials, async (user) => {
      const { plainTextToken, refreshToken, expiresIn } = await this.createTokenForUser(user, signInTokenOptions(options))
      await signedIn({ id: user.id as number, email: user.email })
      return { user, token: plainTextToken, refreshToken, expiresIn }
    })
    if (!result) return null
    const state = authStateOrNull()
    if (state) {
      state.authUser = result.user
      state.viaRemember = false
      state.rotatedRememberCookie = undefined
    }
    return result
  }

  /**
   * Login a user directly without credentials
   * Similar to Laravel's Auth::loginUsingId()
   *
   * Every shipped sign-in action ends here once the user has proved who they
   * are, so this stamps `users.last_login_at`. Pass `recordSignIn: false` when
   * the person signing in is not the user, as the debugbar's "Sign in as" is.
   */
  public static async loginUsingId(userId: number, options?: TokenCreateOptions & { recordSignIn?: boolean }): Promise<
    { user: UserModel, token: AuthToken, refreshToken?: string, expiresIn?: number } | null
  > {
    const result = !this.isDefaultApiGuard()
      ? await this.guard().loginUsingId(userId, options) as {
        user: UserModel
        token: AuthToken
        refreshToken?: string
        expiresIn?: number
      } | null
      : await this.apiLoginUsingId(userId, options)
    // A magic link, a passkey, a second factor and social sign-in all end
    // here, so this is where a disabled account (stacksjs/stacks#3605) is
    // refused for them: recorded, unless someone else is acting as the user.
    if (!result && options?.recordSignIn !== false && await isUserDisabled(userId))
      announceSecurityEvent('user:login-failed', { id: userId, email: null, reason: 'disabled' })
    return result
  }

  private static async apiLoginUsingId(userId: number, options?: TokenCreateOptions & { recordSignIn?: boolean }): Promise<
    { user: UserModel, token: AuthToken, refreshToken?: string, expiresIn?: number } | null
  > {
    const user = await this.findUserById(userId)
    if (!user)
      return null

    const state = authStateOrNull()
    const { recordSignIn: record = true, ...tokenOptions } = options ?? {}
    const { plainTextToken, refreshToken, expiresIn } = await this.createTokenForUser(user, signInTokenOptions(tokenOptions))
    if (record) await signedIn({ id: user.id as number, email: user.email })
    // A failed mint must not authenticate a guest or replace the request's
    // previous principal. Publish the new user only after issuance succeeds.
    if (state) {
      state.authUser = user
      state.viaRemember = false
      state.rotatedRememberCookie = undefined
    }
    return { user, token: plainTextToken, refreshToken, expiresIn }
  }

  /**
   * Logout the current user
   * Similar to Laravel's Auth::logout()
   *
   * Revokes the current access token AND its paired refresh token so a
   * leaked-but-not-yet-rotated refresh can't be used to mint a new
   * access token after the user has signed out. The cascade now lives in
   * `revokeToken`, so every revoke path gets it rather than only this one.
   *
   * The user being signed out is resolved by the auth middleware's credential
   * precedence: bearer token, auth cookie, then database session. Every
   * credential the request presented is revoked, not only the one that won:
   * a database session sent beside a token would otherwise sign the browser
   * back in on its next request. Sessions and remember-me tokens the request
   * did not carry are left alone: those are other devices, which
   * `logoutOtherDevices` signs out.
   */
  public static async logout(): Promise<void> {
    if (!this.isDefaultApiGuard())
      return this.guard().logout()

    return this.apiLogout()
  }

  private static async apiLogout(): Promise<void> {
    const state = authStateOrNull()
    const currentRequest = getCurrentRequest()
    const bearerToken = this.getBearerToken()
    const sessionId = currentRequest?.cookie?.('session_id')

    let userId: number | string | undefined = state?.authUser?.id
      ?? state?.currentToken?.userId
      ?? (currentRequest?._authenticatedUser as { id?: number | string } | undefined)?.id

    if (userId === undefined) {
      if (bearerToken) {
        userId = (await this.getUserFromToken(bearerToken))?.id
      }
      else if (sessionId) {
        userId = (await sessionUser(sessionId))?.id
      }
      else if (currentRequest) {
        const rememberCookie = extractRememberCookie(currentRequest)

        if (rememberCookie) {
          const verified = await verifyRememberCookie(rememberCookie, this.getRememberTokenStore(), { rotate: false, ownerType: 'users' })
          if (verified.valid && verified.userId !== undefined)
            userId = verified.userId
        }
      }
    }

    if (bearerToken)
      await this.revokeToken(bearerToken)
    if (sessionId)
      await sessionLogout(sessionId)

    if (currentRequest) {
      await revokePresentedRememberToken(currentRequest, this.getRememberTokenStore(), {
        // The auth middleware keeps the cookie it exchanged on the request.
        rotated: [state?.rotatedRememberCookie, (currentRequest as { _rotatedRememberCookie?: string })._rotatedRememberCookie],
      })
    }

    if (userId !== undefined) {
      // Before the request forgets who it was: support staff signing out of
      // an account they were acting in are the actor, not the account.
      announceSecurityEvent('user:logged-out', { id: userId })
    }

    if (state) {
      state.authUser = undefined
      state.currentToken = undefined
      state.resolvedToken = undefined
      state.viaRemember = false
      state.rotatedRememberCookie = undefined
    }

    // Middleware and request macros keep their own cached user/token markers.
    // Clear them only after revocation succeeds, just like the Auth state.
    if (currentRequest) {
      currentRequest._authenticatedUser = undefined
      currentRequest._currentAccessToken = undefined
    }
  }

  /**
   * Invalidate and log out all other sessions and tokens for the currently
   * authenticated user after re-verifying their current password.
   *
   * Mirrors Laravel's `Auth::logoutOtherDevices($currentPassword)`.
   * Throws `HttpError(401)` if unauthenticated and `HttpError(422)` if the
   * provided password does not match the user's stored password hash.
   */
  public static async logoutOtherDevices(
    currentPassword: string,
    options: {
      user?: UserModel
      exceptTokenId?: number
      exceptSessionId?: string
    } = {},
  ): Promise<{ keptTokenId: number | null, keptSessionId: string | null }> {
    const user = options.user ?? (await this.user())
    if (!user || !user.id)
      throw new HttpError(401, 'Unauthenticated.')

    let storedHash: string | undefined = typeof (user as { password?: unknown }).password === 'string'
      ? (user as { password?: string }).password
      : undefined

    if (!storedHash) {
      const row = await db.primary.selectFrom('users')
        .where('id', '=', user.id)
        .select('password')
        .executeTakeFirst()

      if (row && typeof (row as { password?: unknown }).password === 'string') {
        storedHash = (row as { password: string }).password
      }
    }

    const hashToVerify = storedHash || DUMMY_BCRYPT_HASH
    const passwordMatches = await verifyHash(currentPassword || '', hashToVerify)
    if (!storedHash || !passwordMatches)
      throw new HttpError(422, 'The provided password does not match your current password.')

    const keepTokenId = options.exceptTokenId ?? (await this.currentAccessToken())?.id
    const keepSessionId = options.exceptSessionId ?? getCurrentRequest()?.cookie?.('session_id') ?? undefined

    await revokeTokenPairs(Number(user.id), DEFAULT_TOKENABLE_TYPE, keepTokenId)
    await sessionDestroyAll(Number(user.id), keepSessionId ? { exceptId: keepSessionId } : {})
    await revokeRememberTokens(Number(user.id), this.getRememberTokenStore())

    return {
      keptTokenId: keepTokenId ?? null,
      keptSessionId: keepSessionId ?? null,
    }
  }

  // ============================================================================
  // USER & AUTH STATE METHODS
  // ============================================================================

  /**
   * Get the currently authenticated user
   * Similar to Laravel's Auth::user()
   */
  public static async user(): Promise<UserModel | undefined> {
    if (!this.isDefaultApiGuard())
      return this.guard().user()

    return this.apiUser()
  }

  private static async apiUser(): Promise<UserModel | undefined> {
    const state = authStateOrNull()
    const currentRequest = getCurrentRequest()
    const impersonating = currentRequest?.headers.has(IMPERSONATION_HEADER) ?? false
    if (state?.authUser && !impersonating)
      return state.authUser

    if (impersonating) {
      if (state) {
        state.authUser = undefined
        state.viaRemember = false
        state.rotatedRememberCookie = undefined
      }

      clearRequestImpersonation()
    }

    const bearerToken = this.getBearerToken()
    if (impersonating && !bearerToken) return undefined

    // Public pages have no middleware to prime this state. Resolve the same
    // credentials as guarded pages, without falling back from an invalid
    // explicit token to a different user's session.
    const sessionId = !bearerToken ? currentRequest?.cookie?.('session_id') : undefined
    let user = bearerToken
      ? await this.getUserFromToken(bearerToken)
      : sessionId ? await sessionUser(sessionId) : undefined

    if (user) {
      if (state && !impersonating) {
        state.authUser = user
        state.viaRemember = false
      }

      return user
    }

    // Fallback to remember-me cookie when no explicit bearer token or session matched.
    if (!bearerToken && !impersonating && currentRequest) {
      const rememberCookie = extractRememberCookie(currentRequest)

      if (rememberCookie) {
        const verified = await verifyRememberCookie(rememberCookie, this.getRememberTokenStore(), { graceSeconds: REMEMBER_ROTATION_GRACE_SECONDS, ownerType: 'users' })

        if (verified.valid && verified.userId !== undefined) {
          const numericId = Number(verified.userId)
          user = Number.isFinite(numericId) ? (await this.findUserById(numericId)) ?? undefined : undefined

          if (user && state) {
            state.authUser = user
            state.viaRemember = true
            state.rotatedRememberCookie = verified.rotated?.setCookie
          }
        }
      }
    }

    return user
  }

  /**
   * Check if a user is authenticated
   * Similar to Laravel's Auth::check()
   */
  public static async check(): Promise<boolean> {
    if (!this.isDefaultApiGuard())
      return this.guard().check()

    return this.apiCheck()
  }

  private static async apiCheck(): Promise<boolean> {
    const user = await this.apiUser()
    return user !== undefined
  }

  /**
   * Check if the current user is a guest (not authenticated)
   * Similar to Laravel's Auth::guest()
   */
  public static async guest(): Promise<boolean> {
    return !(await this.check())
  }

  /**
   * Get the authenticated user's ID
   * Similar to Laravel's Auth::id()
   */
  public static async id(): Promise<number | undefined> {
    if (!this.isDefaultApiGuard()) {
      const uid = await this.guard().id()
      return uid !== undefined ? Number(uid) : undefined
    }

    const user = await this.apiUser()
    return user?.id
  }

  /**
   * Set the authenticated user (useful for testing)
   * Similar to Laravel's Auth::setUser()
   */
  public static setUser(user: UserModel | undefined): void {
    if (!this.isDefaultApiGuard()) {
      this.guard().setUser(user)
      return
    }

    this.apiSetUser(user)
  }

  private static apiSetUser(user: UserModel | undefined): void {
    const state = authStateOrNull()

    if (state) {
      state.authUser = user
      state.viaRemember = false
      state.rotatedRememberCookie = undefined
    }
  }

  // ============================================================================
  // TOKEN CREATION METHODS
  // ============================================================================

  /**
   * Create a new personal access token for a user
   * Similar to Laravel Passport's $user->createToken()
   *
   * Default behaviour issues both an access token (1h) and a paired
   * refresh token (30d). Pass `options.withRefreshToken: false` to opt
   * out — useful for one-shot machine tokens that should never be
   * refreshed. Expiry windows come from `config.auth.tokenExpiry` and
   * `config.auth.refreshTokenExpiry` unless overridden via
   * `options.expiresInMinutes` / `options.refreshExpiresInDays` /
   * `options.expiresAt`.
   */
  public static async createTokenForUser(
    user: UserModel,
    options?: TokenCreateOptions,
  ): Promise<NewAccessToken> {
    const name = options?.name ?? config.auth.defaultTokenName ?? 'auth-token'
    const abilities = options?.abilities ?? options?.scopes ?? config.auth.defaultAbilities ?? ['*']

    // Resolve access-token TTL. Precedence: explicit options.expiresAt
    // → options.expiresInMinutes → config default (1h).
    const accessTtlMs = options?.expiresInMinutes !== undefined
      ? options.expiresInMinutes * 60 * 1000
      : (config.auth.tokenExpiry ?? 60 * 60 * 1000)
    const expiresAt = new Date(options?.expiresAt?.getTime() ?? Date.now() + accessTtlMs)
    const refreshExpiresInDays = options?.refreshExpiresInDays
      ?? (config.auth.refreshTokenExpiry ?? 30 * 24 * 60 * 60 * 1000) / (24 * 60 * 60 * 1000)

    log.debug(`[auth] Creating token for user#${user.id}: ${name}`)

    // Delegate to the canonical `tokens.ts:createToken` so the bearer
    // shape is the raw 40-byte hex used throughout the framework
    // (`tokens.ts:findToken`, `revokeToken`, `currentAccessToken`,
    // `tokenCan`, …). Previously this method emitted a separate
    // `${jwt}:${encryptedId}` shape that the `tokens.ts` helpers
    // couldn't resolve — `revokeOtherTokens` then degraded into
    // `revokeAllTokens` for any Auth-minted session. See
    // stacksjs/stacks#1867.
    const result = await createRawToken(
      user.id as number,
      name,
      abilities,
      {
        expiresAt,
        clientId: options?.clientId,
        withRefreshToken: options?.withRefreshToken !== false,
        refreshExpiresInDays,
        // Passed straight through. A sign-in supplies its request's
        // (`signInTokenOptions`); a script minting a token has neither, and
        // inventing one would make a session list less trustworthy.
        userAgent: options?.userAgent ?? null,
        ipAddress: options?.ipAddress ?? null,
      },
    )

    const plainTextToken = result.plainTextToken as AuthToken
    const accessToken: PersonalAccessToken = {
      id: result.accessToken.id,
      userId: result.accessToken.userId,
      clientId: result.accessToken.clientId,
      name: result.accessToken.name,
      scopes: result.accessToken.scopes,
      abilities,
      expiresAt: result.accessToken.expiresAt ?? expiresAt,
      createdAt: result.accessToken.createdAt,
      updatedAt: result.accessToken.updatedAt,
      revoked: result.accessToken.revoked,
      plainTextToken,
    }

    return {
      accessToken,
      plainTextToken,
      refreshToken: result.refreshToken,
      expiresIn: result.expiresIn,
    }
  }

  /**
   * Create a token (legacy method for backwards compatibility)
   */
  public static async createToken(
    user: UserModel,
    name: string = config.auth.defaultTokenName || 'auth-token',
    abilities: string[] = config.auth.defaultAbilities || ['*'],
  ): Promise<AuthToken> {
    const { plainTextToken } = await this.createTokenForUser(user, { name, abilities })
    return plainTextToken
  }

  /**
   * Authenticate an end user and an OAuth client, then issue a user token.
   *
   * This legacy password exchange is not the OAuth client credentials grant:
   * it requires user credentials and the resulting token belongs to that user.
   * New delegated integrations should use the authorization-code provider.
   */
  public static async requestUserTokenWithClient(credentials: AuthCredentials, clientId: number, clientSecret: string): Promise<{ token: AuthToken } | null> {
    const client = await this.verifiedClient(clientId, clientSecret)
    if (!client)
      throw new HttpError(401, 'Invalid client credentials')

    const result = await this.withVerifiedCredentials(credentials, async (user) => {
      // Both hashes were verified before this short issuance transaction.
      // A shared client lock allows different users to sign in concurrently,
      // but orders issuance against client revocation/deletion/secret rotation.
      let currentQuery = db.primary.selectFrom('oauth_clients').where('id', '=', client.id).select(['secret', 'revoked'])
      if (getDatabaseDialect() !== 'sqlite') currentQuery = currentQuery.sharedLock()
      const current = await currentQuery.executeTakeFirst()
      if (!current || current.revoked || current.secret !== client.secret)
        throw new HttpError(401, 'Invalid client credentials')

      const issued = await this.createTokenForUser(user, signInTokenOptions({ name: 'user-auth-token', clientId: client.id }))
      await signedIn({ id: user.id as number, email: user.email })
      return { user, token: issued.plainTextToken }
    })
    const state = authStateOrNull()
    if (result && state) state.authUser = result.user
    return result ? { token: result.token } : null
  }

  /**
   * @deprecated This is not an OAuth client credentials grant. Use
   * {@link requestUserTokenWithClient} for the legacy password exchange, or the
   * authorization-code provider for delegated access.
   */
  public static async requestToken(credentials: AuthCredentials, clientId: number, clientSecret: string): Promise<{ token: AuthToken } | null> {
    return this.requestUserTokenWithClient(credentials, clientId, clientSecret)
  }

  // ============================================================================
  // TOKEN VALIDATION & RETRIEVAL
  // ============================================================================

  /**
   * Validate a token.
   *
   * Looks up the access-token row by the hashed plaintext bearer. The
   * `createTokenForUser` path (and `tokens.ts:createToken` it delegates
   * to) emits raw 40-byte hex bearers — no `${jwt}:${encryptedId}`
   * envelope. The previous parseToken + decryptTokenId chain was left
   * behind here after `createTokenForUser` switched
   * (see stacksjs/stacks#1867), so every issued bearer was unparseable
   * on the read side and validation always returned false. Going
   * straight to a hashed-token lookup mirrors `tokens.ts:findToken`.
   */
  public static async validateToken(token: string): Promise<boolean> {
    const accessToken = await readBearerRow(token)
    if (!accessToken)
      return false

    // Resolve the owner only after the credential's own cheap rejection
    // checks. Revoked and expired rows are already unusable and must not add an
    // avoidable users-table query to a common denial path.
    const owner = await getTokenOwnerCredentialState(accessToken.tokenable_id)
    if (!owner.exists)
      return false

    // Reject tokens issued before the user last changed their password
    // (stacksjs/stacks#1957). Binds validity to the durable users row,
    // so a stolen token survives neither a reset nor the sweep gap. A
    // disabled account's tokens are refused the same way (stacksjs/stacks#3605).
    if (owner.disabled || isIssuedBeforePasswordChange(accessToken.created_at, owner.passwordChangedAt))
      return false

    // An idle credential is already invalid. Revoke only the activity version
    // this request observed, so a concurrent successful validation cannot be
    // overwritten by this stale reader.
    if (accessTokenExceededIdleTimeout(accessToken)) {
      await revokeObservedIdleAccessToken(accessToken)
      return false
    }

    // Mark the token as freshly-used. Used to be a rotation path here
    // (`if (hoursSinceLastUse >= 24h) await this.rotateToken(token)`)
    // but the rotated bearer was **discarded** by the caller —
    // `validateToken` only returns a boolean — so the DB hash got
    // replaced with the new token's hash while the user's bearer was
    // still the old one. Every subsequent request then failed auth.
    // Rotation is now an explicit `Auth.rotateToken(oldToken)` call
    // available to userland: callers (e.g., an `/auth/refresh`
    // endpoint) take the new bearer and return it to the client in
    // the response. See stacksjs/stacks#1860 A-3.
    await recordTokenUse(accessToken)

    log.debug(`[auth] Token validated for token#${accessToken.id}`)
    return true
  }

  /**
   * Get user from a token. Uses the same raw-hex hashed lookup as
   * `validateToken` — see its doc for context on why parseToken +
   * decryptTokenId was removed (stacksjs/stacks#1867 follow-up).
   */
  public static async getUserFromToken(token: string): Promise<UserModel | undefined> {
    const impersonating = getCurrentRequest()?.headers.has(IMPERSONATION_HEADER) ?? false
    // A viewed subject is not the bearer's owner. Its independently revocable
    // authority must be rechecked, and a denial must not retain trusted context.
    clearRequestImpersonation()
    // One request, one lookup per bearer. A request-local answer must not
    // outlive the credential's own expiry, the same rule `currentAccessToken`
    // applies to its cached row.
    const state = authStateOrNull()

    if (state && impersonating) {
      state.authUser = undefined
      state.currentToken = undefined
      state.resolvedToken = undefined
    }

    const resolved = state?.resolvedToken

    if (!impersonating && resolved && resolved.token === token && !resolved.accessToken.revoked
      && (resolved.accessToken.expiresAt == null || resolved.accessToken.expiresAt.getTime() > Date.now()))
      return resolved.user

    const user = await this.resolveUserFromToken(token)

    if (state) {
      state.resolvedToken = !impersonating && user && state.currentToken
        ? { token, user, accessToken: state.currentToken }
        : undefined
    }

    return user
  }

  private static async resolveUserFromToken(token: string): Promise<UserModel | undefined> {
    const accessToken = await readBearerRow(token)
    if (!accessToken)
      return undefined

    /*
     * Idle expiry, on top of the absolute one above.
     *
     * `expires_at` bounds how long a session can live; this bounds how long it
     * can live *unused*, which is the one that matters for a browser left open
     * on a machine somebody walked away from. `updated_at` is touched on every
     * validation just below, so it is genuinely last-seen.
     *
     * Off unless config/auth.ts or the compliance profile sets it, and that is
     * the honest default: an idle timeout is a policy about a deployment's
     * physical security, not a property of the framework, and one imposed by
     * surprise reads as being logged out at random. An app that declares a
     * compliance profile has asked for it: 15 minutes (stacksjs/stacks#3602).
     */
    if (accessTokenExceededIdleTimeout(accessToken)) {
      // Revoked rather than deleted, unlike the absolute-expiry branch above.
      // A row that went idle is one somebody may ask about - "when did that
      // session stop?" - and the answer costs one boolean. Compare against the
      // observed activity version so this stale reader cannot revoke a session
      // another request renewed while this one was waiting.
      await revokeObservedIdleAccessToken(accessToken)
      return undefined
    }

    if (!accessToken.tokenable_id)
      return undefined

    // Read the durable users row once on the primary so undeclared security
    // columns (`disabled_at`, `password_changed_at`, stacksjs/stacks#1957 &
    // #3605) are enforced without issuing a second `users` query for `User.find`.
    const definition: { table?: string, primaryKey?: string, traits?: { useSoftDeletes?: unknown } }
      = typeof User.getDefinition === 'function' ? User.getDefinition() : {}
    let userQuery = db.primary.selectFrom(definition.table || 'users')
      .where(definition.primaryKey || 'id', '=', accessToken.tokenable_id as number)
      .selectAll()
    if (definition.traits?.useSoftDeletes)
      userQuery = userQuery.whereNull('deleted_at')
    const userRow = await userQuery.executeTakeFirst() as Record<string, unknown> | undefined
    if (!userRow || isDisabledAccount(userRow))
      return undefined

    const passwordChangedAt = userRow.password_changed_at === null || userRow.password_changed_at === undefined
      ? null
      : parseSqlDateTime(userRow.password_changed_at)
    if (isIssuedBeforePasswordChange(accessToken.created_at, passwordChangedAt))
      return undefined

    const user = await User.make(userRow) as UserModel
    if (!user)
      return undefined

    const updatedAt = await recordTokenUse(accessToken)

    const currentRequest = getCurrentRequest()
    const stateForToken = authStateOrNull()

    if (currentRequest?.headers.has(IMPERSONATION_HEADER)) {
      // Never populate or retain the actor's wildcard `['*']` token on an
      // impersonation request — neither when rejected nor while viewing a subject.
      if (stateForToken)
        stateForToken.currentToken = undefined
      if (!parseScopes(accessToken.scopes).includes('*')) return undefined
      // Bind the support context to the same credential the request actually
      // supplied. An arbitrary token passed by application code cannot switch it.
      if (requestToken(currentRequest) !== token) return undefined

      const session = await resolveRequestImpersonation(Number(user.id), String(accessToken.id))
      if (!session) return undefined

      return await User.find(session.subjectId) ?? undefined
    }

    // Only an accepted non-impersonated credential may populate the request's ability cache.
    if (stateForToken)
      stateForToken.currentToken = this.tokenFromRow({ ...accessToken, updated_at: updatedAt })
    return user
  }

  /** Start support viewing using the real current session, never a supplied actor id. */
  public static async startImpersonation(subjectId: number, reason: string): Promise<ImpersonationGrant> {
    const currentRequest = getCurrentRequest()
    if (!currentRequest || currentRequest.headers.has(IMPERSONATION_HEADER))
      throw new HttpError(403, 'Impersonation is not authorized.')

    const bearer = requestToken(currentRequest)
    const actor = bearer ? await this.getUserFromToken(bearer) : undefined
    const token = await this.currentAccessToken()
    if (!actor || !token) throw new HttpError(401, 'Unauthenticated.')
    if (!token.abilities.includes('*')) throw new HttpError(403, 'A full administrator session is required.')

    return authenticatedImpersonationService(Number(actor.id), String(token.id)).start(subjectId, reason)
  }

  public static async endImpersonation(credential: string): Promise<void> {
    const currentRequest = getCurrentRequest()
    if (!currentRequest || currentRequest.headers.has(IMPERSONATION_HEADER))
      throw new HttpError(403, 'Use the original administrator session to exit support viewing.')

    const bearer = requestToken(currentRequest)
    const actor = bearer ? await this.getUserFromToken(bearer) : undefined
    const token = await this.currentAccessToken()
    if (!actor || !token) throw new HttpError(401, 'Unauthenticated.')

    await authenticatedImpersonationService(Number(actor.id), String(token.id)).end(credential)
  }

  /**
   * Get the current access token instance
   * Similar to Laravel's $request->user()->currentAccessToken()
   */
  public static async currentAccessToken(): Promise<PersonalAccessToken | undefined> {
    // Do not expose the actor's wildcard bearer token during impersonation requests.
    if (getCurrentRequest()?.headers.has(IMPERSONATION_HEADER))
      return undefined

    const state = authStateOrNull()

    if (state?.currentToken) {
      // Request-local caching must not extend a credential's lifetime.
      const cached = state.currentToken
      if (cached.revoked || (cached.expiresAt != null && !(cached.expiresAt.getTime() > Date.now())))
        return undefined

      return cached
    }

    const bearerToken = this.getBearerToken()
    if (!bearerToken)
      return undefined

    const accessToken = await readBearerRow(bearerToken)
    if (!accessToken || accessTokenExceededIdleTimeout(accessToken))
      return undefined

    const owner = await getTokenOwnerCredentialState(accessToken.tokenable_id)
    if (!owner.exists || owner.disabled || isIssuedBeforePasswordChange(accessToken.created_at, owner.passwordChangedAt))
      return undefined

    const token = this.tokenFromRow({ ...accessToken })
    if (state)
      state.currentToken = token

    return token
  }

  // ============================================================================
  // TOKEN ABILITIES / SCOPES
  // ============================================================================

  /**
   * Check if current token has an ability
   * Similar to Laravel's $request->user()->tokenCan()
   */
  public static async tokenCan(ability: string): Promise<boolean> {
    const token = await this.currentAccessToken()
    if (!token)
      return false

    // Wildcard ability grants all permissions
    if (token.abilities.includes('*'))
      return true

    return token.abilities.includes(ability)
  }

  /**
   * Check if current token does NOT have an ability
   * Similar to Laravel's $request->user()->tokenCant()
   */
  public static async tokenCant(ability: string): Promise<boolean> {
    return !(await this.tokenCan(ability))
  }

  /**
   * Get all abilities for the current token
   */
  public static async tokenAbilities(): Promise<string[]> {
    const token = await this.currentAccessToken()
    return token?.abilities ?? []
  }

  /**
   * Check if current token has ALL specified abilities.
   *
   * Fetches the token once and checks abilities locally. The previous
   * implementation re-called `tokenCan(ability)` per iteration, which
   * re-fetched the token from the DB on every cache miss
   * (stacksjs/stacks#1860 M-4).
   */
  public static async tokenCanAll(abilities: string[]): Promise<boolean> {
    const token = await this.currentAccessToken()
    if (!token) return false
    if (token.abilities.includes('*')) return true

    return abilities.every(a => token.abilities.includes(a))
  }

  /**
   * Check if current token has ANY of the specified abilities. Same
   * single-fetch optimization as `tokenCanAll` (stacksjs/stacks#1860 M-4).
   */
  public static async tokenCanAny(abilities: string[]): Promise<boolean> {
    const token = await this.currentAccessToken()
    if (!token) return false
    if (token.abilities.includes('*')) return true

    return abilities.some(a => token.abilities.includes(a))
  }

  // ============================================================================
  // TOKEN MANAGEMENT
  // ============================================================================

  /**
   * Get all tokens for a user
   * Similar to Laravel's $user->tokens()
   */
  public static async tokens(userId?: number): Promise<PersonalAccessToken[]> {
    const uid = userId ?? (await this.id())
    if (!uid)
      return []

    const tokens = await db.primary.selectFrom('oauth_access_tokens')
      .where('tokenable_id', '=', uid)
      .where('tokenable_type', '=', DEFAULT_TOKENABLE_TYPE)
      .where('revoked', '=', false)
      .select(['id', 'user_id', 'oauth_client_id', 'name', 'scopes', 'revoked', 'expires_at', 'created_at', 'updated_at'])
      .execute()

    return tokens.map((token: Record<string, unknown>) => ({
      id: Number(token.id),
      userId: Number(token.user_id),
      clientId: Number(token.oauth_client_id),
      name: String(token.name || 'auth-token'),
      scopes: parseScopes(String(token.scopes ?? '')),
      abilities: parseScopes(String(token.scopes ?? '')),
      expiresAt: token.expires_at == null ? null : tokenDate(token.expires_at),
      ...tokenTimestamps(token),
      revoked: !!token.revoked,
    }))
  }

  /**
   * Revoke a specific token, and any refresh token paired with it. Raw-hex
   * hashed lookup matches the bearer shape `createTokenForUser` actually
   * emits — see `validateToken` for context on why parseToken /
   * decryptTokenId aren't used here anymore (stacksjs/stacks#1867 follow-up).
   *
   * The cascade used to live inline in `logout()`, which meant it only ran for
   * a request carrying an Authorization header. Every other revoke path —
   * `logoutCookie()` above all — left a live refresh token behind, so a
   * leaked-but-not-yet-rotated refresh could mint a new access token after the
   * user had signed out. That is the hole `logout()` was written to close, so
   * it belongs here where all callers get it (#2306).
   */
  public static async revokeToken(token: string): Promise<void> {
    await revokeTokenPair({ hash: hashToken(token) })
  }

  /**
   * Revoke a token by its ID, and any refresh token paired with it.
   */
  public static async revokeTokenById(tokenId: number): Promise<void> {
    await revokeTokenPair({ id: tokenId })
  }

  /**
   * Revoke all tokens for a user
   * Similar to deleting all tokens via $user->tokens()->delete()
   */
  public static async revokeAllTokens(userId?: number): Promise<void> {
    const uid = userId ?? (await this.id())
    if (!uid)
      return

    await revokeTokenPairs(uid, DEFAULT_TOKENABLE_TYPE)
  }

  /**
   * Revoke every token the user holds except one: `options.exceptTokenId`,
   * or else the token this request authenticated with.
   *
   * When neither resolves (a cookie-session request, a CLI job) EVERY token
   * is revoked and `keptTokenId` is null. It used to do nothing at all in that
   * case, so "sign out my other devices" from a session-authenticated page
   * reported success and signed nobody out. Failing closed means the caller
   * may have to sign in again; failing open meant an attacker's token
   * survived. `revokeOtherTokens()` from `@stacksjs/auth` behaves the same.
   */
  public static async revokeOtherTokens(userId?: number, options: { exceptTokenId?: number } = {}): Promise<{ keptTokenId: number | null }> {
    const uid = userId ?? (await this.id())
    if (!uid)
      return { keptTokenId: null }

    const keep = options.exceptTokenId ?? (await this.currentAccessToken())?.id
    await revokeTokenPairs(uid, DEFAULT_TOKENABLE_TYPE, keep)
    return { keptTokenId: keep ?? null }
  }

  /**
   * Delete all expired tokens (cleanup)
   */
  public static async pruneExpiredTokens(): Promise<number> {
    return deleteExpiredTokens()
  }

  /**
   * Delete all revoked tokens (cleanup)
   */
  public static async pruneRevokedTokens(): Promise<number> {
    // Preserve the facade's immediate-prune behavior while delegating to the
    // paired cleanup. Deleting access rows directly strands their refresh rows
    // because the auth schema intentionally has no cascade foreign key.
    return deleteRevokedTokens(-1)
  }

  /**
   * Rotate (refresh) a bearer.
   *
   * Revokes the old token and mints a fresh one with the same name +
   * abilities + remaining-lifetime expiry. Returns the new bearer
   * (raw shape from `tokens.ts:createToken`) or `null` when the old
   * bearer didn't match a live row.
   *
   * Accepts both bearer shapes: the legacy `${jwt}:${encryptedId}`
   * form (via `bearerLookupHash` in `tokens.ts`) and the canonical
   * raw form (stacksjs/stacks#1867).
   */
  public static async rotateToken(oldToken: string): Promise<AuthToken | null> {
    // Look up the existing row through `findToken` so the legacy
    // jwt:encryptedId shape resolves via `bearerLookupHash`.
    const { findToken: findRawToken, revokeToken: revokeRawToken } = await import('./tokens')
    const candidate = await findRawToken(oldToken)
    if (!candidate || candidate.grantId != null) return null

    return db.transaction(async () => {
      // Match refresh and logout's access-row lock. Only one caller may
      // consume the original, and a failed mint must restore its whole pair.
      let query = db.primary.selectFrom('oauth_access_tokens')
        .where('id', '=', candidate.id)
        .select(['id', 'revoked', 'tokenable_type', 'tokenable_id', 'expires_at', 'name', 'scopes', 'user_agent', 'ip_address'])
      if (getDatabaseDialect() !== 'sqlite') query = query.lockForUpdate()
      const owner = await query.executeTakeFirst()
      if (!owner || owner.revoked || owner.tokenable_type !== DEFAULT_TOKENABLE_TYPE)
        return null

      if (candidate.clientId != null) {
        const client = await db.primary.selectFrom('oauth_clients')
          .where('id', '=', candidate.clientId)
          .select(['id', 'revoked'])
          .executeTakeFirst()
        if (!client || client.revoked)
          return null
      }

      // Lock acquisition may outlive the token, or another transaction may
      // shorten its deadline. Validate the locked row, not the earlier read.
      const deadline = parseSqlDateTime(owner.expires_at)
      if (owner.expires_at != null && (!deadline || deadline.getTime() <= Date.now()))
        return null

      const existing = await findRawToken(oldToken)
      if (!existing || existing.grantId != null || Number(existing.id) !== Number(owner.id)) return null

      const user = await User.find(Number(owner.tokenable_id))
      if (!user) return null

      await revokeRawToken(oldToken)

      const result = await this.createTokenForUser(user, {
        name: String(owner.name || 'access-token'),
        abilities: parseScopes(owner.scopes as string),
        expiresAt: deadline ?? new Date(Date.now() + (config.auth.tokenExpiry ?? 60 * 60 * 1000)),
        withRefreshToken: false,
        userAgent: owner.user_agent == null ? null : String(owner.user_agent),
        ipAddress: owner.ip_address == null ? null : String(owner.ip_address),
      })
      return result.plainTextToken
    })
  }

  /**
   * Find a token by its ID
   */
  public static async findToken(tokenId: number): Promise<PersonalAccessToken | null> {
    return this.getTokenFromId(tokenId)
  }

  // ============================================================================
  // UTILITY METHODS
  // ============================================================================

  /**
   * Once - Authenticate a user for a single request
   * Similar to Laravel's Auth::once()
   */
  public static async once(credentials: AuthCredentials): Promise<boolean> {
    if (!this.isDefaultApiGuard())
      return this.guard().once(credentials)

    return this.apiOnce(credentials)
  }

  private static async apiOnce(credentials: AuthCredentials): Promise<boolean> {
    const verified = await this.verifyCredentials(credentials)
    if (!verified)
      return false

    const state = authStateOrNull()

    if (state) {
      state.authUser = verified.user
      state.viaRemember = false
      state.rotatedRememberCookie = undefined
    }

    return true
  }

  /**
   * Authenticate a user for a single request by ID without creating a session or token.
   * Mirrors Laravel's `Auth::onceUsingId($id)`.
   */
  public static async onceUsingId(id: number | string): Promise<UserModel | false> {
    if (!this.isDefaultApiGuard())
      return this.guard().onceUsingId(id)

    return this.apiOnceUsingId(id)
  }

  private static async apiOnceUsingId(id: number | string): Promise<UserModel | false> {
    const numericId = Number(id)
    if (!Number.isFinite(numericId))
      return false

    const user = await this.findUserById(numericId)
    if (!user)
      return false

    const state = authStateOrNull()

    if (state) {
      state.authUser = user
      state.viaRemember = false
      state.rotatedRememberCookie = undefined
    }

    return user
  }

  /**
   * Register a named guard instance or lazy guard factory (e.g. `'admin'`, `'partner'`, `'web'`).
   */
  public static registerGuard<
    TUser = AuthenticatedUser,
    TLoginResult = unknown,
    TLoginOptions = object,
  >(
    name: AuthGuardName,
    guardOrFactory: AuthGuard<TUser, TLoginResult, TLoginOptions> | AuthGuardFactory<TUser, TLoginResult, TLoginOptions>,
  ): void {
    this.customGuards.set(
      name,
      guardOrFactory as unknown as AuthGuard<unknown, unknown, never> | AuthGuardFactory<unknown, unknown, never>,
    )
    this.resolvedGuards.delete(name)
  }

  /**
   * Unregister a previously registered custom guard.
   */
  public static unregisterGuard(name: AuthGuardName): void {
    this.customGuards.delete(name)
    this.resolvedGuards.delete(name)
  }

  /**
   * Reset all custom guards, cached guard instances, and default guard override (useful for tests).
   */
  public static resetGuards(): void {
    this.customGuards.clear()
    this.resolvedGuards.clear()
    this.defaultGuardName = undefined
    const state = authStateOrNull()
    if (state)
      state.defaultGuard = undefined
  }

  /**
   * Switch the active default guard for the current request scope (or process when outside a request).
   * Mirrors Laravel's `Auth::shouldUse($name)`.
   */
  public static shouldUse(name: AuthGuardName | undefined): void {
    const state = authStateOrNull()
    if (state)
      state.defaultGuard = name
    else
      this.defaultGuardName = name
  }

  /**
   * Resolve the active default guard name.
   */
  public static defaultGuard(): string {
    const state = authStateOrNull()
    const authCfg = config.auth as { default?: string, defaultGuard?: string } | undefined
    const configured = authCfg?.default ?? authCfg?.defaultGuard
    return state?.defaultGuard ?? this.defaultGuardName ?? configured ?? 'api'
  }

  /**
   * Resolve a named auth guard (defaulting to the active default guard / `'api'`).
   * Supports independent `'api'`, `'web'`, and any custom guard registered via `Auth.registerGuard()`.
   */
  public static guard<TUser = UserModel>(name: 'web'): StatefulAuthGuard<TUser>
  public static guard<TUser = UserModel>(
    name: 'api',
  ): AuthGuard<
    TUser,
    { user: TUser, token: AuthToken, refreshToken?: string, expiresIn?: number } | null,
    TokenCreateOptions
  >
  public static guard<TUser = UserModel>(name?: AuthGuardName): AuthGuard<TUser>
  public static guard<TUser = UserModel>(name?: AuthGuardName): AuthGuard<TUser> {
    const target = name ?? this.defaultGuard()

    const cached = this.resolvedGuards.get(target)
    if (cached)
      return cached as unknown as AuthGuard<TUser>

    const custom = this.customGuards.get(target)

    if (custom) {
      const instance = typeof custom === 'function' ? custom(target) : custom
      this.resolvedGuards.set(target, instance)
      return instance as unknown as AuthGuard<TUser>
    }

    if (target === 'api') {
      const apiGuard = this.createApiGuard()
      this.resolvedGuards.set('api', apiGuard as unknown as AuthGuard<unknown, unknown, never>)
      return apiGuard as unknown as AuthGuard<TUser>
    }

    if (target === 'web') {
      const webGuard = this.createWebGuard()
      this.resolvedGuards.set('web', webGuard as unknown as AuthGuard<unknown, unknown, never>)
      return webGuard as unknown as AuthGuard<TUser>
    }

    throw new Error(`Auth guard [${target}] is not defined.`)
  }

  /**
   * Configure the remember-me token store used by `Auth`.
   */
  public static useRememberTokenStore(store: RememberTokenStore): void {
    setDefaultRememberTokenStore(store)
  }

  /**
   * Return the active remember-me token store.
   */
  public static getRememberTokenStore(): RememberTokenStore {
    return getDefaultRememberTokenStore()
  }

  /**
   * Return the rotated remember-me `Set-Cookie` header produced during the current request, if any.
   * Pass `{ consume: true }` (or call {@link consumeRotatedRememberCookie}) to read and clear it
   * so middleware/response writers emit the rotated `Set-Cookie` header exactly once per request.
   */
  public static rotatedRememberCookie(options?: { consume?: boolean }): string | undefined {
    const state = authStateOrNull()
    const cookie = state?.rotatedRememberCookie
    if (options?.consume && state)
      state.rotatedRememberCookie = undefined
    return cookie
  }

  /**
   * Read and clear the rotated remember-me `Set-Cookie` header for the current request.
   */
  public static consumeRotatedRememberCookie(): string | undefined {
    return this.rotatedRememberCookie({ consume: true })
  }

  /**
   * Check whether the current user was authenticated via a remember-me cookie.
   */
  public static viaRemember(): boolean {
    if (!this.isDefaultApiGuard())
      return this.guard().viaRemember()

    return this.apiViaRemember()
  }

  private static apiViaRemember(): boolean {
    return authStateOrNull()?.viaRemember === true
  }

  /**
   * Clear the auth state on the active request (useful for testing).
   * No-op outside a request scope — there's no shared state to clear
   * after stacksjs/stacks#1860 A-2 moved the fields onto the request.
   */
  public static clearState(): void {
    const state = authStateOrNull()

    if (state) {
      state.authUser = undefined
      state.currentToken = undefined
      state.clientSecret = undefined
      state.resolvedToken = undefined
      state.viaRemember = false
      state.rotatedRememberCookie = undefined
      state.defaultGuard = undefined
    }
  }
}
