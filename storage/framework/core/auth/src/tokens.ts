/**
 * Token Functions - Passport-style token management
 *
 * Standalone functions that can be imported and used anywhere.
 * These replicate Laravel Passport's HasApiTokens trait functionality.
 *
 * Features:
 * - Token hashing (SHA-256) for secure storage
 * - Refresh tokens for token renewal without re-authentication
 */

import type {
  AccessToken,
  CreateClientOptions,
  CreateClientResult,
  OAuthClient,
  OAuthClientRow,
  PersonalAccessTokenResult,
  RefreshTokenResult,
  TokenScopes,
} from '@stacksjs/types'
import { createHash, randomBytes } from 'node:crypto'
import { config } from '@stacksjs/config'
import { db, getDatabaseDialect, markContextWrote, mutationCount } from '@stacksjs/database/runtime'
import { HttpError } from '@stacksjs/error-handling'
import { recordModelAudit } from '@stacksjs/orm/traits/audit'
import { getCurrentRequest } from '@stacksjs/router'
import { makeHash } from '@stacksjs/security'
import type { SessionEnd } from './session-policy'
import { identityAuditEnabled } from './identity-audit'
import { revokeTokenPair, revokeTokenPairs } from './token-revocation'
import { readRequestFingerprint } from './request-fingerprint'
import { requestToken } from './request-token'
import { capAtSessionEnd, idleTooLong, sessionDeadline, SessionEndedError } from './session-policy'
import { tokenDate, tokenTimestamps } from './token-dates'

// ============================================================================
// DATABASE DRIVER DETECTION & SQL HELPERS
// ============================================================================

import { parseSqlDateTime, sqlDateTime, sqlDateTimeLiteral, sqlHelpers } from '@stacksjs/database/runtime'

/** Resolve at invocation, after app configuration and connection setup. */
function tokenSql() {
  return sqlHelpers(getDatabaseDialect())
}

/**
 * The current time as a quoted SQL literal in the framework's canonical
 * datetime format — the format `expires_at` is written in.
 *
 * `expires_at` is always app-generated, so it must be compared against the app
 * clock, not the database's. `sql.now` renders `datetime('now')` on SQLite,
 * which is space-separated, while the stored value is ISO with a `T`. Because
 * these columns are text on SQLite and `'T' > ' '`, `expires_at > datetime('now')`
 * was true for every same-day row no matter how long ago it expired — expired
 * access and refresh tokens kept validating, and the prune queries below
 * (`expires_at < now`) matched none of them.
 */
function appNow(): string {
  return sqlDateTimeLiteral()
}

function validTokenExpiry(value: unknown): boolean {
  // NULL deliberately means non-expiring. A present but malformed SQLite
  // value can sort after today's ISO timestamp, so SQL ordering is not proof.
  if (value == null) return true
  const expiry = parseSqlDateTime(value)
  return expiry != null && expiry.getTime() > Date.now()
}

/**
 * Verify the stored grant, not just whether INSERT raised an exception.
 *
 * The expiry is compared by the database, against the literal that was
 * written, for the reason {@link verifyAccessTokenInsert} gives. Login issues a
 * refresh token by default, so leaving this one on a parsed Date kept the
 * failure in stacksjs/stacks#2902 reachable after the access token was fixed.
 */
async function verifyRefreshTokenInsert(
  trx: { unsafe: (sql: string, params?: any[]) => any },
  hash: string,
  accessTokenId: number,
  expiresAt: Date,
): Promise<void> {
  const { param } = tokenSql()
  // `?` dialects bind by position, so the select list's placeholder is param(1).
  const rows = await trx.unsafe(`
    SELECT access_token_id, revoked, expires_at,
      (expires_at = ${param(1)}) AS expires_at_matches
    FROM oauth_refresh_tokens WHERE token = ${param(2)}
  `, [sqlDateTime(expiresAt), hash]) as RefreshTokenReadBack[]
  verifyRefreshTokenRow(rows, { accessTokenId })
}

interface RefreshTokenReadBack {
  access_token_id: unknown
  revoked: unknown
  expires_at: unknown
  expires_at_matches: boolean | number | null | undefined
}

/**
 * The refresh token read-back is exactly the row that was written.
 *
 * Exported for tests.
 */
export function verifyRefreshTokenRow(rows: RefreshTokenReadBack[], expected: { accessTokenId: number }): void {
  const row = rows[0]
  if (rows.length !== 1 || !row)
    throw new HttpError(500, `Failed to persist the requested refresh token: ${rows.length === 0 ? 'no row came back' : `${rows.length} rows came back`}`)
  failOnMismatch('refresh token', [
    ['access_token_id', String(row.access_token_id) === String(expected.accessTokenId)],
    ['revoked', row.revoked === false || row.revoked === 0],
    ['expires_at', storedAsWritten(row.expires_at_matches)],
  ])
}

/**
 * Throw when any read-back field differs, naming every one that did.
 *
 * One message for several different mismatches meant a 500 on the reporting
 * host of stacksjs/stacks#2902 never said which field was wrong, and every
 * round of that issue assumed it was the expiry. Field names only, never the
 * values, which can include the owner's ids.
 */
function failOnMismatch(what: string, checks: Array<[field: string, ok: boolean]>): void {
  const differed = checks.filter(([, ok]) => !ok).map(([field]) => field)
  if (differed.length > 0)
    throw new HttpError(500, `Failed to persist the requested ${what}: ${differed.join(', ')} did not match what was written`)
}

/**
 * The database's answer to `expires_at = <the literal written>`.
 *
 * Postgres answers with a boolean, MySQL and SQLite with 1 or 0, and a null
 * means the comparison had nothing to compare, which is not a match.
 */
function storedAsWritten(matches: boolean | number | null | undefined): boolean {
  return matches === true || matches === 1
}

/**
 * The row that came back is the row that was written.
 *
 * `expires_at` is checked by the database, through `expires_at_matches`, and
 * not by comparing a parsed Date against the instant asked for. A zoneless
 * column carries no offset, so the value a driver hands back is its own
 * reading of it: the same naive literal came back as a Date eight hours early
 * in one API process while a standalone script against the same column and the
 * same `db` export round-tripped exactly, which rejected correctly stored
 * tokens and 500'd every login and register on that host
 * (stacksjs/stacks#2902).
 *
 * Asking the database compares the stored value against the literal that was
 * written, in the type system that stored it, which is the question this check
 * was always asking. Nothing in the path then depends on how a driver chose to
 * localize a column that names no zone.
 *
 * One consequence worth stating: on a column Postgres holds as `timestamptz`
 * this now passes. The literal is read through the session zone on the way in
 * and again on the way out, so it equals itself while the instant stored is
 * not the instant the app asked for. That is a schema fault rather than a
 * failed insert, and it has its own louder report in
 * `ensureUtcDatetimeColumns`, which names the column and prints the statement
 * that converts it. This check used to fail on it by accident, while also
 * failing on correctly stored rows, which is what took logins down.
 *
 * Exported for tests.
 */
export function verifyAccessTokenInsert(row: AccessTokenRow, expected: {
  ownerId: number
  ownerType: string
  clientId: number
  scopes: TokenScopes
  expiresAt: Date
}): void {
  failOnMismatch('access token', [
    ['tokenable_id', String(row.tokenable_id) === String(expected.ownerId)],
    ['user_id', String(row.user_id) === String(expected.ownerId)],
    ['tokenable_type', row.tokenable_type === expected.ownerType],
    ['oauth_client_id', String(row.oauth_client_id) === String(expected.clientId)],
    ['revoked', row.revoked === false || row.revoked === 0],
    ['expires_at', storedAsWritten(row.expires_at_matches)],
    ['scopes', JSON.stringify(parseScopes(row.scopes)) === JSON.stringify(expected.scopes)],
  ])
}

function refreshDeadline(days: number): Date {
  const { isMysql } = tokenSql()
  // A duration is elapsed time, not a calendar date mutation. Date.setDate()
  // truncates fractional days, so sub-day refresh policies became immediate
  // while the Auth facade rounded the same values up to a full day.
  const deadline = new Date(Date.now() + days * 24 * 60 * 60 * 1000)
  // The shipped MySQL TIMESTAMP has whole-second precision and normally
  // rounds. Choose an exact representable deadline without extending it.
  if (isMysql) deadline.setUTCMilliseconds(0)
  return deadline
}

/**
 * `deadline`, no later than the end of the session that started at
 * `sessionStart`, in a form the database stores exactly: MySQL keeps whole
 * seconds, so the fraction is dropped rather than rounded up past the end.
 */
function sessionBoundDeadline(deadline: Date, sessionStart: Date): Date {
  const bounded = new Date(capAtSessionEnd(deadline, sessionStart).getTime())
  if (tokenSql().isMysql) bounded.setUTCMilliseconds(0)
  return bounded
}

