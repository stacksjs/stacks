import { config } from '@stacksjs/config'
import { db, enqueueAfterCommit, getDatabaseDialect, isInTransaction, mutationCount, parseSqlDateTime, sqlDateTime } from '@stacksjs/database/runtime'
import { mail, template } from '@stacksjs/email'
import { log } from '@stacksjs/logging'
import { makeHash, verifyHash } from '@stacksjs/security'
import { withVerifiedPassword } from '../credential-version'
import type { PasswordRule } from '../password-checks'
import { passwordProblem, passwordRuleMessage, rememberReplacedPassword, reusesRecentPassword } from '../password-checks'
import { mustChangePassword, passwordChanged } from '../password-change'
import { passwordPolicy } from '../password-policy'
import { revokeMagicLinks } from '../magic-link-revocation'
import { revokeOAuthSubjectAuthorizationState } from '../oauth-grants'
import { getDefaultRememberTokenStore, revokeRememberTokens } from '../remember-me'
import { sessionDestroyAll } from '../session-auth'
import { revokeTokenPairs } from '../token-revocation'
import { DEFAULT_TOKENABLE_TYPE } from '../tokens'
import { deletePasswordResetCredentials } from './reset-store'
import { revokeTwoFactorChallenges } from '../two-factor'

/**
 * One credential sweep for every path that changes how an account proves who
 * it is: a password reset, a password change, an account recovery, an admin
 * forcing a sign-out.
 *
 * Password resets swept everything; anything else that changed a password
 * had to remember the same five revocations and the stamp, and an app that
 * forgot one left a door open (an attacker's session surviving the victim's
 * password change is the case that matters). This is that sweep, exported:
 *
 * - stamps `users.password_changed_at`, which the token paths read to refuse
 *   any token issued before it, so even a token this sweep could not see is
 *   dead;
 * - revokes pending password resets, two-factor login challenges, magic links, OAuth grants
 *   and authorization codes, access and refresh tokens, and sessions;
 * - all in one transaction: a failure anywhere rolls the whole sweep back
 *   rather than reporting a half-revoked account.
 *
 * `exceptTokenId` / `exceptSessionId` keep the caller's own credential, so a
 * user who changes their password stays signed in where they did it. The kept
 * token (and its refresh token) is re-bound to the new stamp; everything else
 * the account holds is gone.
 */

export interface RevokeAccountCredentialsOptions {
  /** An access token to keep (the caller's own). Every other token is revoked. */
  exceptTokenId?: number
  /** A `sessions` row to keep (the caller's own cookie session). */
  exceptSessionId?: string
  /**
   * The caller's active transaction. The sweep joins it (as a savepoint), so
   * it commits or rolls back with the caller's own writes. The framework's
   * query builder follows the active transaction implicitly; passing it here
   * documents the intent and is checked.
   */
  tx?: unknown
}

export interface RevokeAccountCredentialsResult {
  /** The stamp written, or null on a legacy schema without the column. */
  passwordChangedAt: Date | null
  /** The token that survived, when one was kept. */
  keptTokenId: number | null
}

/** Verify an unchanged MySQL stamp using its real column precision, inside the owner lock. */
async function mysqlPasswordStampMatches(userId: number, stamp: string): Promise<boolean> {
  const columns = await db.primary.unsafe(`
    SELECT DATA_TYPE AS kind, DATETIME_PRECISION AS stamp_precision
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'password_changed_at'
  `).execute() as Array<{ kind: unknown, stamp_precision: unknown }>
  const column = columns[0]

  if (columns.length !== 1 || !column || !['datetime', 'timestamp'].includes(String(column.kind))
    || !/^[0-6]$/.test(String(column.stamp_precision)))
    throw new Error('[auth] Cannot verify password_changed_at temporal precision.')

  // Let MySQL perform the same precision conversion as the assignment. Parsing
  // Dates in JavaScript loses microseconds and could accept a suppressed write.
  const precision = Number(column.stamp_precision)
  const rows = await db.primary.unsafe(`
    SELECT (password_changed_at = CAST(? AS DATETIME(${precision}))) AS stamp_matches
    FROM users WHERE id = ?
  `, [stamp, userId]).execute() as Array<{ stamp_matches: unknown }>
  return rows.length === 1 && (rows[0]?.stamp_matches === true || rows[0]?.stamp_matches === 1)
}

