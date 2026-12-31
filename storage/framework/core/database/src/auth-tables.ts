/**
 * Auth Tables Migration
 *
 * Creates the authentication-related tables:
 * - auth_browser_sessions (database-backed browser credentials)
 * - oauth_clients
 * - oauth_grants
 * - oauth_auth_codes
 * - oauth_access_tokens
 * - oauth_refresh_tokens
 * - password_resets
 * - email_verifications
 * - oauth_flows (social sign-in state and session handoffs)
 *
 * Pre stacksjs/stacks#1915 D-3, every CREATE TABLE was duplicated three
 * times — once per dialect — and ~200 lines of copy-pasted SQL diverged
 * subtly across drivers (NULL modifiers, boolean defaults, primary-key
 * syntax). Each table is now declared once with the dialect-specific
 * bits sourced from {@link sqlHelpers}; everything else is identical
 * across drivers.
 */

import { randomBytes } from 'node:crypto'
import { log } from '@stacksjs/logging'
import { makeHash } from '@stacksjs/security'
import { db } from './utils'
import { sqlHelpers } from './sql-helpers'
import { sealTwoFactorSecrets } from './two-factor-secrets'
import { indexSqlForDialect, isDuplicateColumnError, isDuplicateIndexError, resolvedDatabaseDriver } from './dialect'
import { APP_CLAIMABLE_AUTH_TABLES, appOwnedAuthTables } from './app-owned-tables'
import { tableExists, tableHasColumn } from './table-exists'

// Kept in a module of their own so the request-time entry can carry them: the
// framework's API keys ask the same question while handling a request.
export { APP_CLAIMABLE_AUTH_TABLES, appModelsForTable, appOwnedAuthTables } from './app-owned-tables'

type SqlHelpers = ReturnType<typeof sqlHelpers>

/**
 * Every table {@link migrateAuthTables} creates. The auth layer owns these: their
 * schema is whatever that function declares, created before the model
 * migrations run and repaired by it on every migrate.
 *
 * So the migration generator must never emit DDL for them, even when a model
 * maps one (`PersonalAccessToken` over `oauth_access_tokens`). A model's
 * attributes describe the columns it reads, not the table: an app whose
 * snapshot predated that model was handed a `create-oauth_access_tokens-table`
 * built from the model alone, without `user_id` or `oauth_client_id`, and where
 * that ran first the auth layer's CREATE IF NOT EXISTS became a no-op and its
 * backfill failed with "no such column: user_id".
 *
 * Kept in step with the CREATE statements below by
 * `tests/auth-owned-tables.test.ts`.
 */
export const AUTH_TABLES: readonly string[] = [
  'auth_browser_sessions',
  'oauth_clients',
  'oauth_grants',
  'oauth_auth_codes',
  'oauth_authorization_requests',
  'oauth_access_tokens',
  'oauth_refresh_tokens',
  'password_resets',
  'email_verifications',
  'passkeys',
  'webauthn_challenges',
  'passkey_ceremonies',
  'two_factor_challenges',
  'two_factor_pending_secrets',
  'two_factor_recovery_codes',
  'oauth_flows',
  'api_keys',
  'security_events',
  'password_histories',
]

/**
 * Whether the framework should leave `table` alone, and why.
 *
 * Either an app model owns it ({@link appOwnedAuthTables}), or the table
 * already exists without one of the framework's marking columns, which is an app's
 * table whatever declares it now: altering or indexing it as the framework's
 * would fail, and failing would take the rest of the auth migration with it.
 *
 * The model wins over the live table. A table that still has the framework's
 * full shape (an app that used the framework's keys, then modelled its own
 * `api_keys`) is the app's once its model says so: the app's migrations now
 * describe it, so the framework neither alters nor indexes it, and the
 * framework's key functions refuse it (`ApiKeysTableClashError` in
 * @stacksjs/auth) rather than reading rows the app's model is about to reshape.
 */
export async function appOwnedTableReason(table: string, appOwned: Map<string, string>): Promise<string | null> {
  const model = appOwned.get(table)
  if (model)
    return `${table} belongs to the app model ${model}, so the framework neither creates nor alters it`

  const markers = APP_CLAIMABLE_AUTH_TABLES[table]
  if (!markers || !await tableExists(table))
    return null

  for (const marker of markers) {
    if (!await tableHasColumn(table, marker))
      return `${table} already exists without ${marker}, so it is the app's table and the framework leaves it alone`
  }

  return null
}

/**
 * Every claimable auth table the framework leaves to the app, with why
 * ({@link appOwnedTableReason}).
 *
 * For the framework's passes over its own tables after `migrateAuthTables`:
 * the datetime type and UTC default repairs (`datetime-columns.ts`,
 * `utc-defaults.ts`) list `api_keys` as the framework's, and must skip it when
 * it is the app's, as `migrateAuthTables` does. `userRoot` points the model
 * check at a models directory other than the app's `app/Models`.
 */
export async function appOwnedAuthTableReasons(options: { userRoot?: string } = {}): Promise<Map<string, string>> {
  const appOwned = appOwnedAuthTables(options)
  const reasons = new Map<string, string>()

  for (const table of Object.keys(APP_CLAIMABLE_AUTH_TABLES)) {
    const reason = await appOwnedTableReason(table, appOwned)
    if (reason)
      reasons.set(table, reason)
  }

  return reasons
}

/**
 * Defensive ALTER guaranteeing `users.email_verified_at` — the column
 * `verifyEmail()` writes and the `verified` middleware reads, but which
 * no generated users migration ever creates (stacksjs/stacks#1948).
 * Pure builder so tests can assert per-dialect DDL without a live DB.
 */
export function usersEmailVerifiedAtSql(sql: SqlHelpers): string {
  return `ALTER TABLE users ADD COLUMN email_verified_at ${sql.nullableTimestamp}`
}

/**
 * Defensive ALTER guaranteeing `users.password_changed_at` — the column
 * `resetPassword()` stamps and the token-validation paths read to bind a
 * token's validity to the user's credential state (stacksjs/stacks#1957,
 * a #1947 follow-up). No generated users migration creates it, so the
 * same pure-builder + try/catch-swallow pattern as
 * {@link usersEmailVerifiedAtSql} guarantees it from both schema paths.
 */
export function usersPasswordChangedAtSql(sql: SqlHelpers): string {
  return `ALTER TABLE users ADD COLUMN password_changed_at ${sql.nullableTimestamp}`
}