/**
 * Why automatic logoff has ended the session a refresh row belongs to, or
 * null while it is live (stacksjs/stacks#3602).
 *
 * The lifetime is checked first, since no activity can put it off. Under a
 * second left counts as ended: `expires_in` is whole seconds, so a token for
 * less than one could not be handed out. A row older than the
 * `session_started_at` column has no start to measure from, and its session
 * counts from the refresh that reads it.
 */
function automaticLogoff(row: Pick<AccessTokenRow, 'session_started_at' | 'access_last_used_at' | 'access_created_at'>, now: number): SessionEnd | null {
  const started = parseSqlDateTime(row.session_started_at)
  const end = started ? sessionDeadline(started) : null
  if (end && now > end.getTime() - 1000)
    return 'lifetime'
  if (idleTooLong(parseSqlDateTime(row.access_last_used_at ?? row.access_created_at), now))
    return 'idle'
  return null
}

/**
 * Why automatic logoff ended the session a token belongs to, found by the
 * hash of its refresh token or of its access token, or null when it did not.
 *
 * Only a live session answers. The idle timeout revokes the access token and
 * leaves its refresh token, and the session lifetime lets the refresh token
 * expire, so neither revokes the refresh token; signing out does, and so does
 * a rotation. A token from a session somebody signed out of, or one a refresh
 * replaced, says nothing rather than blaming inactivity, and so does a token
 * issued without a refresh token, which is not a session. The lookup is by
 * hash, so nobody learns anything about a token they do not hold.
 */
async function automaticLogoffOf(run: { unsafe: (sql: string, params?: any[]) => any }, by: 'refresh' | 'access', hashed: string): Promise<SessionEnd | null> {
  const { boolFalse, param } = tokenSql()
  const rows = await run.unsafe(`
    SELECT r.session_started_at, t.updated_at AS access_last_used_at, t.created_at AS access_created_at
    FROM oauth_refresh_tokens r
    JOIN oauth_access_tokens t ON r.access_token_id = t.id
    WHERE ${by === 'refresh' ? 'r.token' : 't.token'} = ${param(1)}
    AND r.revoked = ${boolFalse} AND t.oauth_grant_id IS NULL
    LIMIT 1
  `, [hashed]) as unknown as AccessTokenRow[]
  return rows[0] ? automaticLogoff(rows[0], Date.now()) : null
}

/**
 * The refusal for a refresh token the exchange could not use: a
 * `SessionEndedError` saying why when automatic logoff ended its session,
 * and the generic answer it always was for anything else.
 */
async function refusal(trx: { unsafe: (sql: string, params?: any[]) => any }, hashedRefreshToken: string): Promise<HttpError> {
  const ended = await automaticLogoffOf(trx, 'refresh', hashedRefreshToken)
  return ended ? new SessionEndedError(ended) : new HttpError(401, 'Invalid or expired refresh token')
}

/**
 * Why automatic logoff ended the session an access token belongs to
 * (stacksjs/stacks#3602): `'idle'` once it sat unused past the idle timeout,
 * `'lifetime'` once the session reached its lifetime, and `null` for a token
 * it did not end, or one that never was a session's.
 *
 * It only reads, and never throws: the auth middleware and the page gate ask
 * it after refusing a token, so the 401 or the sign-in page can tell the
 * person why they were signed out, and a lookup that fails leaves the
 * refusal as it was rather than turning it into an error of its own.
 *
 * @example
 * const ended = await sessionEndOf(token)
 * if (ended) throw new SessionEndedError(ended)
 */
export async function sessionEndOf(plainTextToken: string): Promise<SessionEnd | null> {
  if (!plainTextToken)
    return null
  try {
    return await automaticLogoffOf(db, 'access', bearerLookupHash(plainTextToken))
  }
  catch {
    return null
  }
}

// ============================================================================
// HASHING UTILITIES
// ============================================================================

/**
 * Hash a token using SHA-256
 * This is used to store tokens securely in the database
 */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/**
 * Compute the at-rest hash for a bearer that might be in either of the
 * framework's two historical shapes (stacksjs/stacks#1867):
 *
 *   - **Raw** (this module's native shape, `tokens.ts:createToken`):
 *     `randomBytes(40).hex()` — bearer is the value, stored as
 *     `sha256(bearer)`.
 *   - **Legacy `Auth.*`** (`authentication.ts:createTokenForUser`):
 *     `${jwt}:${encryptedId}` — bearer is the concat, stored as
 *     `sha256(jwt)`. The encryptedId is only used for fast id lookup,
 *     never persisted.
 *
 * Without this helper, `findToken("jwt:encryptedId")` did
 * `sha256("jwt:encryptedId")` which never matched the stored
 * `sha256("jwt")` — and `revokeOtherTokens` then degraded into
 * `revokeAllTokens` for any Auth-minted session.
 *
 * Bearers with a colon are treated as the legacy shape; everything
 * else as the native shape.
 */
function bearerLookupHash(bearer: string): string {
  const colonIdx = bearer.indexOf(':')
  const lookup = colonIdx === -1 ? bearer : bearer.substring(0, colonIdx)
  return hashToken(lookup)
}

/**
 * Generate a secure random token
 */
function generateSecureToken(bytes: number = 40): string {
  return randomBytes(bytes).toString('hex')
}

// ============================================================================
// PASSWORD-CHANGE BINDING (stacksjs/stacks#1957)
// ============================================================================

/**
 * Read `users.password_changed_at` for a user.
 *
 * Binds a token's validity to the account's credential state: a token
 * issued before the user last changed their password is no longer
 * trusted, regardless of its own `revoked`/`expires_at` flags. This is
 * the durable, use-time backstop behind the post-reset revocation sweep
 * (#1947) — even a freshly minted pair that the sweep never saw is
 * rejected on first use.
 *
 * Returns `null` for a missing optional column or owner table so a
 * not-yet-migrated database degrades to legacy-allow rather than locking
 * everyone out. Accepts an optional query runner so the refresh exchange
 * can read the stamp inside its own transaction.
 */
/**
 * The table a token's owner lives in when nobody says otherwise.
 *
 * `oauth_access_tokens` is polymorphic - `tokenable_type` holds the owner's
 * TABLE name, matching what the framework's other polymorphic traits write
 * (`taggable_type: tableName`) - but every caller that predates the pair passes
 * a user id and nothing else, so this is what they get.
 */
export const DEFAULT_TOKENABLE_TYPE = 'users'

export interface TokenOwnerCredentialState {
  exists: boolean
  passwordChangedAt: Date | null
  /**
   * The owner is a disabled account (stacksjs/stacks#3605): `users.disabled_at`
   * is set. Every token it holds is refused while it is, including one minted
   * after the disable swept the account. Only `users` rows are read for it;
   * another owner table's `disabled_at`, if it has one, is its own business.
   */
  disabled: boolean
}

const ABSENT_OWNER: TokenOwnerCredentialState = Object.freeze({ exists: false, passwordChangedAt: null, disabled: false })

/** The owner columns a legacy schema may lack, each read only when it is there. */
type OptionalOwnerColumn = 'password_changed_at' | 'disabled_at'

/** The optional column an error says is missing, on SQLite or Postgres. */
function missingOwnerColumn(message: string): OptionalOwnerColumn | null {
  const match = /^(?:no such column: (password_changed_at|disabled_at)|column "(password_changed_at|disabled_at)" does not exist)$/im.exec(message)
  return (match?.[1] ?? match?.[2] ?? null) as OptionalOwnerColumn | null
}

function databaseBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === 1n || value === '1' || value === 't'
}

/**
 * The token tables, as these queries select them.
 *
 * `db.unsafe` answers `Record<string, unknown>`, so every field read off a
 * result was `unknown` and eleven call sites cast the whole array to `any[]`
 * to get at it - which meant a column renamed in a migration, or misspelt in
 * one of the SQL strings below, read as `undefined` and flowed silently into a
 * token record.
 *
 * These tables are not in the generated `database/types.d.ts`, so the shapes
 * are written here, beside the queries that select them. Fields are typed as
 * the drivers return them: sqlite gives 0/1 for booleans and strings for
 * dates, which is why the code coerces at each use.
 */
interface AccessTokenRow {
  id: number
  /** The owner's table, and its id there. See {@link DEFAULT_TOKENABLE_TYPE}. */
  tokenable_type: string
  tokenable_id: number
  /**
   * Legacy. Written as a copy of `tokenable_id` so an install predating the
   * polymorphic pair still satisfies its `NOT NULL`; read by nothing.
   */
  user_id: number
  name: string
  scopes: string | null
  revoked: number | boolean | null
  expires_at: string | null
  /**
   * Whether the stored `expires_at` is exactly the literal that was written,
   * answered by the database rather than by a parsed Date. See
   * {@link verifyAccessTokenInsert} (stacksjs/stacks#2902).
   */
  expires_at_matches?: boolean | number | null
  created_at: string
  updated_at: string | null
  ip_address: string | null
  user_agent: string | null
  oauth_client_id: number
  oauth_grant_id: string | null
  resources: string | null
  audiences: string | null
  workspace_id: string | null
  grant_scopes: string | null
  password_changed_at: string | null
  access_token_id: number | null
  provider: string | null
  /** A refresh row's session start, and its access token's activity, as the refresh exchange reads them. */
  session_started_at?: string | null
  access_last_used_at?: string | null
  access_created_at?: string | null
}

