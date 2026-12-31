/**
 * Disabled accounts (stacksjs/stacks#3605).
 *
 * Offboarding used to mean deleting the user or changing their password.
 * Disabling keeps the account and its history and ends its access. In one
 * transaction it sets `users.disabled_at` and revokes everything the account
 * holds: sessions, access and refresh tokens, remember-me tokens, sign-in
 * links, pending password resets, OAuth grants (the sweep
 * `revokeAccountCredentials` does for a password reset) and the API keys it
 * owns. A step that fails rolls all of it back.
 *
 * While it is disabled no sign-in lets it in: a password on either guard, a
 * session sign-in, the password grant, and a sign-in by id, which is how a
 * magic link, a passkey, a second factor and social sign-in end. A credential
 * minted for it anyway is refused where it is used. Enabling it lets it sign
 * in again; nothing that disabling ended comes back.
 *
 * `isUserDisabled()` (in `credential-user.ts`, which the sign-in paths read)
 * says whether an account is disabled.
 *
 * Both are recorded as security events, `user:disabled` and `user:enabled`.
 * SOC 2 asks that access is removed when it is no longer needed (CC6.2,
 * CC6.3); HIPAA asks for termination procedures (164.308(a)(3)(ii)(C)).
 */
import { db, getDatabaseDialect, mutationCount, parseSqlDateTime, sqlDateTime, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { revokeOwnerApiKeys } from './api-keys'
import { isDisabledAccount } from './credential-user'
import { revokeAccountCredentials } from './password/credentials'
import { announceSecurityEvent } from './security-events'

/** What disabling or enabling an account did. */
export interface AccountStatusChange {
  /** False when the account already was disabled, or enabled: nothing was done or announced. */
  changed: boolean
  /** When the account was disabled, or null while it is enabled. */
  disabledAt: Date | null
  /** The API keys the account owned that disabling revoked. Zero for anything else. */
  revokedApiKeys: number
}

/**
 * Thrown by {@link disableUser} and {@link enableUser} when `users.disabled_at`
 * does not exist yet, because the app has not run `buddy migrate` since
 * accounts could be disabled. Nothing was changed, and the message says what
 * to do, in words safe to show an operator.
 */
export class DisabledAtMissingError extends Error {
  constructor() {
    super('users.disabled_at does not exist yet. Run `buddy migrate` to add it, then try again.')
    this.name = 'DisabledAtMissingError'
  }
}

/** A user id as a positive integer, or null when it cannot be one. */
function accountId(userId: number | string): number | null {
  const id = typeof userId === 'number' ? userId : /^\d+$/.test(String(userId).trim()) ? Number(String(userId).trim()) : Number.NaN
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

/**
 * The account's row, locked for the rest of the transaction. Every column is
 * read, so a schema without `disabled_at` is found out here rather than by a
 * failed UPDATE, which on Postgres would abort the whole transaction.
 */
async function lockedAccount(id: number): Promise<Record<string, unknown> | undefined> {
  let query = db.primary.selectFrom('users').where('id', '=', id).selectAll()
  if (getDatabaseDialect() !== 'sqlite')
    query = query.lockForUpdate()
  const row = await query.executeTakeFirst() as Record<string, unknown> | undefined
  if (row && !Object.hasOwn(row, 'disabled_at'))
    throw new DisabledAtMissingError()

  return row
}

/**
 * Set `disabled_at`, and `updated_at` where the table has one: the account
 * changed, and a list sorted by it should say so.
 */
async function setDisabledAt(row: Record<string, unknown>, id: number, value: string | null): Promise<void> {
  const changes: Record<string, unknown> = { disabled_at: value }
  if (Object.hasOwn(row, 'updated_at'))
    changes.updated_at = value ?? sqlDateTime()
  const updated = await db.updateTable('users').set(changes as never).where('id', '=', id).execute()
  if (mutationCount(updated) !== 1)
    throw new Error(`[auth] Could not ${value === null ? 'enable' : 'disable'} user ${id}.`)
}

/**
 * Disable an account and end everything it holds, in one transaction.
 * Returns null when there is no such account. Disabling an account that is
 * already disabled changes nothing.
 *
 * @example
 * import { disableUser } from '@stacksjs/auth'
 * const result = await disableUser(user.id)
 * // result.revokedApiKeys: the keys it owned, now revoked
 */
export async function disableUser(userId: number | string): Promise<AccountStatusChange | null> {
  const id = accountId(userId)
  if (id === null)
    return null

  return db.transaction(async (tx) => {
    const row = await lockedAccount(id)
    if (!row)
      return null
    if (isDisabledAccount(row))
      return { changed: false, disabledAt: parseSqlDateTime(row.disabled_at), revokedApiKeys: 0 }

    const now = sqlDateTime()
    await setDisabledAt(row, id, now)
    // Announced once this commits, before the keys it revokes: the cause,
    // then what followed from it.
    announceSecurityEvent('user:disabled', { id })
    await revokeAccountCredentials(id, { tx })
    const revokedApiKeys = await revokeOwnerApiKeys({ type: 'User', id })
    return { changed: true, disabledAt: parseSqlDateTime(now), revokedApiKeys }
  }, sqliteWriteOptions())
}

/**
 * Enable a disabled account, so it can sign in again. What disabling it
 * ended (sessions, tokens, keys) stays ended. Returns null when there is no
 * such account. Enabling an account that is not disabled changes nothing.
 */
export async function enableUser(userId: number | string): Promise<AccountStatusChange | null> {
  const id = accountId(userId)
  if (id === null)
    return null

  return db.transaction(async () => {
    const row = await lockedAccount(id)
    if (!row)
      return null
    if (!isDisabledAccount(row))
      return { changed: false, disabledAt: null, revokedApiKeys: 0 }

    await setDisabledAt(row, id, null)
    announceSecurityEvent('user:enabled', { id })
    return { changed: true, disabledAt: null, revokedApiKeys: 0 }
  }, sqliteWriteOptions())
}