/**
 * Defensive ALTER guaranteeing `users.last_login_at`, stamped on every
 * successful sign-in so an access review can show when each account was
 * last used (stacksjs/stacks#3606). Same pure-builder + try/catch-swallow
 * pattern as {@link usersPasswordChangedAtSql}.
 */
export function usersLastLoginAtSql(sql: SqlHelpers): string {
  return `ALTER TABLE users ADD COLUMN last_login_at ${sql.nullableTimestamp}`
}

/**
 * Defensive ALTER guaranteeing `users.disabled_at`: when the account was
 * disabled, or null while it may sign in (stacksjs/stacks#3605). Same
 * pure-builder + try/catch-swallow pattern as {@link usersLastLoginAtSql}.
 */
export function usersDisabledAtSql(sql: SqlHelpers): string {
  return `ALTER TABLE users ADD COLUMN disabled_at ${sql.nullableTimestamp}`
}

/**
 * Defensive ALTER guaranteeing `users.password_change_required_at`: when the
 * account was told to choose a new password, or null while it need not. Same
 * pure-builder + try/catch-swallow pattern as {@link usersLastLoginAtSql}.
 */
export function usersPasswordChangeRequiredAtSql(sql: SqlHelpers): string {
  return `ALTER TABLE users ADD COLUMN password_change_required_at ${sql.nullableTimestamp}`
}

/**
 * Defensive ALTER guaranteeing `users.two_factor_secret` and
 * `users.two_factor_enabled` — storage/framework/core/auth/src/
 * authenticator.ts's TOTP helpers (generateTwoFactorSecret,
 * verifyTwoFactorCode) have existed since early in the framework's
 * history, but nothing ever created the columns a caller would persist
 * them to, or the `passkeys`/`webauthn_challenges` tables
 * storage/framework/core/auth/src/passkey.ts's WebAuthn helpers
 * unconditionally query against — every passkey/2FA call site was
 * dead code pointed at tables that never existed on any install,
 * `buddy new` included. Same defensive ALTER + swallow pattern as
 * {@link usersEmailVerifiedAtSql}.
 */
export function usersTwoFactorColumnsSql(sql: SqlHelpers): string[] {
  return [
    `ALTER TABLE users ADD COLUMN two_factor_secret VARCHAR(255)`,
    `ALTER TABLE users ADD COLUMN two_factor_enabled BOOLEAN NOT NULL DEFAULT ${sql.boolFalse}`,
    // TOTP replay guard (stacksjs/stacks#1985): the last consumed time-step,
    // so a valid code can't be reused within its ~30s validity window. NULL =
    // never used (accepted on first verify). BIGINT for headroom on the
    // floor(unixSeconds / 30) counter.
    `ALTER TABLE users ADD COLUMN two_factor_last_used_step BIGINT`,
  ]
}

/**
 * Defensive ALTER guaranteeing `users.stripe_id` — the `billable`
 * model trait's methods (createStripeCustomer/createOrGetStripeUser,
 * used by `user.checkout(...)`) read and write this column
 * unconditionally, but it's runtime-mixin-only (createBillableMethods
 * in orm/define-model.ts, gated behind `traits.billable`): nothing in
 * migration codegen ever creates the column itself, on any model, with
 * or without the trait enabled. Every Stripe checkout call site was
 * dead code pointed at a column that never existed, `buddy new`
 * included — same shape as the passkeys/two_factor gap above (see
 * stacksjs/status#1 Phase 9).
 */
export function usersStripeIdSql(): string {
  return `ALTER TABLE users ADD COLUMN stripe_id VARCHAR(255)`
}

/**
 * Authorization-server registration policy stored on provider clients.
 *
 * Nullable upgrades preserve legacy personal/password clients. Provider
 * registration requires the complete set and treats a partial row as invalid.
 */
export function oauthClientProviderColumnsSql(): string[] {
  return [
    `ALTER TABLE oauth_clients ADD COLUMN client_type VARCHAR(20)`,
    `ALTER TABLE oauth_clients ADD COLUMN redirect_uris TEXT`,
    `ALTER TABLE oauth_clients ADD COLUMN grant_types TEXT`,
    `ALTER TABLE oauth_clients ADD COLUMN token_endpoint_auth_method VARCHAR(32)`,
    `ALTER TABLE oauth_clients ADD COLUMN allowed_scopes TEXT`,
    `ALTER TABLE oauth_clients ADD COLUMN allowed_resources TEXT`,
  ]
}

/**
 * The polymorphic owner columns on `oauth_access_tokens`.
 *
 * A token used to belong to a user and only a user: the table's owner column
 * was `user_id NOT NULL`, so `Author` - which declares `useAuth` exactly as
 * `User` does - could not hold one. Sanctum's shape is a `tokenable_type` /
 * `tokenable_id` pair, and that is what every read and write now uses.
 *
 * `tokenable_type` holds the owner's TABLE name (`users`, `authors`), matching
 * what the framework's other polymorphic traits already write
 * (`taggable_type: tableName`) rather than introducing a second convention.
 *
 * Nullable here and backfilled by {@link oauthAccessTokenTokenableBackfillSql},
 * because an ADD COLUMN cannot be NOT NULL on a table that already has rows.
 * A fresh install gets them NOT NULL from the CREATE.
 *
 * Same pure-builder + try/catch-swallow pattern as the device columns above:
 * no generated migration creates this table, so both schema paths have to be
 * able to add to it idempotently.
 */
export function oauthAccessTokenTokenableColumnsSql(): string[] {
  return [
    `ALTER TABLE oauth_access_tokens ADD COLUMN tokenable_type VARCHAR(255)`,
    `ALTER TABLE oauth_access_tokens ADD COLUMN tokenable_id INTEGER`,
  ]
}

/**
 * Give every pre-existing token an owner in the new columns.
 *
 * Every row that predates the pair belonged to a user by construction - there
 * was no other option - so `user_id` is exactly the tokenable id, and the type
 * is the users table. Guarded on `tokenable_id IS NULL` so it is safe to run on
 * every boot, and so it never overwrites a row a newer write already owns.
 *
 * Runs before the reads switch over: a token whose owner columns were empty
 * would otherwise stop authenticating the moment this ships.
 */
export function oauthAccessTokenTokenableBackfillSql(usersTable: string = 'users'): string[] {
  return [
    `UPDATE oauth_access_tokens SET tokenable_type = '${usersTable}', tokenable_id = user_id WHERE tokenable_id IS NULL`,
  ]
}

