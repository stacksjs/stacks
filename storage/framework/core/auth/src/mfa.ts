/**
 * Required multi-factor authentication (stacksjs/stacks#3601).
 *
 * `auth.mfa.required` says who must have a second factor: every account
 * (`true`) or the holders of some roles (`{ roles: [...] }`). Left unset it
 * follows the compliance profile: everyone with one, nobody without.
 *
 * An account that must have a second factor and has none still signs in with
 * its password. Until it enrolls an authenticator app or a passkey it reaches
 * only the routes marked `auth:enrolling`: enrollment, the account itself and
 * signing out. Every place that decides who is signed in asks
 * {@link mfaEnrollmentPending}: the route `auth` middleware, the page gate,
 * the production dashboard gate and `optionalRequestUser()`.
 */
import { db } from '@stacksjs/database/runtime'
import { HttpError } from '@stacksjs/error-handling'
import { mfaRequirement } from './mfa-policy'
import { CHANGING_PASSWORD } from './password-change'
import { getUserRoles } from './rbac'

// Read from config alone, so `buddy compliance:check` can ask without a database.
export { mfaRequirement } from './mfa-policy'
export type { MfaRequirement } from './mfa-policy'

/** An account: its id, and the two-factor flag when the row was read with it. */
export type MfaAccount = number | string | { id: unknown, two_factor_enabled?: unknown }

/** The page an account that has to enroll is sent to. */
export const MFA_ENROLLMENT_PATH = '/two-factor/setup'

/**
 * The `auth` middleware parameter for a route an account that has to enroll
 * may still reach: `.middleware('auth:enrolling')`. The route still needs a
 * signed-in account.
 */
export const MFA_ENROLLING = 'enrolling'

/** What a password, sign-in link or provider sign-in answers a passkey account that must use it. */
export const PASSKEY_SIGN_IN_REQUIRED = 'This account signs in with its passkey.'

function accountId(account: MfaAccount): number | string {
  const raw = typeof account === 'object' ? account.id : account
  const numeric = Number(raw)
  return Number.isSafeInteger(numeric) && String(numeric) === String(raw) ? numeric : String(raw)
}

/** Postgres answers a boolean, SQLite and MySQL a 0 or 1. */
function flag(value: unknown): boolean {
  return value === true || value === 1 || value === 1n || value === '1' || value === 't' || value === 'true'
}

/** A database's answer for a table or column it does not have, in SQLite, Postgres or MySQL. */
function isMissing(error: unknown, name: string): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return new RegExp(`no such (?:table|column): (?:main\\.)?${name}\\b|(?:relation|column) "${name}" does not exist|Table '(?:[^'.]+\\.)?${name}' doesn't exist|Unknown column '${name}'`, 'i').test(message)
}

/**
 * The account's second factors: whether an authenticator app (TOTP) is on,
 * and how many passkeys it has. Read from the primary, so a factor enrolled a
 * moment ago counts. An app without the passkeys table, or without the
 * two-factor columns, has none of that kind.
 */
export async function secondFactors(account: MfaAccount): Promise<{ totp: boolean, passkeys: number }> {
  const id = accountId(account)
  let totp = false

  try {
    const row = await db.primary.selectFrom('users').where('id', '=', id as number).select(['two_factor_enabled'] as never).executeTakeFirst() as { two_factor_enabled?: unknown } | undefined
    totp = flag(row?.two_factor_enabled)
  }
  catch (error) {
    if (!isMissing(error, 'two_factor_enabled')) throw error
  }

  let passkeys = 0

  try {
    passkeys = (await db.primary.selectFrom('passkeys').where('user_id', '=', id).select(['id'] as never).execute() as unknown[]).length
  }
  catch (error) {
    if (!isMissing(error, 'passkeys')) throw error
  }

  return { totp, passkeys }
}

/**
 * Whether the account must have a second factor. A role requirement matches
 * the account's global roles by name, in any guard; a role held only within a
 * team does not count.
 */
export async function mfaRequiredFor(account: MfaAccount): Promise<boolean> {
  const requirement = mfaRequirement()
  if (typeof requirement === 'boolean')
    return requirement
  if (requirement.roles.length === 0)
    return false

  const wanted = new Set(requirement.roles)
  const id = accountId(account)
  if (typeof id !== 'number')
    return false

  return (await getUserRoles(id)).some(role => wanted.has(String(role.name)))
}