function delegatedContext(row: AccessTokenRow): Pick<AccessToken, 'grantId' | 'resources' | 'audiences' | 'workspaceId'> {
  return {
    grantId: row.oauth_grant_id ?? null,
    resources: row.oauth_grant_id ? parseScopes(row.resources) : [],
    audiences: row.oauth_grant_id ? parseScopes(row.audiences) : [],
    workspaceId: row.oauth_grant_id ? row.workspace_id ?? null : null,
  }
}

export async function getTokenOwnerCredentialState(
  ownerId: unknown,
  q: { unsafe: (sql: string, params?: any[]) => any } = db,
  ownerType: string = DEFAULT_TOKENABLE_TYPE,
): Promise<TokenOwnerCredentialState> {
  const { isMysql, isPostgres, param } = tokenSql()
  if (ownerId === null || ownerId === undefined)
    return ABSENT_OWNER
  // The polymorphic discriminator is a table name, not SQL. Escape its quote
  // delimiter while keeping the owner ID bound as a query parameter.
  const quote = isMysql ? '`' : '"'
  const table = `${quote}${ownerType.replaceAll(quote, quote + quote)}${quote}`
  const wanted: OptionalOwnerColumn[] = ownerType === DEFAULT_TOKENABLE_TYPE
    ? ['password_changed_at', 'disabled_at']
    : ['password_changed_at']
  const readOwner = async (columns: readonly OptionalOwnerColumn[]): Promise<TokenOwnerCredentialState> => {
    const rows = await q.unsafe(`
      SELECT ${['id', ...columns].join(', ')} FROM ${table} WHERE id = ${param(1)} LIMIT 1
    `, [ownerId]) as Array<{ id?: unknown, password_changed_at?: unknown, disabled_at?: unknown }>
    const row = rows[0]
    if (!row)
      return ABSENT_OWNER
    const value = row.password_changed_at
    return {
      exists: true,
      passwordChangedAt: value === null || value === undefined ? null : parseSqlDateTime(value),
      disabled: row.disabled_at !== null && row.disabled_at !== undefined,
    }
  }
  const missingOwner = (message: string): boolean =>
    message === `no such table: ${ownerType}` || message === `relation "${ownerType}" does not exist`
  try {
    if (isMysql) {
      // These columns are optional on legacy models. Check existence instead
      // of preparing an invalid query: MySQL drivers can retain a failed
      // prepare even after a later schema upgrade adds the missing column.
      const rows = await q.unsafe(`
        SELECT
          EXISTS(SELECT 1 FROM information_schema.tables
            WHERE table_schema = DATABASE() AND table_name = ?) AS table_exists,
          EXISTS(SELECT 1 FROM information_schema.columns
            WHERE table_schema = DATABASE() AND table_name = ?
            AND column_name = 'password_changed_at') AS stamp_exists,
          EXISTS(SELECT 1 FROM information_schema.columns
            WHERE table_schema = DATABASE() AND table_name = ?
            AND column_name = 'disabled_at') AS disabled_exists
      `, [ownerType, ownerType, ownerType])
      const schema = (rows as Array<{ table_exists?: unknown, stamp_exists?: unknown, disabled_exists?: unknown }>)[0]
      if (!databaseBoolean(schema?.table_exists))
        return ABSENT_OWNER
      return readOwner(wanted.filter(column => databaseBoolean(column === 'disabled_at' ? schema?.disabled_exists : schema?.stamp_exists)))
    }
    else if (isPostgres) {
      // A missing optional column aborts a PostgreSQL transaction even when
      // its error is caught. The default db proxy can also carry an ambient
      // transaction, so probe before every PostgreSQL owner lookup.
      const rows = await q.unsafe(`
        SELECT
          to_regclass($1) IS NOT NULL AS table_exists,
          EXISTS(SELECT 1 FROM pg_attribute
            WHERE attrelid = to_regclass($1) AND attname = 'password_changed_at'
            AND attnum > 0 AND NOT attisdropped) AS stamp_exists,
          EXISTS(SELECT 1 FROM pg_attribute
            WHERE attrelid = to_regclass($1) AND attname = 'disabled_at'
            AND attnum > 0 AND NOT attisdropped) AS disabled_exists
      `, [table])
      const schema = (rows as Array<{ table_exists?: unknown, stamp_exists?: unknown, disabled_exists?: unknown }>)[0]
      if (!databaseBoolean(schema?.table_exists))
        return ABSENT_OWNER
      return readOwner(wanted.filter(column => databaseBoolean(column === 'disabled_at' ? schema?.disabled_exists : schema?.stamp_exists)))
    }
    // SQLite: ask for every optional column, and leave out each one the
    // database says is missing. Only an absent legacy column is compatible
    // with reading the owner without it. Losing access to existing credential
    // state must never authorize a token.
    let columns = wanted
    for (;;) {
      try {
        return await readOwner(columns)
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const missing = missingOwnerColumn(message)
        if (!missing || !columns.includes(missing))
          throw error
        columns = columns.filter(column => column !== missing)
      }
    }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (missingOwner(message))
      return ABSENT_OWNER
    throw error
  }
}

export async function getPasswordChangedAt(
  ownerId: unknown,
  q: { unsafe: (sql: string, params?: any[]) => any } = db,
  ownerType: string = DEFAULT_TOKENABLE_TYPE,
): Promise<Date | null> {
  return (await getTokenOwnerCredentialState(ownerId, q, ownerType)).passwordChangedAt
}

/**
 * True when a credential issued at `createdAt` predates the user's last
 * password change (`changedAt`) and must therefore be rejected.
 *
 * Legacy-allow semantics:
 * - `changedAt` null (no stamp / un-migrated) => never reject.
 * - `createdAt` missing/unparseable => never reject.
 *
 * Strict `<` so a token minted in the SAME second as (or after) the
 * reset — e.g. the victim's immediate post-reset login — is NOT bricked
 * by CURRENT_TIMESTAMP's one-second granularity.
 */
export function isIssuedBeforePasswordChange(createdAt: unknown, changedAt: Date | null): boolean {
  if (!changedAt)
    return false
  if (createdAt === null || createdAt === undefined)
    return false
  const created = parseSqlDateTime(createdAt)
  if (!created)
    return false
  return created.getTime() < changedAt.getTime()
}

// ============================================================================
// TOKEN RETRIEVAL FUNCTIONS
// ============================================================================

/**
 * Get all access tokens for a user
 *
 * @example
 * import { tokens } from '@stacksjs/auth'
 * const userTokens = await tokens(user.id)
 */
export async function tokens(userId: number, tokenableType: string = DEFAULT_TOKENABLE_TYPE): Promise<AccessToken[]> {
  const { boolFalse, param } = tokenSql()
  const rows = await db.unsafe(`
    SELECT t.id, t.user_id, t.tokenable_type, t.tokenable_id,
      t.oauth_client_id, t.oauth_grant_id, t.resources, t.audiences,
      t.workspace_id, t.name, t.scopes, t.revoked, t.expires_at,
      t.created_at, t.updated_at, t.user_agent, t.ip_address
    FROM oauth_access_tokens t
    WHERE t.tokenable_id = ${param(1)}
    AND t.tokenable_type = ${param(2)}
    AND t.revoked = ${boolFalse}
    ORDER BY t.created_at DESC
  `, [userId, tokenableType])

  return (rows as unknown as AccessTokenRow[]).map(row => ({
    id: Number(row.id),
    userId: Number(row.user_id),
    subjectType: row.tokenable_type,
    subjectId: Number(row.tokenable_id),
    clientId: Number(row.oauth_client_id),
    ...delegatedContext(row),
    name: row.name || 'access-token',
    scopes: parseScopes(row.scopes),
    revoked: !!row.revoked,
    expiresAt: row.expires_at == null ? null : tokenDate(row.expires_at),
    // Touched on every use by `getUserFromToken`, so this is "last seen" - the
    // column a session list sorts by and the one an idle timeout measures.
    ...tokenTimestamps(row),
    userAgent: row.user_agent ?? null,
    ipAddress: row.ip_address ?? null,
  }))
}

/**
 * Get a specific token by its plain text value
 * Uses hash comparison for security
 *
 * @example
 * import { findToken } from '@stacksjs/auth'
 * const token = await findToken('abc123...')
 */