/** Old installations may not offer password recovery; other storage errors fail the sweep. */
async function revokePendingPasswordResets(email: unknown): Promise<void> {
  if (typeof email !== 'string' || !email) return

  try {
    await db.transaction(async () => {
      await deletePasswordResetCredentials(email)
    })
  }
  catch (error) {
    const message = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
      ? error.message : String(error)
    if (/^(?:no such table: (?:main\.)?password_resets|relation "password_resets" does not exist|Table '(?:[^'.]+\.)?password_resets' doesn't exist)$/i.test(message)) return

    throw error
  }
}


/** Old installations may not have remember_tokens yet; other storage errors fail the sweep. */
async function revokeUserRememberTokens(userId: number): Promise<void> {
  try {
    await db.transaction(async () => {
      await revokeRememberTokens(userId, getDefaultRememberTokenStore())
    })
  }
  catch (error) {
    const message = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
      ? error.message : String(error)
    if (/^(?:no such table: (?:main\.)?remember_tokens|relation "remember_tokens" does not exist|Table '(?:[^'.]+\.)?remember_tokens' doesn't exist)$/i.test(message)) return

    throw error
  }
}

export async function revokeAccountCredentials(userId: number, options: RevokeAccountCredentialsOptions = {}): Promise<RevokeAccountCredentialsResult> {
  if (!Number.isSafeInteger(userId) || userId <= 0)
    throw new TypeError('[auth] revokeAccountCredentials needs a positive integer user id.')
  if (options.exceptTokenId !== undefined && (!Number.isSafeInteger(options.exceptTokenId) || options.exceptTokenId <= 0))
    throw new TypeError('[auth] exceptTokenId must be a positive integer.')
  // A tx handed over outside its own callback would make the sweep commit on
  // its own while the caller believes it is part of their transaction.
  if (options.tx !== undefined && !isInTransaction())
    throw new TypeError('[auth] revokeAccountCredentials was given a tx but is not running inside that transaction.')

  return db.transaction(async () => {
    // SELECT * tells us whether this legacy schema has the optional stamp.
    // Do not discover that with a failed UPDATE: Postgres aborts the whole
    // transaction on a missing column, so nothing after it could recover.
    let ownerQuery = db.primary.selectFrom('users').where('id', '=', userId).selectAll()
    if (getDatabaseDialect() !== 'sqlite') ownerQuery = ownerQuery.lockForUpdate()
    const owner = await ownerQuery.executeTakeFirst() as Record<string, unknown> | undefined
    if (!owner)
      throw new Error('[auth] revokeAccountCredentials: the user does not exist.')

    let passwordChangedAt: Date | null = null
    const stampValue = sqlDateTime(new Date())

    if (Object.hasOwn(owner, 'password_changed_at')) {
      const stamped = await db.updateTable('users')
        .set({ password_changed_at: stampValue } as never)
        .where('id', '=', userId)
        .execute()
      const changed = mutationCount(stamped)

      if (changed !== 1 && !(changed === 0 && getDatabaseDialect() === 'mysql'
        && await mysqlPasswordStampMatches(userId, stampValue)))
        throw new Error('[auth] revokeAccountCredentials could not stamp password_changed_at.')

      passwordChangedAt = parseSqlDateTime(stampValue)
    }
    else {
      log.warn('[auth] password_changed_at column missing - run `buddy migrate`; credentials are revoked without the credential-version stamp')
    }

    // These helpers follow the active connection and nest using savepoints.
    await revokePendingPasswordResets(owner.email)
    await revokeTwoFactorChallenges(userId)
    await revokeMagicLinks(userId)
    await revokeOAuthSubjectAuthorizationState('users', userId)
    await revokeTokenPairs(userId, DEFAULT_TOKENABLE_TYPE, options.exceptTokenId)
    await sessionDestroyAll(userId, options.exceptSessionId !== undefined ? { exceptId: options.exceptSessionId } : {})
    await revokeUserRememberTokens(userId)

    let keptTokenId: number | null = null

    if (options.exceptTokenId !== undefined && passwordChangedAt) {
      // The stamp refuses every token created before it, the kept one too.
      // Re-bind it (and its live refresh tokens) to the stamp so it is the
      // one credential issued "after" the change.
      const rebound = await db.updateTable('oauth_access_tokens')
        .set({ created_at: stampValue } as never)
        .where('id', '=', options.exceptTokenId)
        .where('tokenable_id', '=', userId)
        .where('tokenable_type', '=', DEFAULT_TOKENABLE_TYPE)
        .where('revoked', '=', false)
        .execute()

      if (mutationCount(rebound) === 1) {
        await db.updateTable('oauth_refresh_tokens')
          .set({ created_at: stampValue } as never)
          .where('access_token_id', '=', options.exceptTokenId)
          .execute()
        keptTokenId = options.exceptTokenId
      }
    }
    else if (options.exceptTokenId !== undefined) {
      keptTokenId = options.exceptTokenId
    }

    return { passwordChangedAt, keptTokenId }
  })
}

