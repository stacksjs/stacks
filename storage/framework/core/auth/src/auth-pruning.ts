import { config } from '@stacksjs/config'
import {
  db,
  getDatabaseDialect,
  markContextWrote,
  mutationCount,
  sqlDateTime,
  sqlHelpers,
  tableExists,
} from '@stacksjs/database/runtime'

export interface AuthArtifactsPruneOptions {
  /** Override current timestamp for deterministic testing. */
  now?: Date
  /** Password reset token TTL in minutes. Defaults to `config.auth.passwordReset.expire` (60). */
  passwordResetTtlMinutes?: number
  /** Retention window for consumed magic links in ms. Defaults to 7 days. */
  consumedRetentionMs?: number
}

export interface AuthArtifactsPruneResult {
  passwordResets: number
  twoFactorChallenges: number
  twoFactorPendingSecrets: number
  rememberTokens: number
  emailVerifications: number
  magicLinkTokens: number
  authImpersonations: number
  hqConnectCodes: number
  total: number
}

/**
 * Compare a text/timestamp column against a cutoff across all three SQL dialects.
 *
 * SQLite stores timestamps from `sqlDateTime()` with `'T'` (`2026-12-13T12:00:00.000`)
 * while older rows or `CURRENT_TIMESTAMP` use a space (`2026-12-13 12:00:00`).
 * Because `' '` (0x20) < `'T'` (0x54) in ASCII, raw string comparison mis-orders
 * rows written in different formats. Wrapping both sides in SQLite's `datetime()`
 * normalizes both shapes to `YYYY-MM-DD HH:MM:SS` before comparison.
 */
function timestampLte(column: string, paramSql: string, dialect: string): string {
  return dialect === 'sqlite'
    ? `datetime(${column}) <= datetime(${paramSql})`
    : `${column} <= ${paramSql}`
}

async function deleteWhereTimestampLte(
  table: string,
  column: string,
  cutoffSql: string,
  dialect: ReturnType<typeof getDatabaseDialect>,
): Promise<number> {
  if (!await tableExists(table, db.primary, dialect))
    return 0

  const sql = sqlHelpers(dialect)
  const res = await db.unsafe(
    `DELETE FROM ${table} WHERE ${column} IS NOT NULL AND ${timestampLte(column, sql.param(1), dialect)}`,
    [cutoffSql],
  )
  return mutationCount(res)
}

async function deleteWhereEpochLte(
  table: string,
  column: string,
  cutoffMs: number,
  dialect: ReturnType<typeof getDatabaseDialect>,
): Promise<number> {
  if (!await tableExists(table, db.primary, dialect))
    return 0

  const sql = sqlHelpers(dialect)
  const res = await db.unsafe(
    `DELETE FROM ${table} WHERE ${column} <= ${sql.param(1)}`,
    [cutoffMs],
  )
  return mutationCount(res)
}

/**
 * Prune expired auxiliary authentication artifacts across all auth tables
 * present in the active database: password resets, 2FA challenges and pending
 * secrets, remember-me tokens, email verifications, magic link tokens,
 * impersonation sessions, and HQ CLI connect codes.
 *
 * Missing tables are skipped cleanly so apps that do not enable every optional
 * auth surface never fail scheduled maintenance.
 */
export async function pruneExpiredAuthArtifacts(
  options: AuthArtifactsPruneOptions = {},
): Promise<AuthArtifactsPruneResult> {
  const now = options.now ?? new Date()
  if (!Number.isFinite(now.getTime()))
    throw new TypeError('Auth artifact prune time must be a valid date.')

  const resetTtlMinutes = options.passwordResetTtlMinutes
    ?? (Number(config.auth?.passwordReset?.expire) || 60)
  if (!Number.isFinite(resetTtlMinutes) || resetTtlMinutes < 0)
    throw new TypeError('Password reset TTL must be a non-negative finite number of minutes.')

  const consumedRetentionMs = options.consumedRetentionMs ?? 7 * 24 * 60 * 60 * 1000
  if (!Number.isSafeInteger(consumedRetentionMs) || consumedRetentionMs < 0)
    throw new TypeError('Consumed artifact retention must be a non-negative safe integer of milliseconds.')

  const dialect = getDatabaseDialect()
  const sql = sqlHelpers(dialect)
  const nowSql = sqlDateTime(now)
  const nowMs = now.getTime()
  const resetCutoffSql = sqlDateTime(new Date(nowMs - resetTtlMinutes * 60 * 1000))
  const consumedCutoffSql = sqlDateTime(new Date(nowMs - consumedRetentionMs))

  const passwordResets = await deleteWhereTimestampLte('password_resets', 'created_at', resetCutoffSql, dialect)
  const twoFactorChallenges = await deleteWhereTimestampLte('two_factor_challenges', 'expires_at', nowSql, dialect)
  const twoFactorPendingSecrets = await deleteWhereTimestampLte('two_factor_pending_secrets', 'expires_at', nowSql, dialect)
  const rememberTokens = await deleteWhereTimestampLte('remember_tokens', 'expires_at', nowSql, dialect)
  const emailVerifications = await deleteWhereTimestampLte('email_verifications', 'expires_at', nowSql, dialect)

  let magicLinkTokens = 0

  if (await tableExists('magic_link_tokens', db.primary, dialect)) {
    const res = await db.unsafe(`
      DELETE FROM magic_link_tokens
      WHERE ${timestampLte('expires_at', sql.param(1), dialect)}
        OR (consumed_at IS NOT NULL AND ${timestampLte('consumed_at', sql.param(2), dialect)})
    `, [nowSql, consumedCutoffSql])
    magicLinkTokens = mutationCount(res)
  }

  const authImpersonations = await deleteWhereEpochLte('auth_impersonations', 'expires_at', nowMs, dialect)
  const hqConnectCodes = await deleteWhereEpochLte('hq_connect_codes', 'expires_at', nowMs, dialect)

  const total = passwordResets
    + twoFactorChallenges
    + twoFactorPendingSecrets
    + rememberTokens
    + emailVerifications
    + magicLinkTokens
    + authImpersonations
    + hqConnectCodes

  if (total > 0)
    markContextWrote()

  return {
    passwordResets,
    twoFactorChallenges,
    twoFactorPendingSecrets,
    rememberTokens,
    emailVerifications,
    magicLinkTokens,
    authImpersonations,
    hqConnectCodes,
    total,
  }
}
