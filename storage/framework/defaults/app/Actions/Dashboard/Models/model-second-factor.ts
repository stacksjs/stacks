/**
 * Each account's second factor, in the dashboard's list of users and on an
 * account's own page (stacksjs/stacks#3601): an authenticator app, a passkey,
 * both, or none, and whether it must have one (`auth.mfa.required`).
 *
 * No column of the table says it whole: `two_factor_enabled` is the
 * authenticator app alone, and a passkey counts as a second factor too. So
 * the list action adds it to the rows it sends, for the account model only,
 * as a column that is shown and never sorted, filtered or searched.
 */
import type { MfaStatus } from '@stacksjs/auth'
import type { DashboardModelLike } from './model-types'
import type { ModelFieldDisplay } from './model-fields'
import { isAccountModel } from './model-write'

/** The column's name in the rows the list is sent, and in `dashboard.columns` as `secondFactor`. */
export const SECOND_FACTOR_COLUMN = 'second_factor'

/** What the list's heading and the account's page call it. */
export const SECOND_FACTOR_LABEL = 'Two-Factor'

/** The words a cell says, by what the account has. */
export const SECOND_FACTOR_WORDS = {
  both: 'App and Passkey',
  app: 'Authenticator App',
  passkey: 'Passkey',
  missing: 'Required, Not Set Up',
  none: 'Not Set Up',
} as const

/**
 * How a cell is drawn: a pill, green for a factor, red for one the account
 * must have and does not, grey for one it may go without.
 */
export const SECOND_FACTOR_DISPLAY: ModelFieldDisplay = {
  format: 'badge',
  tones: {
    [SECOND_FACTOR_WORDS.both]: 'positive',
    [SECOND_FACTOR_WORDS.app]: 'positive',
    [SECOND_FACTOR_WORDS.passkey]: 'positive',
    [SECOND_FACTOR_WORDS.missing]: 'negative',
    [SECOND_FACTOR_WORDS.none]: 'neutral',
  },
}

/** What a cell says for an account. */
export function secondFactorWords(status: MfaStatus): string {
  if (status.totp && status.passkeys > 0)
    return SECOND_FACTOR_WORDS.both
  if (status.totp)
    return SECOND_FACTOR_WORDS.app
  if (status.passkeys > 0)
    return SECOND_FACTOR_WORDS.passkey

  return status.required ? SECOND_FACTOR_WORDS.missing : SECOND_FACTOR_WORDS.none
}

/**
 * Whether a model's rows carry the column: the accounts the auth package
 * writes (`User`, on `users`), as the two-factor switch is.
 */
export function hasSecondFactorColumn(Model: DashboardModelLike | null | undefined): boolean {
  return Model?.name === 'User' && isAccountModel(Model)
}

/**
 * The page's columns with this one added, right after `two_factor_enabled`
 * when the page has that, and each row given its words. `statuses` is
 * `mfaStatuses()` for the rows' ids. A row in `skip` (an anonymized account:
 * nobody can sign in to it) says nothing. A table with a column of its own by
 * this name keeps it, untouched.
 */
export function addSecondFactorColumn(
  columns: string[],
  rows: Array<Record<string, unknown>>,
  primaryKey: string,
  statuses: Map<string, MfaStatus>,
  skip: ReadonlySet<string> = new Set(),
): string[] {
  if (columns.includes(SECOND_FACTOR_COLUMN))
    return columns

  for (const row of rows) {
    const id = String(row[primaryKey] ?? '')
    const status = skip.has(id) ? undefined : statuses.get(id)
    row[SECOND_FACTOR_COLUMN] = status ? secondFactorWords(status) : null
  }

  const after = columns.indexOf('two_factor_enabled')
  return after === -1
    ? [...columns, SECOND_FACTOR_COLUMN]
    : [...columns.slice(0, after + 1), SECOND_FACTOR_COLUMN, ...columns.slice(after + 1)]
}