export interface ChangePasswordOptions {
  /** The caller's access token, kept signed in. Omit to sign out everywhere. */
  keepTokenId?: number
  /** The caller's cookie session, kept signed in. */
  keepSessionId?: string
  /**
   * After commit, tell the account holder. `true` (default) sends the
   * framework's `password-changed` mail; a function replaces it (localized
   * templates, an SMS, a delivery ledger); `false` sends nothing.
   */
  notify?: boolean | ((user: { id: number, email: string, name?: string }) => Promise<void> | void)
}

export type ChangePasswordResult =
  | { success: true, keptTokenId: number | null }
  | { success: false, reason: 'invalid-current-password' }
  | { success: false, reason: 'user-not-found' }
  /** The password policy refused the new password (stacksjs/stacks#3604): `rule` says which rule, `message` what to tell the person. */
  | { success: false, reason: 'invalid-new-password', rule?: PasswordRule, message?: string }

/**
 * Change a password the signed-in user knows, then sweep every other
 * credential the account holds.
 *
 * The current password is verified, and the change commits only if it is
 * still the stored hash at write time (a concurrent reset or change wins, and
 * this returns `invalid-current-password`). The new password must meet the
 * password policy (stacksjs/stacks#3604): its length and the breach check
 * first, and its history once the current password is verified, so a caller
 * who does not know it learns nothing about the account's passwords.
 */