/**
 * Defensive ALTERs guaranteeing the device columns on
 * `oauth_access_tokens` - `user_agent` and `ip_address`.
 *
 * They exist for one feature and it cannot be built without them: **a list of
 * your own sessions that you can revoke.** Without something to recognise a row
 * by, that page is a column of identical timestamps and "revoke" is guesswork,
 * so the page nobody can act on is the page nobody builds - which is why
 * "somebody is signed in as me on a laptop I sold" has no answer in most
 * self-hosted software.
 *
 * Nullable, and populated only by callers that have a request to read them
 * from. A token minted by a script has no user agent and no meaningful address,
 * and inventing one would make the list less trustworthy rather than more.
 *
 * Same pure-builder + try/catch-swallow pattern as the `users` guarantees
 * above, for the same reason: no generated migration creates this table, so
 * both schema paths have to be able to add to it idempotently.
 */
export function oauthAccessTokenDeviceColumnsSql(): string[] {
  return [
    `ALTER TABLE oauth_access_tokens ADD COLUMN user_agent VARCHAR(255)`,
    `ALTER TABLE oauth_access_tokens ADD COLUMN ip_address VARCHAR(45)`,
  ]
}

/**
 * Nullable delegation metadata for OAuth-provider access tokens.
 *
 * Personal access tokens deliberately leave every column null. A provider
 * token fills all four from the immutable consent grant, which lets resource
 * authorization distinguish delegated access from a first-party session
 * without overloading token scopes or the polymorphic owner columns.
 */
export function oauthAccessTokenDelegationColumnsSql(): string[] {
  return [
    `ALTER TABLE oauth_access_tokens ADD COLUMN oauth_grant_id VARCHAR(32)`,
    `ALTER TABLE oauth_access_tokens ADD COLUMN resources TEXT`,
    `ALTER TABLE oauth_access_tokens ADD COLUMN audiences TEXT`,
    `ALTER TABLE oauth_access_tokens ADD COLUMN workspace_id VARCHAR(255)`,
  ]
}

/** Nullable rotation-family metadata used only by delegated refresh tokens. */
export function oauthRefreshTokenDelegationColumnsSql(): string[] {
  return [
    `ALTER TABLE oauth_refresh_tokens ADD COLUMN family_id VARCHAR(64)`,
    `ALTER TABLE oauth_refresh_tokens ADD COLUMN parent_id BIGINT`,
  ]
}

/**
 * `oauth_refresh_tokens.session_started_at`: when the person signed in.
 *
 * Every refresh issues a new refresh token, and each new row carries the
 * start of the session over, so `auth.sessionLifetime` can end the session a
 * fixed time after sign-in however often it is refreshed
 * (stacksjs/stacks#3602). Null on rows written before the column existed;
 * such a session counts from its next refresh.
 */
export function oauthRefreshTokenSessionStartSql(sql: SqlHelpers): string {
  return `ALTER TABLE oauth_refresh_tokens ADD COLUMN session_started_at ${sql.nullableTimestamp}`
}

/**
 * Defensive ALTER guaranteeing `password_resets.expires_at`.
 *
 * `createResetToken` in `core/auth/src/password/reset.ts` has always written
 * this column on insert, and the CREATE here never declared it, so on any
 * install whose table came from this migrator "forgot my password" failed with
 * `table password_resets has no column named expires_at`. It went unnoticed
 * because the tests that cover the reset flow hand-rolled their own
 * `password_resets` DDL and invented the column the migrator was missing.
 *
 * The read path deliberately tolerates its absence (see `isWithinExpiry`,
 * which falls back to `created_at` plus the configured expiry), so adding it
 * changes no behaviour for rows already written.
 */
export function passwordResetsExpiresAtSql(): string[] {
  return [
    `ALTER TABLE password_resets ADD COLUMN expires_at TIMESTAMP`,
  ]
}

/** `passkeys.name`: what the account holder calls a passkey, shown on their security page. */
export function passkeysNameSql(): string {
  return `ALTER TABLE passkeys ADD COLUMN name VARCHAR(100)`
}

/**
 * Runs every `users` guarantee-column ALTER (email_verified_at,
 * password_changed_at, last_login_at, disabled_at,
 * password_change_required_at, two_factor_secret,
 * two_factor_enabled, stripe_id), each independently try/catch-swallowed so one
 * already-existing column (or a not-yet-existing `users` table) never
 * skips the others. The schema-diff guard mirrors this set in
 * `managed-columns.ts` (`USERS_GUARANTEED_COLUMNS`) so the differ never
 * proposes dropping them (stacksjs/stacks#2075) — keep the two in sync. Exported so `buddy migrate`/`migrate:fresh` can
 * call it a second time after the numbered model migrations run — see
 * the call site in {@link migrateAuthTables} for why a single call
 * isn't enough.
 */