export async function findToken(plainTextToken: string): Promise<AccessToken | null> {
  const { boolFalse, param } = tokenSql()
  const hashedToken = bearerLookupHash(plainTextToken)

  const rows = await db.unsafe(`
    SELECT t.id, t.user_id, t.tokenable_type, t.tokenable_id, t.oauth_client_id, t.oauth_grant_id,
      t.resources, t.audiences, t.workspace_id, t.name, t.scopes,
      t.revoked, t.expires_at, t.created_at, t.updated_at,
      g.scopes AS grant_scopes
    FROM oauth_access_tokens t
    LEFT JOIN oauth_grants g ON g.id = t.oauth_grant_id
    LEFT JOIN oauth_clients c ON c.id = g.client_id
    LEFT JOIN oauth_clients tc ON tc.id = t.oauth_client_id
    WHERE t.token = ${param(1)}
    AND t.revoked = ${boolFalse}
    AND (t.expires_at IS NULL OR t.expires_at > ${appNow()})
    AND (t.oauth_client_id IS NULL OR (tc.id IS NOT NULL AND tc.revoked = ${boolFalse}))
    AND (t.tokenable_type <> ${param(2)} OR EXISTS (
      SELECT 1 FROM users u WHERE u.id = t.tokenable_id
    ))
    AND (t.oauth_grant_id IS NULL OR (
      g.id IS NOT NULL
      AND c.revoked = ${boolFalse}
      AND g.revoked_at IS NULL
      AND g.client_id = t.oauth_client_id
      AND g.subject_type = t.tokenable_type
      AND g.subject_id = t.tokenable_id
      AND g.resources = t.resources
      AND g.audiences = t.audiences
      AND (g.workspace_id = t.workspace_id OR (g.workspace_id IS NULL AND t.workspace_id IS NULL))
    ))
    LIMIT 1
  `, [hashedToken, DEFAULT_TOKENABLE_TYPE])

  const row = (rows as unknown as AccessTokenRow[])[0]
  if (!row || !validTokenExpiry(row.expires_at)) return null

  if (idleTooLong(parseSqlDateTime(row.updated_at ?? row.created_at)))
    return null

  if (row.oauth_grant_id) {
    const scopes = parseScopes(row.scopes)
    const grantScopes = parseScopes(row.grant_scopes)
    if (!scopes.length
      || new Set(scopes).size !== scopes.length
      || scopes.some(scope => typeof scope !== 'string' || !grantScopes.includes(scope)))
      return null
  }

  // Reject any token issued before the user last changed their password
  // (stacksjs/stacks#1957). This is the use-time backstop that makes the
  // post-reset revocation sweep no longer load-bearing. A disabled account's
  // tokens are refused the same way (stacksjs/stacks#3605).
  const owner = await getTokenOwnerCredentialState(row.tokenable_id ?? row.user_id, db, row.tokenable_type ?? DEFAULT_TOKENABLE_TYPE)
  if (owner.disabled || isIssuedBeforePasswordChange(row.created_at, owner.passwordChangedAt))
    return null

  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    subjectType: row.tokenable_type,
    subjectId: Number(row.tokenable_id),
    clientId: Number(row.oauth_client_id),
    ...delegatedContext(row),
    name: row.name || 'access-token',
    scopes: parseScopes(row.scopes),
    revoked: !!row.revoked,
    expiresAt: parseSqlDateTime(row.expires_at),
    ...tokenTimestamps(row),
  }
}

/**
 * Get the current access token from the request context
 *
 * @example
 * import { currentAccessToken } from '@stacksjs/auth'
 * const token = await currentAccessToken()
 */
export async function currentAccessToken(): Promise<AccessToken | null> {
  const request = getCurrentRequest()
  if (!request) return null

  // Check if token is already attached to request.
  const attached = request._currentAccessToken
  // A request may outlive its credential. Caching avoids repeated lookups,
  // not the absolute deadline check on a later authorization decision.
  if (attached) return !attached.revoked && validTokenExpiry(attached.expiresAt) ? attached : null

  // Match authentication's bearer-first, auth-cookie fallback. A cookie-only
  // session must not make revokeOtherTokens mistake it for "no current token".
  const bearerToken = requestToken(request)
  if (!bearerToken) return null

  const token = await findToken(bearerToken)

  // Cache on request for subsequent calls
  if (token) {
    request._currentAccessToken = token
  }

  return token
}

/**
 * Alias for currentAccessToken
 *
 * @example
 * import { token } from '@stacksjs/auth'
 * const t = await token()
 */
export const token: typeof currentAccessToken = currentAccessToken

// ============================================================================
// SCOPE CHECKING FUNCTIONS
// ============================================================================

/**
 * Check if the current token has a given scope/ability
 *
 * @example
 * import { tokenCan } from '@stacksjs/auth'
 * if (await tokenCan('posts:create')) {
 *   // user can create posts
 * }
 */
export async function tokenCan(scope: string): Promise<boolean> {
  const accessToken = await currentAccessToken()
  if (!accessToken) return false

  // Wildcard grants all permissions
  if (accessToken.scopes.includes('*')) return true

  return accessToken.scopes.includes(scope)
}

/**
 * Check if the current token does NOT have a given scope/ability
 *
 * @example
 * import { tokenCant } from '@stacksjs/auth'
 * if (await tokenCant('admin')) {
 *   throw new Error('Admin access required')
 * }
 */
export async function tokenCant(scope: string): Promise<boolean> {
  return !(await tokenCan(scope))
}

/**
 * Check if token has ALL of the given scopes
 *
 * @example
 * import { tokenCanAll } from '@stacksjs/auth'
 * if (await tokenCanAll(['posts:read', 'posts:write'])) {
 *   // user has both scopes
 * }
 */
export async function tokenCanAll(scopes: string[]): Promise<boolean> {
  if (scopes.length === 0) return false
  const accessToken = await currentAccessToken()
  if (!accessToken) return false

  if (accessToken.scopes.includes('*')) return true

  return scopes.every(scope => accessToken.scopes.includes(scope))
}

/**
 * Check if token has ANY of the given scopes
 *
 * @example
 * import { tokenCanAny } from '@stacksjs/auth'
 * if (await tokenCanAny(['admin', 'moderator'])) {
 *   // user has at least one of the scopes
 * }
 */
export async function tokenCanAny(scopes: string[]): Promise<boolean> {
  const accessToken = await currentAccessToken()
  if (!accessToken) return false

  if (accessToken.scopes.includes('*')) return true

  return scopes.some(scope => accessToken.scopes.includes(scope))
}

/**
 * Get all scopes/abilities for the current token
 *
 * @example
 * import { tokenAbilities } from '@stacksjs/auth'
 * const abilities = await tokenAbilities()
 * // ['read', 'write', 'posts:create']
 */
export async function tokenAbilities(): Promise<string[]> {
  const accessToken = await currentAccessToken()
  return accessToken?.scopes || []
}

// ============================================================================
// TOKEN CREATION FUNCTIONS
// ============================================================================

async function auditTokenIssuance(row: AccessTokenRow): Promise<void> {
  if (!identityAuditEnabled()) return
  const { expires_at_matches, ...values } = row
  await recordModelAudit('PersonalAccessToken', row.id, null, values)
}

/**
 * Create a new personal access token for a user
 * Tokens are hashed before storage for security
 *
 * @param userId - The user ID to create the token for
 * @param name - A name/description for the token
 * @param scopes - Array of scopes/abilities for the token
 * @param options - Additional options
 * @param options.expiresInMinutes - Token expiry in minutes (default: 60)
 * @param options.expiresAt - Absolute deadline, taking precedence over expiresInMinutes
 * @param options.withRefreshToken - Whether to create a refresh token (default: true)
 * @param options.refreshExpiresInDays - Refresh token expiry in days (default: 30)
 *
 * @example
 * import { createToken } from '@stacksjs/auth'
 * const result = await createToken(user.id, 'My API Token', ['read', 'write'])
 * console.log(result.plainTextToken) // Save this - it won't be shown again!
 * console.log(result.refreshToken)   // Use this to get new access tokens
 */