export async function changePassword(userId: number, currentPassword: string, newPassword: string, options: ChangePasswordOptions = {}): Promise<ChangePasswordResult> {
  const policy = passwordPolicy()
  const problem = await passwordProblem(newPassword, policy)
  if (problem)
    return { success: false, reason: 'invalid-new-password', rule: problem.rule, message: problem.message }

  const user = await db.primary.selectFrom('users').where('id', '=', userId)
    .selectAll().executeTakeFirst() as { id: number, email?: string, name?: string, password?: string, updated_at?: unknown, [column: string]: unknown } | undefined
  if (!user)
    return { success: false, reason: 'user-not-found' }

  const { RateLimiter } = await import('../rate-limiter')
  const rlKey = `password-change:${userId}`
  if (await RateLimiter.isRateLimited(rlKey))
    return { success: false, reason: 'invalid-current-password' }

  const storedHash = typeof user.password === 'string' ? user.password : ''

  if (typeof currentPassword !== 'string' || !storedHash || !await verifyHash(currentPassword, storedHash)) {
    await RateLimiter.recordFailedAttempt(rlKey)
    return { success: false, reason: 'invalid-current-password' }
  }
  // Guesses sent together all pass the first check; enough wrong ones have
  // locked it by now.
  if (await RateLimiter.isRateLimited(rlKey))
    return { success: false, reason: 'invalid-current-password' }

  await RateLimiter.resetAttempts(rlKey)

  // A required change to the same password would be no change, whatever the
  // policy says about its history.
  if ((mustChangePassword(user) && newPassword === currentPassword) || await reusesRecentPassword(userId, newPassword, storedHash, policy))
    return { success: false, reason: 'invalid-new-password', rule: 'reused', message: passwordRuleMessage('reused', policy) }

  // Hash outside the locked section; password hashing is the slow part.
  const hashed = await makeHash(newPassword)

  const swept = await withVerifiedPassword(userId, storedHash, async () => {
    const updated = await db.updateTable('users').set({ password: hashed, ...(Object.hasOwn(user, 'updated_at') ? { updated_at: sqlDateTime() } : {}), ...passwordChanged(user) } as never).where('id', '=', userId).execute()
    if (mutationCount(updated) !== 1)
      throw new Error('[auth] changePassword could not update the password.')

    await rememberReplacedPassword(userId, storedHash, policy)
    return revokeAccountCredentials(userId, {
      ...(options.keepTokenId !== undefined && { exceptTokenId: options.keepTokenId }),
      ...(options.keepSessionId !== undefined && { exceptSessionId: options.keepSessionId }),
    })
  })
  if (!swept)
    return { success: false, reason: 'invalid-current-password' }

  const notify = options.notify ?? true

  if (notify !== false && user.email) {
    const recipient = { id: Number(user.id), email: String(user.email), ...(user.name ? { name: String(user.name) } : {}) }
    const send = async () => {
      try {
        if (typeof notify === 'function') await notify(recipient)
        else await sendPasswordChangedNotification(recipient.email)
      }
      catch (error) {
        log.error(`[auth] password-changed notification failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // A caller's outer rollback must not announce a change that never committed.
    if (!enqueueAfterCommit(send)) void send()
  }

  return { success: true, keptTokenId: swept.keptTokenId }
}

/**
 * The framework's "your password was changed" mail. Never throws: the change
 * already happened, and a mail failure must not report it as failed.
 */
export async function sendPasswordChangedNotification(userEmail: string): Promise<void> {
  const appName = config.app.name || 'Stacks'
  const supportEmail = config.app.supportEmail || config.email?.from?.address || ''
  const changedAt = new Date().toLocaleString('en-US', {
    dateStyle: 'full',
    timeStyle: 'short',
  })

  try {
    const { html, text } = await template('password-changed', {
      subject: `Your ${appName} password has been changed`,
      variables: {
        changedAt,
        supportEmail,
      },
    })

    // template() swallows missing-template and STX-render failures into
    // empty strings instead of throwing, which would mail a blank
    // notification. Send a plain-text notification instead.
    if (!html && !text) {
      await mail.sendOrFail({
        // Account mail, not marketing: under `suppressionPolicy: 'transactional-allowed'`
        // it still reaches someone who unsubscribed from everything else.
        tag: 'transactional',
        to: userEmail,
        subject: `Your ${appName} password has been changed`,
        text: `Your ${appName} password was changed on ${changedAt}.${supportEmail ? ` If this wasn't you, contact ${supportEmail}.` : ''}`,
      })
      return
    }

    await mail.sendOrFail({
      // Account mail, not marketing: under `suppressionPolicy: 'transactional-allowed'`
      // it still reaches someone who unsubscribed from everything else.
      tag: 'transactional',
      to: userEmail,
      subject: `Your ${appName} password has been changed`,
      text,
      html,
    })
  }
  catch (error) {
    console.error('[PasswordReset] Failed to send password changed notification:', error)
  }
}