export async function ensureUsersAuthColumns(sql: SqlHelpers, options: { verbose?: boolean } = {}): Promise<void> {
  const alters = [
    usersEmailVerifiedAtSql(sql),
    usersPasswordChangedAtSql(sql),
    usersLastLoginAtSql(sql),
    usersDisabledAtSql(sql),
    usersPasswordChangeRequiredAtSql(sql),
    ...usersTwoFactorColumnsSql(sql),
    usersStripeIdSql(),
  ]

  for (const alterSql of alters) {
    try {
      await db.unsafe(alterSql).execute()
    }
    catch {
      // Column already exists (or users table missing) — safe to ignore
      if (options.verbose) log.debug(`[auth-tables] Skipped (already applied or users missing): ${alterSql}`)
    }
  }

  try {
    await db.unsafe(indexSqlForDialect(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_stripe_id ON users(stripe_id)`, resolvedDatabaseDriver())).execute()
  }
  catch {
    if (options.verbose) log.debug(`[auth-tables] Skipped users.stripe_id unique index (already applied or users missing)`)
  }

  // TOTP secrets stored before they were sealed at rest (stacksjs/stacks#3598),
  // for the accounts nobody signs in to. Without an app key they keep working
  // as they are and sealTwoFactorSecrets() says so.
  try {
    const twoFactor = await sealTwoFactorSecrets()
    if (twoFactor.sealed > 0)
      log.info(`[auth] Sealed ${twoFactor.sealed} two-factor secret(s) at rest.`)
  }
  catch (error) {
    log.error(`[auth] Two-factor secrets could not be sealed: ${(error as Error).message}`)
  }
}

/**
 * Create all authentication tables
 *
 * A claimable table an app owns ({@link APP_CLAIMABLE_AUTH_TABLES}) is left
 * to the app's own migration: not created, altered or indexed here.
 * `userModelsRoot` points the ownership check at a models directory other than
 * the app's `app/Models`.
 */
export async function migrateAuthTables(options: { verbose?: boolean, userModelsRoot?: string } = {}): Promise<{ success: boolean, error?: string }> {
  const dbDriver = resolvedDatabaseDriver()
  const sql = sqlHelpers(dbDriver)
  const { isPostgres, boolTrue, now, pkColumn, nullableTimestamp, datetime, utcNow } = sql

  if (options.verbose) {
    log.info(`Creating auth tables for ${dbDriver}...`)
  }

  try {
    if (options.verbose) log.info('Creating auth_browser_sessions table...')
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS auth_browser_sessions (
        id VARCHAR(255) PRIMARY KEY,
        user_id ${sql.bigInteger} NOT NULL,
        ip_address TEXT,
        user_agent TEXT,
        payload TEXT NOT NULL,
        last_activity BIGINT NOT NULL,
        expires_at ${datetime} NOT NULL
      )
    `).execute()

    for (const statement of [
      'CREATE INDEX IF NOT EXISTS idx_auth_browser_sessions_user_id ON auth_browser_sessions(user_id)',
      'CREATE INDEX IF NOT EXISTS idx_auth_browser_sessions_expires_at ON auth_browser_sessions(expires_at)',
    ]) {
      try { await db.unsafe(indexSqlForDialect(statement, dbDriver)).execute() }
      catch (error) { if (!isDuplicateIndexError(error)) throw error }
    }

    if (options.verbose) log.info('Creating oauth_clients table...')
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS oauth_clients (
        ${pkColumn},
        user_id BIGINT,
        name VARCHAR(255) NOT NULL,
        secret VARCHAR(100),
        provider VARCHAR(255),
        redirect VARCHAR(2000) NOT NULL,
        client_type VARCHAR(20),
        redirect_uris TEXT,
        grant_types TEXT,
        token_endpoint_auth_method VARCHAR(32),
        allowed_scopes TEXT,
        allowed_resources TEXT,
        personal_access_client BOOLEAN NOT NULL DEFAULT ${sql.boolFalse},
        password_client BOOLEAN NOT NULL DEFAULT ${sql.boolFalse},
        revoked BOOLEAN NOT NULL DEFAULT ${sql.boolFalse},
        created_at ${datetime} DEFAULT ${utcNow},
        updated_at ${nullableTimestamp}
      )
    `).execute()

    // Older clients did not carry ownership. Keep those rows ownerless;
    // adding a nullable column must not rewrite their secrets or provider.
    try {
      await db.unsafe('ALTER TABLE oauth_clients ADD COLUMN user_id BIGINT').execute()
    }
    catch (error) {
      if (!isDuplicateColumnError(error)) throw error
    }

    for (const alterSql of oauthClientProviderColumnsSql()) {
      try {
        await db.unsafe(alterSql).execute()
      }
      catch (error) {
        if (!isDuplicateColumnError(error)) throw error
      }
    }

    if (options.verbose) log.info('Creating oauth_grants table...')
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS oauth_grants (
        id VARCHAR(32) PRIMARY KEY,
        client_id BIGINT NOT NULL,
        subject_type VARCHAR(255) NOT NULL,
        subject_id BIGINT NOT NULL,
        scopes TEXT NOT NULL,
        resources TEXT NOT NULL,
        audiences TEXT NOT NULL,
        workspace_id VARCHAR(255),
        revoked_at ${nullableTimestamp},
        created_at ${datetime} DEFAULT ${utcNow},
        updated_at ${nullableTimestamp}
      )
    `).execute()

    try {
      await db.unsafe(indexSqlForDialect(
        'CREATE INDEX IF NOT EXISTS idx_oauth_grants_subject ON oauth_grants(client_id, subject_type, subject_id)',
        dbDriver,
      )).execute()
    }
    catch (error) {
      if (!isDuplicateIndexError(error)) throw error
    }

    if (options.verbose) log.info('Creating oauth_auth_codes table...')
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS oauth_auth_codes (
        code_hash VARCHAR(64) PRIMARY KEY,
        grant_id VARCHAR(32) NOT NULL,
        client_id BIGINT NOT NULL,
        subject_type VARCHAR(255) NOT NULL,
        subject_id BIGINT NOT NULL,
        redirect_uri VARCHAR(2000) NOT NULL,
        scopes TEXT NOT NULL,
        resources TEXT NOT NULL,
        audiences TEXT NOT NULL,
        workspace_id VARCHAR(255),
        code_challenge VARCHAR(43) NOT NULL,
        code_challenge_method VARCHAR(10) NOT NULL,
        expires_at ${datetime} NOT NULL,
        consumed_at ${nullableTimestamp},
        created_at ${datetime} DEFAULT ${utcNow}
      )
    `).execute()

    // The provider routes were still disabled when oauth_auth_codes first
    // shipped, so existing installations have no legitimate rows to backfill.
    // Keep the upgrade nullable and fail closed when redemption sees NULL.
    try {
      await db.unsafe('ALTER TABLE oauth_auth_codes ADD COLUMN grant_id VARCHAR(32)').execute()
    }
    catch (error) {
      if (!isDuplicateColumnError(error)) throw error
    }

    for (const statement of [
      'CREATE INDEX IF NOT EXISTS idx_oauth_auth_codes_client_id ON oauth_auth_codes(client_id)',
      'CREATE INDEX IF NOT EXISTS idx_oauth_auth_codes_grant_id ON oauth_auth_codes(grant_id)',
      'CREATE INDEX IF NOT EXISTS idx_oauth_auth_codes_expires_at ON oauth_auth_codes(expires_at)',
    ]) {
      try {
        await db.unsafe(indexSqlForDialect(statement, dbDriver)).execute()
      }
      catch (error) {
        if (!isDuplicateIndexError(error)) throw error
      }
    }

    if (options.verbose) log.info('Creating oauth_authorization_requests table...')
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS oauth_authorization_requests (
        request_hash VARCHAR(64) PRIMARY KEY,
        browser_session_hash VARCHAR(64) NOT NULL,
        client_id BIGINT NOT NULL,
        client_type VARCHAR(20) NOT NULL,
        redirect_uri VARCHAR(2000) NOT NULL,
        scopes TEXT NOT NULL,
        resources TEXT NOT NULL,
        audiences TEXT NOT NULL,
        workspace_id VARCHAR(255),
        workspace_bound BOOLEAN NOT NULL DEFAULT ${sql.boolFalse},
        state TEXT,
        code_challenge VARCHAR(43) NOT NULL,
        code_challenge_method VARCHAR(10) NOT NULL,
        expires_at ${datetime} NOT NULL,
        consumed_at ${nullableTimestamp},
        created_at ${datetime} DEFAULT ${utcNow}
      )
    `).execute()

    for (const statement of [
      'ALTER TABLE oauth_authorization_requests ADD COLUMN workspace_id VARCHAR(255)',
      `ALTER TABLE oauth_authorization_requests ADD COLUMN workspace_bound BOOLEAN NOT NULL DEFAULT ${sql.boolFalse}`,
    ]) {
      try {
        await db.unsafe(statement).execute()
      }
      catch (error) {
        if (!isDuplicateColumnError(error)) throw error
      }
    }

    for (const statement of [
      'CREATE INDEX IF NOT EXISTS idx_oauth_authorization_requests_client_id ON oauth_authorization_requests(client_id)',
      'CREATE INDEX IF NOT EXISTS idx_oauth_authorization_requests_expires_at ON oauth_authorization_requests(expires_at)',
    ]) {
      try {
        await db.unsafe(indexSqlForDialect(statement, dbDriver)).execute()
      }
      catch (error) {
        if (!isDuplicateIndexError(error)) throw error
      }
    }

    if (options.verbose) log.info('Creating oauth_access_tokens table...')
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS oauth_access_tokens (
        ${pkColumn},
        -- The owner, polymorphically: users, authors, any table whose model
        -- declares useAuth. Before this pair, the owner was user_id and a token
        -- could belong to nothing else.
        tokenable_type VARCHAR(255) NOT NULL,
        tokenable_id INTEGER NOT NULL,
        -- Legacy, and deliberately still here. An install that predates the
        -- pair has this column NOT NULL, so an INSERT that omitted it would
        -- fail there - and one INSERT that works on every install is worth more
        -- than a column removed early. It is written as a copy of tokenable_id
        -- and read by nothing; it can go once no install predates the pair.
        user_id INTEGER,
        oauth_client_id INTEGER NOT NULL,
        token TEXT NOT NULL,
        name VARCHAR(255),
        scopes TEXT,
        oauth_grant_id VARCHAR(32),
        resources TEXT,
        audiences TEXT,
        workspace_id VARCHAR(255),
        revoked BOOLEAN NOT NULL DEFAULT ${sql.boolFalse},
        expires_at ${nullableTimestamp},
        -- What the browser called itself and where it came from, so a person
        -- can recognise their own sessions well enough to revoke one. Null for
        -- a token minted by a script, which has neither.
        user_agent VARCHAR(255),
        ip_address VARCHAR(45),
        created_at ${datetime} DEFAULT ${utcNow},
        updated_at ${nullableTimestamp}
      )
    `).execute()

    // Some MySQL setups need a key length on TEXT-column indexes (e.g.
    // `token(255)`); Postgres + SQLite don't. Try the prefixed form
    // first, fall back to the unprefixed form.
    await createTokenIndex('idx_oauth_access_tokens_token', 'oauth_access_tokens', 'token')

    // The device columns, for installs whose table predates them. New installs
    // get them from the CREATE above; both paths have to end in the same
    // schema, and the ALTER is the only one that can run twice.
    for (const alterSql of oauthAccessTokenDeviceColumnsSql()) {
      try {
        await db.unsafe(alterSql).execute()
      }
      catch {
        if (options.verbose) log.debug(`[auth-tables] Skipped (already applied): ${alterSql}`)
      }
    }

    // Delegated OAuth tokens bind to an immutable grant and its authorization
    // context. Existing personal tokens remain valid with null metadata.
    for (const alterSql of oauthAccessTokenDelegationColumnsSql()) {
      try {
        await db.unsafe(alterSql).execute()
      }
      catch (error) {
        if (!isDuplicateColumnError(error)) throw error
      }
    }

    // The polymorphic owner pair, then the backfill that gives every existing
    // token an owner in it. Order matters and the backfill is not optional: the
    // reads switched to these columns, so a row left with an empty
    // `tokenable_id` stops authenticating.
    for (const alterSql of oauthAccessTokenTokenableColumnsSql()) {
      try {
        await db.unsafe(alterSql).execute()
      }
      catch {
        if (options.verbose) log.debug(`[auth-tables] Skipped (already applied): ${alterSql}`)
      }
    }

    for (const backfillSql of oauthAccessTokenTokenableBackfillSql()) {
      // Every supported schema retains user_id. A failed upgrade must not
      // strand existing tokens with null owners and still report success.
      await db.unsafe(backfillSql).execute()
    }

    if (options.verbose) log.info('Creating oauth_refresh_tokens table...')
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
        ${pkColumn},
        access_token_id INTEGER NOT NULL,
        token TEXT NOT NULL,
        family_id VARCHAR(64),
        parent_id BIGINT,
        revoked BOOLEAN NOT NULL DEFAULT ${sql.boolFalse},
        expires_at ${nullableTimestamp},
        session_started_at ${nullableTimestamp},
        created_at ${datetime} DEFAULT ${utcNow}
      )
    `).execute()

    for (const alterSql of [...oauthRefreshTokenDelegationColumnsSql(), oauthRefreshTokenSessionStartSql(sql)]) {
      try {
        await db.unsafe(alterSql).execute()
      }
      catch (error) {
        if (!isDuplicateColumnError(error)) throw error
      }
    }

    await createTokenIndex('idx_oauth_refresh_tokens_token', 'oauth_refresh_tokens', 'token')

    // Logout/recovery lock an owner's access rows and update their refresh
    // pairs. Without these indexes MySQL scans and locks unrelated accounts,
    // so a bystander's transaction can block even a one-session logout.
    // Run after the legacy owner-column upgrade as well as on fresh installs.
    for (const statement of [
      'CREATE INDEX IF NOT EXISTS idx_oauth_access_tokens_owner ON oauth_access_tokens(tokenable_type, tokenable_id)',
      'CREATE INDEX IF NOT EXISTS idx_oauth_access_tokens_grant_id ON oauth_access_tokens(oauth_grant_id)',
      'CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_access_token_id ON oauth_refresh_tokens(access_token_id)',
      'CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_family_id ON oauth_refresh_tokens(family_id)',
    ]) {
      try { await db.unsafe(indexSqlForDialect(statement, dbDriver)).execute() }
      catch (error) { if (!isDuplicateIndexError(error)) throw error }
    }

    if (options.verbose) log.info('Creating password_resets table...')
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS password_resets (
        ${pkColumn},
        email VARCHAR(255) NOT NULL,
        token VARCHAR(255) NOT NULL,
        -- createResetToken writes this on every insert, so the table has to
        -- have it or requesting a reset throws. The read side (isWithinExpiry)
        -- still falls back to clock arithmetic against created_at, because
        -- rows written before the column existed have to keep verifying.
        expires_at ${nullableTimestamp},
        created_at ${datetime} DEFAULT ${utcNow}
      )
    `).execute()

    // For installs whose password_resets predates the column. Same
    // CREATE-plus-idempotent-ALTER pairing as the oauth device columns above,
    // and for the same reason: no generated migration creates this table, so
    // both schema paths have to end up somewhere identical.
    for (const alterSql of passwordResetsExpiresAtSql()) {
      try {
        await db.unsafe(alterSql).execute()
      }
      catch {
        if (options.verbose) log.debug(`[auth-tables] Skipped (already applied): ${alterSql}`)
      }
    }

    try {
      await db.unsafe(indexSqlForDialect(`CREATE UNIQUE INDEX IF NOT EXISTS idx_password_resets_email_unique ON password_resets(email)`, dbDriver)).execute()
    }
    catch (error) {
      // Only an existing index is a successful replay, not duplicate tokens.
      if (!isDuplicateIndexError(error)) throw error
    }

    // Digest credentials can be redeemed without an email address. Index the
    // credential lookup too; bcrypt recovery still looks up the unique email.
    try {
      await db.unsafe(indexSqlForDialect('CREATE INDEX IF NOT EXISTS idx_password_resets_token ON password_resets(token)', dbDriver)).execute()
    }
    catch (error) {
      if (!isDuplicateIndexError(error)) throw error
    }

    /*
     * `email_verifications` — the other half of the pair above, and it was
     * missing while `password_resets` was here.
     *
     * `core/auth/src/email-verification.ts` has been writing to this table
     * since it was written: `sendVerificationEmail` deletes and inserts,
     * `verifyEmail` selects. With nothing creating it, an application that
     * wires up the framework's own verification flow gets a 500 naming a
     * relation that does not exist, from code it did not write. The schema
     * matches what that file reads and writes, exactly.
     *
     * The token column holds a hash, never the token itself, so a database
     * copy is not a set of working verification links.
     */
    if (options.verbose) log.info('Creating email_verifications table...')
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS email_verifications (
        ${pkColumn},
        user_id INTEGER NOT NULL,
        token VARCHAR(255) NOT NULL,
        expires_at ${datetime} NOT NULL,
        created_at ${datetime} DEFAULT ${utcNow}
      )
    `).execute()

    try {
      // One outstanding verification per user is what the code assumes: the
      // send deletes by `user_id` before inserting, and the verify selects one
      // row by it.
      await db.unsafe(indexSqlForDialect(`CREATE UNIQUE INDEX IF NOT EXISTS idx_email_verifications_user_id_unique ON email_verifications(user_id)`, dbDriver)).execute()
    }
    catch (error) {
      if (!isDuplicateIndexError(error)) throw error
    }

    // `passkeys` — id is the WebAuthn credential ID itself (a
    // server-opaque string the authenticator generates), not an
    // auto-increment integer, so this table doesn't use `pkColumn`.
    // Schema matches storage/framework/core/auth/src/passkey.ts's
    // PasskeyAttribute interface exactly — that file has been querying
    // this table's columns since it was written, with nothing here to
    // create them until now.
    if (options.verbose) log.info('Creating passkeys table...')
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS passkeys (
        id VARCHAR(255) PRIMARY KEY,
        cred_public_key TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        webauthn_user_id VARCHAR(255) NOT NULL,
        counter INTEGER NOT NULL DEFAULT 0,
        credential_type VARCHAR(50),
        device_type VARCHAR(50),
        backup_eligible BOOLEAN NOT NULL DEFAULT ${sql.boolFalse},
        backup_status BOOLEAN NOT NULL DEFAULT ${sql.boolFalse},
        transports TEXT,
        name VARCHAR(100),
        created_at ${datetime} DEFAULT ${utcNow},
        last_used_at ${nullableTimestamp}
      )
    `).execute()

    // The label the account holder gave it ("Work laptop"), added after the
    // table first shipped, so existing installs gain it here.
    try {
      await db.unsafe(passkeysNameSql()).execute()
    }
    catch {
      // Column already exists
    }

    try {
      await db.unsafe(indexSqlForDialect(`CREATE INDEX IF NOT EXISTS idx_passkeys_user_id ON passkeys(user_id)`, dbDriver)).execute()
    }
    catch {
      // Index might already exist
    }

    // Anonymous discoverable sign-in needs its own per-browser ceremony, not a user/email slot.
    await db.unsafe(`CREATE TABLE IF NOT EXISTS passkey_ceremonies (
      id VARCHAR(64) PRIMARY KEY,
      user_id INTEGER,
      purpose VARCHAR(20) NOT NULL,
      challenge TEXT NOT NULL,
      origin VARCHAR(255) NOT NULL,
      expires_at ${datetime} NOT NULL
    )`).execute()

    try {
      await db.unsafe(indexSqlForDialect('CREATE INDEX IF NOT EXISTS idx_passkey_ceremonies_expiry ON passkey_ceremonies(expires_at)', dbDriver)).execute()
    }
    catch (error) { if (!isDuplicateIndexError(error)) throw error }

    // `webauthn_challenges` — server-issued nonces for the WebAuthn
    // registration/authentication handshake (stacksjs/stacks#1866).
    // The unique (user_id, purpose) index is what makes
    // storeWebAuthnChallenge's delete-then-insert in passkey.ts safe as
    // a single-outstanding-challenge-per-purpose upsert.
    if (options.verbose) log.info('Creating webauthn_challenges table...')
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS webauthn_challenges (
        ${pkColumn},
        user_id INTEGER NOT NULL,
        challenge TEXT NOT NULL,
        purpose VARCHAR(20) NOT NULL,
        expires_at ${datetime} NOT NULL,
        created_at ${datetime} DEFAULT ${utcNow}
      )
    `).execute()

    try {
      await db.unsafe(indexSqlForDialect(`CREATE UNIQUE INDEX IF NOT EXISTS idx_webauthn_challenges_user_purpose ON webauthn_challenges(user_id, purpose)`, dbDriver)).execute()
    }
    catch {
      // Index might already exist
    }

    // `two_factor_challenges` — server-issued, single-use pending-login
    // tokens for the TOTP second factor (stacksjs/status#1 Phase 9).
    // LoginAction creates a row here once the password has verified but
    // before minting real access tokens; VerifyTwoFactorLoginAction
    // consumes it (delete-on-read, like webauthn_challenges) after
    // checking the submitted TOTP code, then mints the token pack via
    // Auth.loginUsingId(). Rows expire quickly (see two-factor.ts) since
    // possessing a valid challenge_token plus the correct 6-digit code
    // is what completes login.
    if (options.verbose) log.info('Creating two_factor_challenges table...')
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS two_factor_challenges (
        id VARCHAR(255) PRIMARY KEY,
        user_id INTEGER NOT NULL,
        expires_at ${datetime} NOT NULL,
        created_at ${datetime} DEFAULT ${utcNow}
      )
    `).execute()

    try {
      await db.unsafe(indexSqlForDialect(`CREATE INDEX IF NOT EXISTS idx_two_factor_challenges_user_id ON two_factor_challenges(user_id)`, dbDriver)).execute()
    }
    catch {
      // Index might already exist
    }

    // `two_factor_pending_secrets` — a freshly generated TOTP secret,
    // stashed server-side while the user scans/enters it into their
    // authenticator app. EnableTwoFactorAction verifies the submitted
    // code against this stashed value, never a client-supplied secret
    // (stacksjs/status#1 Phase 9) — same rationale as
    // two_factor_challenges/webauthn_challenges above. One row per
    // user; a fresh generate replaces any unconfirmed prior attempt.
    if (options.verbose) log.info('Creating two_factor_pending_secrets table...')
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS two_factor_pending_secrets (
        user_id INTEGER PRIMARY KEY,
        secret VARCHAR(255) NOT NULL,
        expires_at ${datetime} NOT NULL,
        created_at ${datetime} DEFAULT ${utcNow}
      )
    `).execute()

    // Recovery codes are one-use hashes, bound to the enabled factor version.
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS two_factor_recovery_codes (
        user_id BIGINT NOT NULL,
        code_hash VARCHAR(64) NOT NULL,
        secret_digest VARCHAR(64) NOT NULL,
        PRIMARY KEY (user_id, code_hash)
      )
    `).execute()

    // `oauth_flows` — single-use, browser-bound OAuth flow state and
    // session handoffs (@stacksjs/socials issueOAuthFlow/consumeOAuthFlow,
    // @stacksjs/auth createSessionHandoff). Only SHA-256 digests of the
    // state and of the browser secret are stored, so a database read cannot
    // complete anybody's sign-in. Rows live minutes; issuance prunes them.
    if (options.verbose) log.info('Creating oauth_flows table...')
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS oauth_flows (
        state_digest VARCHAR(64) PRIMARY KEY,
        purpose VARCHAR(64) NOT NULL,
        browser_digest VARCHAR(64),
        user_id BIGINT,
        nonce VARCHAR(255),
        data TEXT,
        expires_at ${datetime} NOT NULL,
        created_at ${datetime} DEFAULT ${utcNow}
      )
    `).execute()

    try {
      await db.unsafe(indexSqlForDialect('CREATE INDEX IF NOT EXISTS idx_oauth_flows_expires_at ON oauth_flows(expires_at)', dbDriver)).execute()
    }
    catch (error) { if (!isDuplicateIndexError(error)) throw error }

    // `api_keys` — first-party API keys (@stacksjs/auth api-keys.ts,
    // stacksjs/stacks#3555). Only the SHA-256 digest of a key is stored; the
    // plaintext is shown once at creation. The owner is polymorphic (a team,
    // a project, a user). Lists are JSON arrays.
    const apiKeysOwner = await appOwnedTableReason('api_keys', appOwnedAuthTables({ userRoot: options.userModelsRoot }))

    if (apiKeysOwner) {
      if (options.verbose) log.info(`Skipping api_keys: ${apiKeysOwner}.`)
      else log.debug(`[auth-tables] Skipping api_keys: ${apiKeysOwner}.`)
    }
    else {
      if (options.verbose) log.info('Creating api_keys table...')
      await db.unsafe(`
        CREATE TABLE IF NOT EXISTS api_keys (
          ${pkColumn},
          uuid VARCHAR(36),
          owner_type VARCHAR(255) NOT NULL,
          owner_id VARCHAR(255) NOT NULL,
          name VARCHAR(255) NOT NULL,
          kind VARCHAR(16) NOT NULL DEFAULT 'secret',
          prefix VARCHAR(64) NOT NULL,
          key_hash VARCHAR(64) NOT NULL,
          hint VARCHAR(80),
          scopes TEXT,
          allowed_origins TEXT,
          allowed_ips TEXT,
          expires_at ${nullableTimestamp},
          last_used_at ${nullableTimestamp},
          revoked_at ${nullableTimestamp},
          suspended_at ${nullableTimestamp},
          created_at ${datetime} DEFAULT ${utcNow},
          updated_at ${nullableTimestamp}
        )
      `).execute()
      // Added after the table first shipped: tables created before it need it.
      try {
        await db.unsafe(`ALTER TABLE api_keys ADD COLUMN suspended_at ${nullableTimestamp}`).execute()
      }
      catch (error) {
        if (!isDuplicateColumnError(error)) throw error
      }

      for (const statement of [
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_key_hash ON api_keys(key_hash)',
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_uuid ON api_keys(uuid)',
        'CREATE INDEX IF NOT EXISTS idx_api_keys_owner ON api_keys(owner_type, owner_id)',
      ]) {
        try { await db.unsafe(indexSqlForDialect(statement, dbDriver)).execute() }
        catch (error) { if (!isDuplicateIndexError(error)) throw error }
      }
    }

    // `security_events` - sign-ins, failed sign-ins, and changes to how an
    // account signs in or what it may do (@stacksjs/auth security-events.ts,
    // stacksjs/stacks#3608). Created whether or not anything is recorded, so
    // turning `auth.securityEvents` on needs no migration. A hash chain:
    // `migrateAuditChains()` adds `chain_seq` and `chain_hash`. Ids are text,
    // as in `model_audits.auditable_id`, so an account of any key fits.
    if (options.verbose) log.info('Creating security_events table...')
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS security_events (
        id VARCHAR(36) PRIMARY KEY,
        event VARCHAR(64) NOT NULL,
        user_id VARCHAR(64),
        actor_id VARCHAR(64),
        ip_address VARCHAR(45),
        user_agent TEXT,
        request_id VARCHAR(100),
        details TEXT NOT NULL,
        created_at ${datetime} NOT NULL
      )
    `).execute()

    for (const statement of [
      'CREATE INDEX IF NOT EXISTS idx_security_events_user_id ON security_events(user_id)',
      'CREATE INDEX IF NOT EXISTS idx_security_events_created_at ON security_events(created_at)',
    ]) {
      try { await db.unsafe(indexSqlForDialect(statement, dbDriver)).execute() }
      catch (error) { if (!isDuplicateIndexError(error)) throw error }
    }

    // `password_histories` - the hashes an account's password changes and
    // resets replaced, for `auth.passwordPolicy.history` (@stacksjs/auth
    // password-checks.ts, stacksjs/stacks#3604). Created whether or not a
    // history is kept, so turning one on needs no migration. Each change
    // trims an account's rows to what the history needs, so with no history
    // it keeps none.
    if (options.verbose) log.info('Creating password_histories table...')
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS password_histories (
        ${pkColumn},
        user_id INTEGER NOT NULL,
        password VARCHAR(255) NOT NULL,
        created_at ${datetime} DEFAULT ${utcNow}
      )
    `).execute()
    try { await db.unsafe(indexSqlForDialect('CREATE INDEX IF NOT EXISTS idx_password_histories_user_id ON password_histories(user_id)', dbDriver)).execute() }
    catch (error) { if (!isDuplicateIndexError(error)) throw error }

    // users.email_verified_at / password_changed_at / two_factor_* — see
    // {@link ensureUsersAuthColumns}. This first attempt runs before
    // `users` exists on a `buddy migrate`/`migrate:fresh` (the numbered
    // model migration that creates it hasn't run yet at this point in
    // the command — auth tables intentionally migrate first, since
    // other numbered migrations reference oauth_access_tokens), so on a
    // fresh install every ALTER here fails harmlessly and is swallowed.
    // The caller (buddy migrate/migrate:fresh) calls
    // ensureUsersAuthColumns() a second time after model migrations
    // complete, which is what actually lands these columns on a fresh
    // install — see stacksjs/status#1 Phase 9 for how this gap was found
    // (empirically: `users` was missing all four guarantee columns on a
    // fresh `buddy migrate` despite this function's own prior claim that
    // "users exists by now").
    if (options.verbose) log.info('Ensuring users auth columns exist (users may not exist yet on a fresh install - see ensureUsersAuthColumns)...')
    await ensureUsersAuthColumns(sql, options)

    // CREATE IF NOT EXISTS cannot repair an arbitrary partial table. Verify
    // the token API's required columns before reporting a usable auth schema.
    // LIMIT 0 checks the schema without reading any stored credentials.
    await db.unsafe(`SELECT id, user_id, name, secret, provider, redirect, client_type, redirect_uris,
      grant_types, token_endpoint_auth_method, allowed_scopes, allowed_resources,
      personal_access_client, password_client, revoked, created_at, updated_at
      FROM oauth_clients LIMIT 0`).execute()
    await db.unsafe(`SELECT id, client_id, subject_type, subject_id, scopes, resources, audiences,
      workspace_id, revoked_at, created_at, updated_at FROM oauth_grants LIMIT 0`).execute()
    await db.unsafe(`SELECT code_hash, grant_id, client_id, subject_type, subject_id, redirect_uri, scopes,
      resources, audiences, workspace_id, code_challenge, code_challenge_method, expires_at,
      consumed_at, created_at FROM oauth_auth_codes LIMIT 0`).execute()
    await db.unsafe(`SELECT request_hash, browser_session_hash, client_id, client_type, redirect_uri,
      scopes, resources, audiences, workspace_id, workspace_bound, state, code_challenge, code_challenge_method,
      expires_at, consumed_at, created_at FROM oauth_authorization_requests LIMIT 0`).execute()
    await db.unsafe(`SELECT id, tokenable_type, tokenable_id, user_id, oauth_client_id,
      token, name, scopes, oauth_grant_id, resources, audiences, workspace_id, revoked, expires_at,
      user_agent, ip_address, created_at, updated_at
      FROM oauth_access_tokens LIMIT 0`).execute()
    await db.unsafe(`SELECT id, access_token_id, token, family_id, parent_id, revoked, expires_at, created_at
      FROM oauth_refresh_tokens LIMIT 0`).execute()

    if (options.verbose) log.info('Ensuring personal access client exists...')

    const existing = await db.unsafe(`
      SELECT id FROM oauth_clients
      WHERE personal_access_client = ${boolTrue} AND revoked = ${sql.boolFalse} LIMIT 1
    `).execute()

    if ((existing as unknown[])?.length === 0) {
      // 32 bytes -> 64 hex chars (256 bits), safely under bcrypt's 72-byte limit.
      const secret = randomBytes(32).toString('hex')
      const hashedSecret = await makeHash(secret, { algorithm: 'bcrypt' })

      if (isPostgres) {
        await db.unsafe(`
          INSERT INTO oauth_clients (name, secret, provider, redirect, personal_access_client, password_client, revoked, created_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
        `, ['Personal Access Client', hashedSecret, 'local', 'http://localhost', true, false, false]).execute()
      }
      else {
        await db.unsafe(`
          INSERT INTO oauth_clients (name, secret, provider, redirect, personal_access_client, password_client, revoked, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ${now})
        `, ['Personal Access Client', hashedSecret, 'local', 'http://localhost', 1, 0, 0]).execute()
      }

      if (options.verbose) log.success('Personal access client created')
    }

    // Auth-table SQL is exclusively `CREATE TABLE IF NOT EXISTS`, so
    // this success line was firing on every `buddy migrate` whether
    // anything changed or not. Keep it as a debug signal — the buddy
    // command's outro already reports overall outcome to the user.
    log.debug('Auth tables migrated successfully')
    return { success: true }
  }
  catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    log.error('Failed to migrate auth tables:', errorMessage)
    return { success: false, error: errorMessage }
  }
}

/**
 * Create a TEXT-column token index, falling back from MySQL's
 * `column(255)` prefix syntax to the unprefixed form for other
 * dialects (and for MySQL setups where the prefix is rejected by the
 * configured index type).
 */
async function createTokenIndex(indexName: string, tableName: string, column: string): Promise<void> {
  const dbDriver = resolvedDatabaseDriver()

  try {
    await db.unsafe(indexSqlForDialect(`CREATE INDEX IF NOT EXISTS ${indexName} ON ${tableName}(${column}(255))`, dbDriver)).execute()
  }
  catch {
    try {
      await db.unsafe(indexSqlForDialect(`CREATE INDEX IF NOT EXISTS ${indexName} ON ${tableName}(${column})`, dbDriver)).execute()
    }
    catch {
      // Index might already exist or not supported
    }
  }
}