export async function createToken(
  userId: number,
  name: string = 'access-token',
  scopes: string[] = ['*'],
  options: {
    /** Explicit OAuth client for a server-authorized grant; defaults to the personal access client. */
    clientId?: number
    expiresInMinutes?: number
    expiresAt?: Date
    withRefreshToken?: boolean
    refreshExpiresInDays?: number
    /**
     * What the browser called itself, when there is one.
     *
     * Stored so a person can recognise their own sessions on a list well enough
     * to revoke one. Untrusted - it is a string a client chose - which is why
     * it sits beside the address rather than instead of it, and why nothing
     * authorises on it.
     */
    userAgent?: string | null
    /** Where the request came from, for the same list. */
    ipAddress?: string | null
    /**
     * The owner's table, for a token that does not belong to a user.
     *
     * `oauth_access_tokens` is polymorphic; a caller that passes only an id
     * gets `users`, which is what every caller predating the pair meant.
     */
    tokenableType?: string
  } = {}
): Promise<PersonalAccessTokenResult> {
  const { isMysql, isPostgres, boolTrue, boolFalse, param } = tokenSql()
  const {
    expiresInMinutes = 60,
    withRefreshToken = true,
    refreshExpiresInDays = 30,
    userAgent = null,
    ipAddress = null,
    tokenableType = DEFAULT_TOKENABLE_TYPE,
  } = options

  // Keep absolute deadlines absolute. Rebuilding them from rounded minutes
  // extends short/expired tokens and truncates fractional-duration tokens.
  const issuedAt = Date.now()
  // A token issued with a refresh token starts a session, and the session
  // ends at `auth.sessionLifetime` however it is refreshed, this first access
  // token included (stacksjs/stacks#3602). One issued without a refresh token
  // is not a session: an API token keeps the fixed expiry it asked for.
  const sessionStart = new Date(issuedAt)
  if (isMysql) sessionStart.setUTCMilliseconds(0)
  const requestedExpiry = new Date(options.expiresAt?.getTime() ?? issuedAt + expiresInMinutes * 60_000)
  const expiresAt = withRefreshToken ? capAtSessionEnd(requestedExpiry, sessionStart) : requestedExpiry
  // The shipped MySQL TIMESTAMP rounds fractional seconds upward. Select a
  // representable deadline before writing or reporting it so even a zero-TTL
  // grant cannot remain usable after its requested expiry.
  if (isMysql) expiresAt.setUTCMilliseconds(0)

  // A failed refresh insert or read-back must roll back the access row too.
  const result = await db.transaction(async (trx) => {
    // Get the personal access client
    const clients = await trx.unsafe(`
      SELECT id FROM oauth_clients
      WHERE ${options.clientId === undefined ? `personal_access_client = ${boolTrue}` : `id = ${param(1)}`}
      AND revoked = ${boolFalse} LIMIT 1
    `, options.clientId === undefined ? [] : [options.clientId])

    const client = (clients as unknown as OAuthClientRow[])[0]
    if (!client) {
      if (options.clientId !== undefined) throw new HttpError(401, 'Invalid client credentials')
      throw new HttpError(500, 'No personal access client found. Run ./buddy auth:setup first.')
    }

    // The default token owner is a real user, not merely an integer label.
    // Lock that owner on server databases so deletion cannot race issuance and
    // leave a credential that was orphaned before this transaction committed.
    // Custom polymorphic owners remain the caller's responsibility.
    if (tokenableType === DEFAULT_TOKENABLE_TYPE) {
      const owners = await trx.unsafe(`
        SELECT id FROM users WHERE id = ${param(1)} LIMIT 1${isPostgres || isMysql ? ' FOR UPDATE' : ''}
      `, [userId])
      if ((owners as unknown[]).length === 0)
        throw new HttpError(404, 'Token user not found')
    }

    // Generate and hash access token
    const plainTextToken = generateSecureToken(40)
    const hashedToken = hashToken(plainTextToken)

    // Truncated to what the columns hold rather than left to the driver, which
    // errors on Postgres and silently cuts on MySQL - two behaviours for one
    // over-long header is worse than either.
    const agent = userAgent ? String(userAgent).slice(0, 255) : null
    const address = ipAddress ? String(ipAddress).slice(0, 45) : null

    // Insert access token
    if (isPostgres) {
      await trx.unsafe(`
        INSERT INTO oauth_access_tokens (tokenable_type, tokenable_id, user_id, oauth_client_id, token, name, scopes, revoked, expires_at, user_agent, ip_address, created_at, updated_at)
        VALUES ($1, $2, $2, $3, $4, $5, $6, false, $7, $8, $9, ${appNow()}, ${appNow()})
      `, [tokenableType, userId, client.id, hashedToken, name, JSON.stringify(scopes), sqlDateTime(expiresAt), agent, address])
    } else {
      await trx.unsafe(`
        INSERT INTO oauth_access_tokens (tokenable_type, tokenable_id, user_id, oauth_client_id, token, name, scopes, revoked, expires_at, user_agent, ip_address, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ${appNow()}, ${appNow()})
      `, [tokenableType, userId, userId, client.id, hashedToken, name, JSON.stringify(scopes), sqlDateTime(expiresAt), agent, address])
    }

    // Get the inserted token.
    //
    // `?` dialects bind by position in the statement, so the placeholder in
    // the select list comes before the one in WHERE and is param(1).
    const inserted = await trx.unsafe(`
      SELECT id, user_id, tokenable_type, tokenable_id, oauth_client_id,
        name, scopes, revoked, expires_at,
        (expires_at = ${param(1)}) AS expires_at_matches,
        created_at, updated_at
      FROM oauth_access_tokens WHERE token = ${param(2)} LIMIT 1
    `, [sqlDateTime(expiresAt), hashedToken])

    const row = (inserted as unknown as AccessTokenRow[])[0]
    if (!row) {
      throw new HttpError(500, 'Failed to create access token - inserted row not found')
    }
    verifyAccessTokenInsert(row, { ownerId: userId, ownerType: tokenableType, clientId: client.id, scopes, expiresAt })

    const accessToken: AccessToken = {
      id: row.id,
      userId: row.user_id,
      clientId: row.oauth_client_id,
      name: row.name,
      scopes: parseScopes(row.scopes),
      revoked: false,
      expiresAt: expiresAt,
      ...tokenTimestamps(row),
    }

    // Create refresh token if requested
    let refreshTokenPlain: string | undefined
    if (withRefreshToken) {
      refreshTokenPlain = generateSecureToken(40)
      const hashedRefreshToken = hashToken(refreshTokenPlain)

      const refreshExpiresAt = sessionBoundDeadline(refreshDeadline(refreshExpiresInDays), sessionStart)

      if (isPostgres) {
        await trx.unsafe(`
          INSERT INTO oauth_refresh_tokens (access_token_id, token, revoked, expires_at, session_started_at, created_at)
          VALUES ($1, $2, false, $3, $4, ${appNow()})
        `, [accessToken.id, hashedRefreshToken, sqlDateTime(refreshExpiresAt), sqlDateTime(sessionStart)])
      } else {
        await trx.unsafe(`
          INSERT INTO oauth_refresh_tokens (access_token_id, token, revoked, expires_at, session_started_at, created_at)
          VALUES (?, ?, 0, ?, ?, ${appNow()})
        `, [accessToken.id, hashedRefreshToken, sqlDateTime(refreshExpiresAt), sqlDateTime(sessionStart)])
      }
      await verifyRefreshTokenInsert(trx, hashedRefreshToken, accessToken.id, refreshExpiresAt)
    }

    await auditTokenIssuance(row)
    return {
      accessToken,
      plainTextToken,
      refreshToken: refreshTokenPlain,
      expiresIn: Math.max(0, Math.floor((expiresAt.getTime() - issuedAt) / 1000)),
    }
  })
  markContextWrote()
  return result
}

// ============================================================================
// REFRESH TOKEN FUNCTIONS
// ============================================================================

/** A lifetime from config/auth.ts, in milliseconds, as whole minutes. */
function configuredMinutes(milliseconds: unknown, fallback: number): number {
  const value = Number(milliseconds)
  return (Number.isFinite(value) && value > 0 ? value : fallback) / 60000
}

/**
 * Exchange a refresh token for a new access token
 *
 * @param refreshTokenPlain - The plain text refresh token
 * @param options - Additional options
 * @param options.expiresInMinutes - New access token expiry in minutes (default: 60)
 * @param options.refreshExpiresInDays - New refresh token expiry in days (default: 30)
 *
 * @example
 * import { refreshToken } from '@stacksjs/auth'
 * const result = await refreshToken('your-refresh-token')
 * // Use result.plainTextToken as new access token
 * // Use result.refreshToken as new refresh token (old one is revoked)
 */