/** An account's second factors, and whether it must have one. */
export interface MfaStatus {
  /** An authenticator app (TOTP) is on. */
  totp: boolean
  /** How many passkeys it has. */
  passkeys: number
  /** It must have a second factor (`auth.mfa.required`). */
  required: boolean
}

/**
 * {@link secondFactors} and {@link mfaRequiredFor} for many accounts at once,
 * keyed by id as a string: two reads for the factors whatever the number of
 * accounts, and the roles only when the requirement is by role. The
 * dashboard's list of users shows it. An id with no account has neither
 * factor.
 */
export async function mfaStatuses(accounts: MfaAccount[]): Promise<Map<string, MfaStatus>> {
  const ids = [...new Set(accounts.map(accountId))]
  const statuses = new Map<string, MfaStatus>(ids.map(id => [String(id), { totp: false, passkeys: 0, required: false }]))
  if (ids.length === 0)
    return statuses

  try {
    const rows = await db.primary.selectFrom('users').where('id', 'in', ids as number[]).select(['id', 'two_factor_enabled'] as never).execute() as Array<{ id: unknown, two_factor_enabled?: unknown }>

    for (const row of rows) {
      const status = statuses.get(String(row.id))
      if (status)
        status.totp = flag(row.two_factor_enabled)
    }
  }
  catch (error) {
    if (!isMissing(error, 'two_factor_enabled')) throw error
  }

  try {
    const rows = await db.primary.selectFrom('passkeys').where('user_id', 'in', ids).select(['user_id'] as never).execute() as Array<{ user_id: unknown }>

    for (const row of rows) {
      const status = statuses.get(String(row.user_id))
      if (status)
        status.passkeys += 1
    }
  }
  catch (error) {
    if (!isMissing(error, 'passkeys')) throw error
  }

  const requirement = mfaRequirement()
  for (const [id, status] of statuses)
    status.required = typeof requirement === 'boolean' ? requirement : await mfaRequiredFor(id)
  return statuses
}

/**
 * Whether the account must enroll a second factor before it can use the app:
 * it has to have one and has neither an authenticator app nor a passkey.
 * Without a requirement this answers without touching the database, and an
 * account whose row says its authenticator app is on needs no read either.
 */
export async function mfaEnrollmentPending(account: MfaAccount): Promise<boolean> {
  if (mfaRequirement() === false)
    return false
  if (typeof account === 'object' && flag(account.two_factor_enabled))
    return false
  if (!await mfaRequiredFor(account))
    return false

  const factors = await secondFactors(account)
  return !factors.totp && factors.passkeys === 0
}

/**
 * The refusal an account that has to enroll gets everywhere but enrollment:
 * 403, with `details` naming the page to send the person to.
 */
export class MfaEnrollmentRequiredError extends HttpError {
  constructor() {
    super(403, 'Set up two-factor sign-in to continue.', { mfaEnrollmentRequired: true, enroll: MFA_ENROLLMENT_PATH })
  }
}

/**
 * Refuse a signed-in account that has to enroll, unless the route is marked
 * `auth:enrolling`. Each resolver of the signed-in user calls this once it
 * has one.
 */
export async function refuseUntilEnrolled(request: { _middlewareParams?: Record<string, unknown> } | null | undefined, account: MfaAccount): Promise<void> {
  // A route for changing a required password is open to it too: when both are
  // due the password comes first (`./password-change`).
  if (request?._middlewareParams?.auth === MFA_ENROLLING || request?._middlewareParams?.auth === CHANGING_PASSWORD)
    return
  if (await mfaEnrollmentPending(account))
    throw new MfaEnrollmentRequiredError()
}

/**
 * Whether a sign-in by password, sign-in link or provider must be refused
 * because the account has to use its passkey: it must have a second factor,
 * and a passkey is the only one it has. The password proves one factor; a
 * passkey sign-in, which requires user verification, proves two.
 *
 * Asked only after the first factor checked out, so the answer tells nobody
 * else which accounts have passkeys.
 */
export async function passkeySignInRequired(account: MfaAccount): Promise<boolean> {
  if (mfaRequirement() === false || !await mfaRequiredFor(account))
    return false

  const factors = await secondFactors(account)
  return !factors.totp && factors.passkeys > 0
}

/** The body of that refusal: a 403, whose message the sign-in page shows above its passkey button. */
export function passkeySignInRefusal(): { error: string, requires_passkey: true } {
  return { error: PASSKEY_SIGN_IN_REQUIRED, requires_passkey: true }
}
