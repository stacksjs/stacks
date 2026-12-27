/**
 * Required password change.
 *
 * An account someone else set a password for (an operator creating a
 * colleague's account, a support reset) is signed in to with a password two
 * people know. `requirePasswordChange()` marks it: the password still signs
 * in, and until its holder chooses their own the account reaches only the
 * routes marked `auth:changing-password`: changing it, the account itself and
 * signing out.
 *
 * `users.password_change_required_at` holds the mark. `changePassword()` and
 * `resetPassword()` clear it in the transaction that stores the new password,
 * and refuse the old password as the new one. Every place that decides who is
 * signed in asks {@link passwordChangePending}, as it asks for a required
 * second factor (`./mfa`): the route `auth` middleware, the page gate, the
 * production dashboard gate and `optionalRequestUser()`.
 */
import { db, mutationCount, sqlDateTime } from '@stacksjs/database/runtime'
import { HttpError } from '@stacksjs/error-handling'

/** The `users` column that says the account must choose a new password. */
export const PASSWORD_CHANGE_COLUMN = 'password_change_required_at'

/** The page an account that has to change its password is sent to. */
export const PASSWORD_CHANGE_PATH = '/password/change'

/**
 * The `auth` middleware parameter for a route an account that has to change
 * its password may still reach: `.middleware('auth:changing-password')`. An
 * account that has to enroll a second factor reaches it too, because the
 * password comes first when both are due. The route still needs a signed-in
 * account.
 */
export const CHANGING_PASSWORD = 'changing-password'

/** An account: its id, or a row that has one. */
export type PasswordChangeAccount = number | string | { id: unknown }

/** Thrown when the column is not there yet: marking an account would silently do nothing. */
export class PasswordChangeColumnMissingError extends Error {
  constructor() {
    super(`users.${PASSWORD_CHANGE_COLUMN} does not exist yet. Run \`buddy migrate\` to add it, then try again.`)
    this.name = 'PasswordChangeColumnMissingError'
  }
}

function accountId(account: PasswordChangeAccount): number | string {
  const raw = typeof account === 'object' ? account.id : account
  const numeric = Number(raw)
  return Number.isSafeInteger(numeric) && String(numeric) === String(raw) ? numeric : String(raw)
}

/** The account's row with every column, so a schema without the mark is seen here and not by a failed query. */
async function accountRow(account: PasswordChangeAccount): Promise<Record<string, unknown> | undefined> {
  return await db.primary.selectFrom('users').where('id', '=', accountId(account) as number).selectAll().executeTakeFirst() as Record<string, unknown> | undefined
}

/** Whether a `users` row, read with every column, carries the mark. */
export function mustChangePassword(row: Record<string, unknown> | null | undefined): boolean {
  return row?.[PASSWORD_CHANGE_COLUMN] !== null && row?.[PASSWORD_CHANGE_COLUMN] !== undefined
}

/** What a password update adds to clear the mark; nothing on a schema without the column. */
export function passwordChanged(row: Record<string, unknown>): Record<string, null> {
  return Object.hasOwn(row, PASSWORD_CHANGE_COLUMN) ? { [PASSWORD_CHANGE_COLUMN]: null } : {}
}

/**
 * Make the account choose a new password before it can do anything else.
 *
 * Its sessions stay signed in and are held at the change page from their next
 * request. Resolves false when there is no such account. Throws
 * {@link PasswordChangeColumnMissingError} before `buddy migrate` has added
 * the column.
 */
export async function requirePasswordChange(account: PasswordChangeAccount): Promise<boolean> {
  const row = await accountRow(account)
  if (!row)
    return false
  if (!Object.hasOwn(row, PASSWORD_CHANGE_COLUMN))
    throw new PasswordChangeColumnMissingError()
  if (mustChangePassword(row))
    return true

  const updated = await db.updateTable('users')
    .set({ [PASSWORD_CHANGE_COLUMN]: sqlDateTime() } as never)
    .where('id', '=', accountId(account) as number)
    .execute()
  return mutationCount(updated) === 1
}

/** Whether the account must choose a new password. Read from the primary, so a change made a moment ago counts. */
export async function passwordChangePending(account: PasswordChangeAccount): Promise<boolean> {
  return mustChangePassword(await accountRow(account))
}

/**
 * The refusal such an account gets everywhere but the change itself: 403,
 * with `details` naming the page to send the person to.
 */
export class PasswordChangeRequiredError extends HttpError {
  constructor() {
    super(403, 'Choose a new password to continue.', { passwordChangeRequired: true, change: PASSWORD_CHANGE_PATH })
  }
}

/** Refuse a signed-in account that has to change its password, unless the route is marked `auth:changing-password`. */
export async function refuseUntilPasswordChanged(request: { _middlewareParams?: Record<string, unknown> } | null | undefined, account: PasswordChangeAccount): Promise<void> {
  if (request?._middlewareParams?.auth === CHANGING_PASSWORD)
    return
  if (await passwordChangePending(account))
    throw new PasswordChangeRequiredError()
}