export async function refreshToken(
  refreshTokenPlain: string,
  options: {
    expiresInMinutes?: number
    refreshExpiresInDays?: number
  } = {}
): Promise<RefreshTokenResult> {
  const { isMysql, isPostgres, boolFalse, param } = tokenSql()
  // The configured lifetimes, as the login that issued the pair used. These
  // were fixed at 60 minutes and 30 days, so a refresh silently reset a
  // session to them whatever config/auth.ts said.
  const {
    expiresInMinutes = configuredMinutes(config.auth?.tokenExpiry, 60 * 60 * 1000),
    refreshExpiresInDays = configuredMinutes(config.auth?.refreshTokenExpiry, 30 * 24 * 60 * 60 * 1000) / (24 * 60),
  } = options

  const hashedRefreshToken = hashToken(refreshTokenPlain)

  // The whole exchange runs in one transaction so it is strictly ordered
  // against a concurrent password reset (stacksjs/stacks#1957). On the
  // default sqlite dialect, db.transaction() is serialized through the
  // #1953 mutex on the single shared connection, so the exchange either
  // commits entirely before the reset's stamp lands (then the minted
  // pair has created_at <= password_changed_at and is killed at use-time
  // by isIssuedBeforePasswordChange — the post-reset sweep is no longer
  // load-bearing) or it runs after (then the in-transaction stamp read
  // below sees the committed change and 401s, rolling back the mint).
  const result = await db.transaction(async (rawTrx) => {
    // The transaction callback receives bun-query-builder's raw
    // QueryBuilder<DB>; `unsafe` is present and returns an awaitable
    // directly (same call shape as the top-level db proxy used above).
    const trx = rawTrx as unknown as { unsafe: (sql: string, params?: any[]) => any }

    // Resolve the hash without range locks, then claim its primary key below.
    // MySQL's non-unique hash index otherwise locks the preceding hash gap;
    // concurrent rotations can each block the other's new random hash insert.
    let selector = `r.token = ${param(1)}`
    let bindings: unknown[] = [hashedRefreshToken]
    if (isMysql) {
      const candidates = await trx.unsafe('SELECT id FROM oauth_refresh_tokens WHERE token = ? LIMIT 1', [hashedRefreshToken]) as unknown as Array<{ id: number }>
      const candidate = candidates[0]
      if (!candidate) throw new HttpError(401, 'Invalid or expired refresh token')
      selector = 'r.id = ? AND r.token = ?'
      bindings = [candidate.id, hashedRefreshToken]
    }
    const ownerType = param(bindings.length + 1)
    bindings.push(DEFAULT_TOKENABLE_TYPE)

    // Find the refresh token and its associated access token.
    //
    // On Postgres/MySQL the SQLite mutex (#1953) does not apply, so two
    // requests presenting the SAME refresh token could both pass this
    // `revoked = false` SELECT and each mint a fresh pair — a refresh-token
    // double-spend that breaks single-use rotation (#1860 H-2). Take a row
    // lock so a concurrent exchange blocks here and then re-reads the row as
    // `revoked = true` (its WHERE no longer matches → 401). SQLite has no
    // `FOR UPDATE` and does not need it, so it is appended only for the
    // server dialects. See stacksjs/stacks#1985.
    // Check the client with EXISTS, not another outer locking join: personal
    // access tokens from unrelated users can all share this client (#2631).
    const forUpdate = (isPostgres || isMysql) ? ' FOR UPDATE' : ''
    const refreshRows = await trx.unsafe(`
      SELECT r.*, t.tokenable_type, t.tokenable_id, t.oauth_client_id, t.oauth_grant_id, t.name, t.scopes, t.user_agent, t.ip_address,
        t.updated_at AS access_last_used_at, t.created_at AS access_created_at
      FROM oauth_refresh_tokens r
      JOIN oauth_access_tokens t ON r.access_token_id = t.id
      WHERE ${selector}
      AND r.revoked = ${boolFalse}
      AND t.revoked = ${boolFalse}
      AND EXISTS (
        SELECT 1 FROM oauth_clients c WHERE c.id = t.oauth_client_id AND c.revoked = ${boolFalse}
      )
      AND (t.tokenable_type <> ${ownerType} OR EXISTS (
        SELECT 1 FROM users u WHERE u.id = t.tokenable_id
      ))
      AND (r.expires_at IS NULL OR r.expires_at > ${appNow()})
      LIMIT 1${forUpdate}
    `, bindings)

    const refreshRow = (refreshRows as unknown as AccessTokenRow[])[0]
    if (!refreshRow || refreshRow.access_token_id == null || !validTokenExpiry(refreshRow.expires_at)) {
      throw await refusal(trx, hashedRefreshToken)
    }

    // Delegated grants require their own client-authenticated refresh flow.
    // Never let the legacy first-party endpoint strip grant/resource binding.
    if (refreshRow.oauth_grant_id != null)
      throw new HttpError(401, 'Invalid or expired refresh token')

    // The locking JOIN can wait after its statement snapshot saw an active
    // client. Recheck with a current shared lock before issuing, and retain
    // that lock through commit. Shared, not exclusive: unrelated users of
    // the same OAuth client must remain able to refresh concurrently.
    const clientLock = isPostgres ? ' FOR SHARE' : isMysql ? ' LOCK IN SHARE MODE' : ''
    const currentClients = await trx.unsafe(`
      SELECT id FROM oauth_clients WHERE id = ${param(1)} AND revoked = ${boolFalse}${clientLock}
    `, [refreshRow.oauth_client_id]) as unknown as OAuthClientRow[]
    if (currentClients.length !== 1)
      throw new HttpError(401, 'Invalid or expired refresh token')

    // Reject a refresh token issued before the user last changed their
    // password, or held by a disabled account (stacksjs/stacks#3605). Same
    // generic message as the not-found branch so the endpoint never becomes
    // a token-state oracle (#1957).
    const owner = await getTokenOwnerCredentialState(refreshRow.tokenable_id, trx, refreshRow.tokenable_type ?? DEFAULT_TOKENABLE_TYPE)
    if (owner.disabled || isIssuedBeforePasswordChange(refreshRow.created_at, owner.passwordChangedAt)) {
      throw new HttpError(401, 'Invalid or expired refresh token')
    }

    // Automatic logoff (stacksjs/stacks#3602). A refresh is not activity, so
    // a session whose access token sat unused past the idle timeout ends
    // here rather than coming back with a new pair: a browser that slept
    // through the timeout would otherwise wake up signed in. A session past
    // its lifetime ends however busy it was. The pair is revoked and the
    // refusal thrown after commit, so a longer setting later cannot revive it.
    const now = Date.now()
    const ended = automaticLogoff(refreshRow, now)
    if (ended) {
      await revokeTokenPair({ id: refreshRow.access_token_id })
      return { ended }
    }
    // The new pair carries the session's start over. A row from before the
    // column existed starts its session now.
    const sessionStart = parseSqlDateTime(refreshRow.session_started_at) ?? new Date(now)
    if (isMysql) sessionStart.setUTCMilliseconds(0)

    // Revoke the old refresh token AND the access token it was bound
    // to. The previous code revoked only the refresh row, which left
    // the prior access token valid until its `expires_at` (up to 1h by
    // default). If the refresh token leaked, the attacker minted a
    // fresh access token via this endpoint AND the victim's pre-
    // refresh access token also stayed live — both pointing at the
    // same user. The atomic revoke-paired-access-token ensures a leaked
    // refresh produces only one usable access token at a time
    // (stacksjs/stacks#1860 H-2).
    // Use the same checked cascade as logout and bearer rotation. A trigger
    // may suppress either update without throwing; issuing a replacement in
    // that case would leave the original credential usable as well.
    await revokeTokenPair({ id: refreshRow.access_token_id })

    // Create new access token
    const plainTextToken = generateSecureToken(40)
    const hashedToken = hashToken(plainTextToken)

    const issuedAt = Date.now()
    const expiresAt = sessionBoundDeadline(new Date(issuedAt + expiresInMinutes * 60_000), sessionStart)
    if (isMysql) expiresAt.setUTCMilliseconds(0)

    // The session goes on, so its device does too: the browser and address
    // asking now, or the sign-in's when this runs outside a request.
    const { ip, userAgent } = readRequestFingerprint()
    const agent = (userAgent ?? refreshRow.user_agent)?.slice(0, 255) ?? null
    const address = (ip ?? refreshRow.ip_address)?.slice(0, 45) ?? null

    if (isPostgres) {
      await trx.unsafe(`
        INSERT INTO oauth_access_tokens (tokenable_type, tokenable_id, user_id, oauth_client_id, token, name, scopes, revoked, expires_at, user_agent, ip_address, created_at, updated_at)
        VALUES ($1, $2, $2, $3, $4, $5, $6, false, $7, $8, $9, ${appNow()}, ${appNow()})
      `, [refreshRow.tokenable_type, refreshRow.tokenable_id, refreshRow.oauth_client_id, hashedToken, refreshRow.name, refreshRow.scopes, sqlDateTime(expiresAt), agent, address])
    } else {
      await trx.unsafe(`
        INSERT INTO oauth_access_tokens (tokenable_type, tokenable_id, user_id, oauth_client_id, token, name, scopes, revoked, expires_at, user_agent, ip_address, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ${appNow()}, ${appNow()})
      `, [refreshRow.tokenable_type, refreshRow.tokenable_id, refreshRow.tokenable_id, refreshRow.oauth_client_id, hashedToken, refreshRow.name, refreshRow.scopes, sqlDateTime(expiresAt), agent, address])
    }

    // Get the new access token
    const inserted = await trx.unsafe(`
      SELECT id, user_id, tokenable_type, tokenable_id, oauth_client_id,
        name, scopes, revoked, expires_at,
        (expires_at = ${param(1)}) AS expires_at_matches,
        created_at, updated_at
      FROM oauth_access_tokens WHERE token = ${param(2)} LIMIT 1
    `, [sqlDateTime(expiresAt), hashedToken])

    const row = (inserted as unknown as AccessTokenRow[])[0]

    // The row was just inserted, but the read-back can still come up empty -
    // and reading through it blind threw a bare TypeError rather than saying
    // what went wrong.
    if (!row)
      throw new HttpError(500, 'Failed to read back the access token that was just created.')
    verifyAccessTokenInsert(row, { ownerId: refreshRow.tokenable_id, ownerType: refreshRow.tokenable_type,
      clientId: refreshRow.oauth_client_id, scopes: parseScopes(refreshRow.scopes), expiresAt })

    const accessToken: AccessToken = {
      id: row.id,
      userId: row.user_id,
      clientId: row.oauth_client_id,
      // `name` is nullable in the schema; the sibling mapper above already
      // defaults it.
      name: row.name || 'access-token',
      scopes: parseScopes(row.scopes),
      revoked: false,
      expiresAt: expiresAt,
      ...tokenTimestamps(row),
    }

    // Re-read the stamp once more inside the transaction. If a reset or a
    // disable committed between the first read and the mint, the freshly
    // minted pair would otherwise survive the sweep — throwing here rolls the
    // whole exchange back (#1957, stacksjs/stacks#3605).
    const current = await getTokenOwnerCredentialState(refreshRow.tokenable_id, trx, refreshRow.tokenable_type ?? DEFAULT_TOKENABLE_TYPE)
    if (current.disabled || isIssuedBeforePasswordChange(row.created_at, current.passwordChangedAt)) {
      throw new HttpError(401, 'Invalid or expired refresh token')
    }

    // Create new refresh token
    const newRefreshTokenPlain = generateSecureToken(40)
    const newHashedRefreshToken = hashToken(newRefreshTokenPlain)

    const refreshExpiresAt = sessionBoundDeadline(refreshDeadline(refreshExpiresInDays), sessionStart)

    if (isPostgres) {
      await trx.unsafe(`
        INSERT INTO oauth_refresh_tokens (access_token_id, token, revoked, expires_at, session_started_at, created_at)
        VALUES ($1, $2, false, $3, $4, ${appNow()})
      `, [accessToken.id, newHashedRefreshToken, sqlDateTime(refreshExpiresAt), sqlDateTime(sessionStart)])
    } else {
      await trx.unsafe(`
        INSERT INTO oauth_refresh_tokens (access_token_id, token, revoked, expires_at, session_started_at, created_at)
        VALUES (?, ?, 0, ?, ?, ${appNow()})
      `, [accessToken.id, newHashedRefreshToken, sqlDateTime(refreshExpiresAt), sqlDateTime(sessionStart)])
    }
    await verifyRefreshTokenInsert(trx, newHashedRefreshToken, accessToken.id, refreshExpiresAt)

    await auditTokenIssuance(row)
    return {
      accessToken,
      plainTextToken,
      refreshToken: newRefreshTokenPlain,
      expiresIn: Math.max(0, Math.floor((expiresAt.getTime() - issuedAt) / 1000)),
    }
  })
  markContextWrote()
  if (result.ended)
    throw new SessionEndedError(result.ended)
  return result
}

