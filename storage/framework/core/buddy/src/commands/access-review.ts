import type { AccessGrant, AccessReview, AccessReviewUser } from '@stacksjs/auth'
import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'

/**
 * `buddy access:review` lists every account with its roles, direct
 * permissions, second factors, last sign-in and whether it is disabled, for
 * the periodic access review SOC 2 and HIPAA expect (stacksjs/stacks#3606,
 * stacksjs/stacks#3605). It only reads.
 */

/** An account not signed in for this long is worth asking about. */
export const STALE_AFTER_DAYS = 90

const DAY_MS = 24 * 60 * 60 * 1000

function grant(value: AccessGrant): string {
  return value.guard === 'web' ? value.name : `${value.name} (${value.guard})`
}

function mfa(user: AccessReviewUser): string {
  const factors: string[] = []
  if (user.mfa.totp) factors.push('totp')
  if (user.mfa.passkeys > 0) factors.push(user.mfa.passkeys === 1 ? '1 passkey' : `${user.mfa.passkeys} passkeys`)
  return factors.length ? factors.join(', ') : 'none'
}

/**
 * One spreadsheet cell. A cell starting with `=`, `+`, `-`, `@` or a control
 * character is prefixed with `'` so a spreadsheet shows it rather than runs
 * it: a display name is typed by the account holder, and the file is opened
 * by an auditor.
 */
export function csvCell(value: string | number | boolean | null): string {
  if (value === null) return ''
  if (typeof value !== 'string') return String(value)

  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

export function accessReviewCsv(review: AccessReview): string {
  const header = ['id', 'email', 'name', 'roles', 'direct_permissions', 'totp', 'passkeys', 'last_login_at', 'disabled', 'disabled_at', 'created_at']
  const rows = review.users.map(user => [
    user.id,
    user.email,
    user.name,
    user.roles.map(grant).join('; '),
    user.directPermissions.map(grant).join('; '),
    user.mfa.totp,
    user.mfa.passkeys,
    user.lastLoginAt,
    user.disabled,
    user.disabledAt,
    user.createdAt,
  ].map(csvCell).join(','))
  return `${[header.join(','), ...rows].join('\n')}\n`
}

/**
 * The accounts a reviewer should look at first, among those that can sign in,
 * and how many are disabled. A disabled account cannot sign in, so it is not
 * a finding however long ago it last did.
 */
export function accessReviewFindings(review: AccessReview): { withoutMfa: number, neverSignedIn: number, stale: number, disabled: number } {
  const now = Date.parse(review.generatedAt)
  const enabled = review.users.filter(user => !user.disabled)
  return {
    withoutMfa: enabled.filter(user => !user.mfa.totp && user.mfa.passkeys === 0).length,
    neverSignedIn: enabled.filter(user => user.lastLoginAt === null).length,
    stale: enabled.filter(user => user.lastLoginAt !== null && now - Date.parse(user.lastLoginAt) > STALE_AFTER_DAYS * DAY_MS).length,
    disabled: review.users.length - enabled.length,
  }
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

export function formatAccessReview(review: AccessReview): string {
  if (review.users.length === 0)
    return 'No accounts can sign in yet.\n'

  const table = [
    ['ID', 'EMAIL', 'ROLES', 'DIRECT PERMISSIONS', 'MFA', 'LAST SIGN-IN', 'DISABLED'],
    ...review.users.map(user => [
      String(user.id),
      user.email,
      user.roles.map(grant).join(', ') || '-',
      user.directPermissions.map(grant).join(', ') || '-',
      mfa(user),
      user.lastLoginAt?.slice(0, 10) ?? 'never',
      user.disabledAt?.slice(0, 10) ?? '-',
    ]),
  ]
  // eslint-disable-next-line no-control-regex
  const oneLine = (cell: string) => cell.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, ' ')
  const widths = table[0]!.map((_, column) => Math.max(...table.map(row => oneLine(row[column]!).length)))
  const lines = table.map(row => `  ${row.map((cell, column) => column === 0 ? oneLine(cell).padStart(widths[column]!) : oneLine(cell).padEnd(widths[column]!)).join('  ').trimEnd()}`)

  const found = accessReviewFindings(review)
  return [
    `Access review of ${plural(review.users.length, 'account', 'accounts')}, ${review.generatedAt}`,
    '',
    ...lines,
    '',
    `${plural(found.withoutMfa, 'account has', 'accounts have')} no second factor.`,
    `${plural(found.neverSignedIn, 'account has', 'accounts have')} never signed in.`,
    `${plural(found.stale, 'account has', 'accounts have')} not signed in for more than ${STALE_AFTER_DAYS} days.`,
    `${plural(found.disabled, 'account is', 'accounts are')} disabled and cannot sign in.`,
    '',
  ].join('\n')
}

export function accessReviewCommand(buddy: CLI): void {
  buddy
    .command('access:review', 'List every account with its roles, direct permissions, second factors, last sign-in and whether it is disabled, for an access review')
    .option('--json', 'Print the review as JSON', { default: false })
    .option('--csv', 'Print the review as CSV, for a spreadsheet', { default: false })
    .example('buddy access:review')
    .example('buddy access:review --csv > access-review.csv')
    .example('NODE_ENV=production buddy access:review --json')
    .action(async (options: { json?: boolean, csv?: boolean }) => {
      if (options.json && options.csv) {
        await log.error('Pick one of --json and --csv.')
        process.exit(ExitCode.InvalidArgument)
      }

      // It lists. Disabling an account (`buddy user:disable`) or removing a
      // role is a person's decision.
      const { accessReview } = await import('@stacksjs/auth')
      const review = await accessReview()
      process.stdout.write(options.json ? `${JSON.stringify(review, null, 2)}\n` : options.csv ? accessReviewCsv(review) : formatAccessReview(review))
      await log.flush()
      process.exit(ExitCode.Success)
    })
}