/**
 * Validate a refresh token without exchanging it
 *
 * @example
 * import { validateRefreshToken } from '@stacksjs/auth'
 * const isValid = await validateRefreshToken('your-refresh-token')
 */
export async function validateRefreshToken(refreshTokenPlain: string): Promise<boolean> {
  const { boolFalse, param } = tokenSql()
  const hashedRefreshToken = hashToken(refreshTokenPlain)

  const rows = await db.unsafe(`
    SELECT r.id, r.expires_at, r.session_started_at,
      t.updated_at AS access_last_used_at, t.created_at AS access_created_at
    FROM oauth_refresh_tokens r
    JOIN oauth_access_tokens t ON r.access_token_id = t.id
    WHERE r.token = ${param(1)}
    AND r.revoked = ${boolFalse}
    AND t.revoked = ${boolFalse}
    AND EXISTS (
      SELECT 1 FROM oauth_clients c WHERE c.id = t.oauth_client_id AND c.revoked = ${boolFalse}
    )
    AND (t.tokenable_type <> ${param(2)} OR EXISTS (
      SELECT 1 FROM users u WHERE u.id = t.tokenable_id
    ))
    AND t.oauth_grant_id IS NULL
    AND (r.expires_at IS NULL OR r.expires_at > ${appNow()})
    LIMIT 1
  `, [hashedRefreshToken, DEFAULT_TOKENABLE_TYPE])

  const row = (rows as unknown as AccessTokenRow[])[0]
  // The exchange would refuse a session automatic logoff ended (stacksjs/stacks#3602).
  return row != null && validTokenExpiry(row.expires_at) && automaticLogoff(row, Date.now()) === null
}

/**
 * Revoke a specific refresh token
 *
 * @example
 * import { revokeRefreshToken } from '@stacksjs/auth'
 * await revokeRefreshToken('your-refresh-token')
 */
export async function revokeRefreshToken(refreshTokenPlain: string): Promise<void> {
  const { boolTrue, param } = tokenSql()
  const hashedRefreshToken = hashToken(refreshTokenPlain)

  await db.unsafe(`
    UPDATE oauth_refresh_tokens
    SET revoked = ${boolTrue}
    WHERE token = ${param(1)}
  `, [hashedRefreshToken])
  // Raw SQL is deliberately not parsed into write classifications, so a
  // statement issued through `db.unsafe` is invisible to replica routing.
  // Without this the next fluent read in the same request is replica-eligible
  // and can miss the revocation that just committed on primary.
  markContextWrote()
}

/**
 * Revoke all refresh tokens for a user
 *
 * @example
 * import { revokeAllRefreshTokens } from '@stacksjs/auth'
 * await revokeAllRefreshTokens(user.id)
 */
export async function revokeAllRefreshTokens(userId: number, tokenableType: string = DEFAULT_TOKENABLE_TYPE): Promise<void> {
  const { boolTrue, param } = tokenSql()
  await db.unsafe(`
    UPDATE oauth_refresh_tokens
    SET revoked = ${boolTrue}
    WHERE access_token_id IN (
      SELECT id FROM oauth_access_tokens WHERE tokenable_id = ${param(1)} AND tokenable_type = ${param(2)}
    )
  `, [userId, tokenableType])
  markContextWrote()
}

/**
 * Delete expired refresh tokens (cleanup)
 *
 * @example
 * import { deleteExpiredRefreshTokens } from '@stacksjs/auth'
 * const count = await deleteExpiredRefreshTokens()
 */
export async function deleteExpiredRefreshTokens(): Promise<number> {
  const result = await db.unsafe(`
    DELETE FROM oauth_refresh_tokens
    WHERE expires_at < ${appNow()}
  `)
  markContextWrote()

  return mutationCount(result)
}

/**
 * Delete revoked refresh tokens older than specified days
 *
 * @example
 * import { deleteRevokedRefreshTokens } from '@stacksjs/auth'
 * const count = await deleteRevokedRefreshTokens(7)
 */
export async function deleteRevokedRefreshTokens(daysOld: number = 7): Promise<number> {
  const { boolTrue, param } = tokenSql()
  const cutoffDate = new Date()
  cutoffDate.setDate(cutoffDate.getDate() - daysOld)

  const result = await db.unsafe(`
    DELETE FROM oauth_refresh_tokens
    WHERE revoked = ${boolTrue} AND created_at < ${param(1)}
  `, [sqlDateTime(cutoffDate)])
  markContextWrote()

  return mutationCount(result)
}

// ============================================================================
// TOKEN REVOCATION FUNCTIONS
// ============================================================================

/**
 * Revoke a specific access token
 *
 * @example
 * import { revokeToken } from '@stacksjs/auth'
 * await revokeToken('abc123...')
 */
export async function revokeToken(plainTextToken: string): Promise<void> {
  // Use the dual-shape lookup so bearers minted by `Auth.createTokenForUser`
  // (legacy `${jwt}:${encryptedId}` form) revoke the right row instead
  // of silently missing. See stacksjs/stacks#1867.
  await revokeTokenPair({ hash: bearerLookupHash(plainTextToken) })
}

/**
 * Revoke a token by its ID
 *
 * @example
 * import { revokeTokenById } from '@stacksjs/auth'
 * await revokeTokenById(123)
 */
export async function revokeTokenById(tokenId: number): Promise<void> {
  await revokeTokenPair({ id: tokenId })
}

/**
 * Revoke all tokens for a user
 *
 * @example
 * import { revokeAllTokens } from '@stacksjs/auth'
 * await revokeAllTokens(user.id)
 */
export async function revokeAllTokens(userId: number, tokenableType: string = DEFAULT_TOKENABLE_TYPE): Promise<void> {
  await revokeTokenPairs(userId, tokenableType)
}

/**
 * Revoke every token except one: `options.exceptTokenId`, or else the token
 * the current request authenticated with. When neither resolves, every token
 * is revoked and `keptTokenId` is null (fail closed). `Auth.revokeOtherTokens`
 * behaves identically.
 *
 * @example
 * import { revokeOtherTokens } from '@stacksjs/auth'
 * const { keptTokenId } = await revokeOtherTokens(user.id)
 */
export async function revokeOtherTokens(
  userId: number,
  tokenableType: string = DEFAULT_TOKENABLE_TYPE,
  options: { exceptTokenId?: number } = {},
): Promise<{ keptTokenId: number | null }> {
  const keep = options.exceptTokenId ?? (await currentAccessToken())?.id
  await revokeTokenPairs(userId, tokenableType, keep)
  return { keptTokenId: keep ?? null }
}

/**
 * Delete expired tokens (cleanup)
 *
 * @example
 * import { deleteExpiredTokens } from '@stacksjs/auth'
 * const count = await deleteExpiredTokens()
 */
export async function deleteExpiredTokens(): Promise<number> {
  const { isPostgres, isMysql, boolFalse, param } = tokenSql()
  const cutoff = appNow()
  return db.transaction(async (trx) => {
    let deleted = 0
    let cursor: number | string | bigint | undefined
    while (true) {
      // Refresh grants have an independent lifetime and still need the
      // expired access row's owner/client/scopes to perform their exchange.
      // Discover candidates without locks. MySQL otherwise locks even the
      // refreshable rows scanned and rejected by NOT EXISTS.
      const rows = await trx.unsafe(`
        SELECT t.id FROM oauth_access_tokens t
        WHERE t.expires_at <= ${cutoff}
        ${cursor === undefined ? '' : `AND t.id > ${param(1)}`}
        AND NOT EXISTS (
          SELECT 1 FROM oauth_refresh_tokens r
          WHERE r.access_token_id = t.id AND r.revoked = ${boolFalse}
          AND (r.expires_at IS NULL OR r.expires_at > ${cutoff})
        )
        ORDER BY t.id LIMIT 500
      `, cursor === undefined ? [] : [cursor]) as unknown as Array<{ id: number | string | bigint }>
      if (rows.length === 0) return deleted
      cursor = rows[rows.length - 1]!.id
      const candidates = rows.map(row => row.id)
      const candidateParams = candidates.map((_, index) => param(index + 1)).join(', ')
      const lock = isPostgres || isMysql ? ' FOR UPDATE' : ''
      // Recheck current rows after any competing cleanup/rotation completes.
      // Explicit primary-key probes keep retained accounts out of the lock set.
      const locked = await trx.unsafe(`
        SELECT id FROM oauth_access_tokens
        WHERE id IN (${candidateParams}) AND expires_at <= ${cutoff}
        ORDER BY id${lock}
      `, candidates) as unknown as Array<{ id: number | string | bigint }>
      if (locked.length === 0) continue
      const refreshable = await trx.unsafe(`
        SELECT access_token_id FROM oauth_refresh_tokens
        WHERE access_token_id IN (${candidateParams}) AND revoked = ${boolFalse}
        AND (expires_at IS NULL OR expires_at > ${cutoff})${lock}
      `, candidates) as unknown as Array<{ access_token_id: number | string | bigint }>
      const retained = new Set(refreshable.map(row => String(row.access_token_id)))
      const ids = locked.filter(row => !retained.has(String(row.id))).map(row => row.id)
      if (ids.length === 0) continue
      const placeholders = ids.map((_, index) => param(index + 1)).join(', ')
      markContextWrote()
      await trx.unsafe(`DELETE FROM oauth_refresh_tokens WHERE access_token_id IN (${placeholders})`, ids)
      const result = await trx.unsafe(`DELETE FROM oauth_access_tokens WHERE id IN (${placeholders})`, ids)
      const count = mutationCount(result)
      if (count !== ids.length)
        throw new HttpError(500, 'Expired token pairs could not be pruned.')
      deleted += count
    }
  }, { retries: 2, sqlStates: ['40001', '40P01'] })
}

/**
 * Delete revoked tokens older than specified days
 *
 * @example
 * import { deleteRevokedTokens } from '@stacksjs/auth'
 * const count = await deleteRevokedTokens(30) // older than 30 days
 */
export async function deleteRevokedTokens(daysOld: number = 7): Promise<number> {
  const { boolTrue, param } = tokenSql()
  const cutoffDate = new Date()
  cutoffDate.setDate(cutoffDate.getDate() - daysOld)

  return db.transaction(async (trx) => {
    // The auth schema intentionally has no cascading foreign key. Delete both
    // halves in one transaction so a rejected access-token delete cannot leave
    // a partial cleanup with its refresh rows already gone.
    await trx.unsafe(`
      DELETE FROM oauth_refresh_tokens
      WHERE access_token_id IN (
        SELECT id FROM oauth_access_tokens WHERE revoked = ${boolTrue} AND updated_at < ${param(1)}
      )
    `, [sqlDateTime(cutoffDate)])
    markContextWrote()

    const result = await trx.unsafe(`
      DELETE FROM oauth_access_tokens
      WHERE revoked = ${boolTrue} AND updated_at < ${param(1)}
    `, [sqlDateTime(cutoffDate)])

    return mutationCount(result)
  }, { retries: 2, sqlStates: ['40001', '40P01'] })
}

// ============================================================================
// OAUTH CLIENT FUNCTIONS
// ============================================================================

/**
 * Get all OAuth clients for a user
 *
 * @example
 * import { clients } from '@stacksjs/auth'
 * const userClients = await clients(user.id)
 */
export async function clients(userId: number): Promise<OAuthClient[]> {
  const { boolFalse, param } = tokenSql()
  const rows = await db.unsafe(`
    SELECT id, name, secret, provider, redirect, personal_access_client,
      password_client, revoked, created_at, updated_at
    FROM oauth_clients
    WHERE user_id = ${param(1)} AND revoked = ${boolFalse}
    ORDER BY created_at DESC
  `, [userId])

  return (rows as unknown as OAuthClientRow[]).map(mapToOAuthClient)
}

/**
 * Get a specific OAuth client by ID
 *
 * @example
 * import { findClient } from '@stacksjs/auth'
 * const client = await findClient(1)
 */
export async function findClient(clientId: number): Promise<OAuthClient | null> {
  const { param } = tokenSql()
  const rows = await db.unsafe(`
    SELECT id, name, secret, provider, redirect, personal_access_client,
      password_client, revoked, created_at, updated_at
    FROM oauth_clients WHERE id = ${param(1)} LIMIT 1
  `, [clientId])

  // An oauth_clients row, not a token row.
  const row = (rows as unknown as OAuthClientRow[])[0]
  return row ? mapToOAuthClient(row) : null
}

/**
 * Create a new OAuth client
 *
 * @example
 * import { createClient } from '@stacksjs/auth'
 * const client = await createClient({
 *   name: 'My App',
 *   redirect: 'https://myapp.com/callback'
 * })
 */
export async function createClient(options: CreateClientOptions): Promise<CreateClientResult> {
  // 32 bytes -> 64 hex chars (256 bits), safely under bcrypt's 72-byte truncation limit.
  const secret = generateSecureToken(32)
  const hashedSecret = await makeHash(secret, { algorithm: 'bcrypt' })

  // The configured connection owns SQL rendering. DB_CONNECTION can be
  // absent or stale when an application's database config selects a driver.
  // Read our own insert on the primary even outside a request context (CLI).
  // A failed read-back must not leave a client whose secret was never delivered.
  const createdClient = await db.transaction(async (trx) => {
    await trx.insertInto('oauth_clients').values({
      user_id: options.userId ?? null,
      name: options.name,
      secret: hashedSecret,
      provider: options.provider ?? 'local',
      redirect: options.redirect,
      personal_access_client: !!options.personalAccessClient,
      password_client: !!options.passwordClient,
      revoked: false,
      created_at: sqlDateTime(),
    }).execute()

    const inserted = await trx.selectFrom('oauth_clients')
      .where('secret', '=', hashedSecret)
      .executeTakeFirst()
    if (!inserted)
      throw new HttpError(500, 'Failed to read back the OAuth client that was just created.')

    return inserted as unknown as OAuthClientRow
  })
  markContextWrote()

  return {
    client: mapToOAuthClient(createdClient),
    plainTextSecret: secret,
  }
}

/**
 * Revoke an OAuth client
 *
 * @example
 * import { revokeClient } from '@stacksjs/auth'
 * await revokeClient(1)
 */
export async function revokeClient(clientId: number): Promise<void> {
  // The whole cascade, not just the client's flag: see revokeOAuthClient.
  // Imported lazily, as the registration module is the heavier of the two.
  const { revokeOAuthClient } = await import('./oauth-client-registration')
  await revokeOAuthClient(clientId)
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

export function parseScopes(scopes: string | string[] | null | undefined): TokenScopes {
  if (!scopes) return []
  if (Array.isArray(scopes)) return scopes as TokenScopes
  try {
    const parsed = JSON.parse(scopes)
    return Array.isArray(parsed) ? parsed as TokenScopes : []
  }
  catch {
    return []
  }
}

/**
 * Maps a raw database row to an OAuthClient object.
 */
function mapToOAuthClient(row: OAuthClientRow): OAuthClient {
  return {
    id: row.id,
    name: row.name,
    secret: row.secret,
    provider: row.provider,
    redirect: row.redirect,
    personalAccessClient: Boolean(row.personal_access_client),
    passwordClient: Boolean(row.password_client),
    revoked: Boolean(row.revoked),
    createdAt: tokenDate(row.created_at),
    updatedAt: row.updated_at == null ? null : tokenDate(row.updated_at),
  }
}
