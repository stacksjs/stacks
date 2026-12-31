/**
 * The checks a new password goes through (stacksjs/stacks#3604): its length,
 * the breach check and the account's history, as `./password-policy` says.
 *
 * `register()`, a reset link and `changePassword()` run them, so every caller
 * of those is held to the policy, not only the default actions. Length and
 * the breach check say nothing about any account and run first. The history
 * compares the password with the account's own hashes, so it runs only once
 * the caller has shown it may set the password: the current password for a
 * change, a live link for a reset. Asked earlier, it would tell anyone
 * whether a guess was one of the account's passwords.
 */
import type { BreachedPasswordService, PasswordPolicy } from './password-policy'
import { createHash } from 'node:crypto'
import { db, mutationCount, sqlDateTime, tableExists } from '@stacksjs/database/runtime'
import { HttpError } from '@stacksjs/error-handling'
import { log } from '@stacksjs/logging'
import { verifyHash } from '@stacksjs/security'
import { passwordPolicy } from './password-policy'

/** The table an account's replaced password hashes are kept in, created with the auth tables. */
export const PASSWORD_HISTORY_TABLE = 'password_histories'

/** Which rule refused a password. */
export type PasswordRule = 'min-length' | 'max-length' | 'blank' | 'breached' | 'reused'

export interface PasswordProblem {
  rule: PasswordRule
  /** What to tell the person choosing the password. */
  message: string
}

/** What the person choosing a password is told when `rule` refuses it. */
export function passwordRuleMessage(rule: PasswordRule, policy: PasswordPolicy = passwordPolicy()): string {
  switch (rule) {
    case 'min-length':
      return `Password must be at least ${policy.minLength} characters.`
    case 'max-length':
      return `Password must be at most ${policy.maxLength} characters.`
    case 'blank':
      return 'Password cannot be blank or spaces only.'
    case 'breached':
      return 'This password has appeared in a data breach, so it is easy to guess. Choose a different one.'
    case 'reused':
      return policy.history <= 1
        ? 'Choose a password different from your current one.'
        : `Choose a password different from your last ${policy.history} passwords.`
  }
}

/**
 * A password the policy refused, as a 422 whose message is the policy's and
 * whose `details.rule` says which rule refused it.
 */
export class PasswordPolicyError extends HttpError {
  readonly rule: PasswordRule

  constructor(problem: PasswordProblem) {
    super(422, problem.message, { rule: problem.rule })
    this.rule = problem.rule
  }
}

/**
 * Characters as a person counts them: Unicode code points, which is how NIST
 * SP 800-63B counts a password's length. A string longer than twice the most
 * characters any password may have is past that limit however it is counted.
 */
function characterCount(password: string, maxLength: number): number {
  return password.length > maxLength * 2 ? password.length : [...password].length
}

/** One line of a range answer: the rest of a SHA-1 hash, and how often it was seen. */
const RANGE_LINE = /^[0-9A-F]{35}:\d+$/i

/**
 * Whether `password` has appeared in a data breach, as `service` knows it:
 * `true` or `false`, or `null` when the service could not answer.
 *
 * The service is sent the first five characters of the password's SHA-1
 * hash and nothing else: not the password, not the rest of its hash, not the
 * account (k-anonymity). It answers with every hash it knows under that
 * prefix, and the match is made here. `Add-Padding` asks it to add entries
 * seen zero times, so the size of the answer says nothing about the prefix.
 *
 * A service that cannot answer in time, answers with an error, or answers
 * with something that is not a range answer is logged, and the password is
 * let through: a breach corpus being unreachable should not stop people
 * signing up or resetting a password.
 */
export async function breachedPassword(password: string, service: BreachedPasswordService): Promise<boolean | null> {
  // security-ignore: code/weak-hash SHA-1 is the range API's own format, used for the lookup only, never to store or compare a password
  const digest = createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase()

  try {
    const response = await fetch(`${service.endpoint}${digest.slice(0, 5)}`, {
      headers: { 'Add-Padding': 'true', 'User-Agent': 'Stacks' },
      redirect: 'error',
      signal: AbortSignal.timeout(service.timeoutMs),
    })
    if (!response.ok)
      throw new Error(`it answered ${response.status}`)

    const lines = (await response.text()).split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    if (!lines.every(line => RANGE_LINE.test(line)))
      throw new Error('its answer is not a list of hash suffixes')

    const suffix = digest.slice(5)
    return lines.some(line => line.slice(0, 35).toUpperCase() === suffix && Number(line.slice(36)) > 0)
  }
  catch (error) {
    const host = new URL(service.endpoint).host
    log.warn(`[auth] The breached-password check could not reach ${host} (${error instanceof Error ? error.message : String(error)}). The password was accepted without it.`)
    return null
  }
}

/**
 * The first rule `password` breaks of those that need no account: its length,
 * then the breach check. `null` when it meets them.
 */
export async function passwordProblem(password: unknown, policy: PasswordPolicy = passwordPolicy()): Promise<PasswordProblem | null> {
  const length = typeof password === 'string' ? characterCount(password, policy.maxLength) : 0
  if (length < policy.minLength)
    return { rule: 'min-length', message: passwordRuleMessage('min-length', policy) }
  if (typeof password === 'string' && password.trim().length === 0)
    return { rule: 'blank', message: passwordRuleMessage('blank', policy) }
  if (length > policy.maxLength)
    return { rule: 'max-length', message: passwordRuleMessage('max-length', policy) }
  if (policy.breached && await breachedPassword(password as string, policy.breached) === true)
    return { rule: 'breached', message: passwordRuleMessage('breached', policy) }

  return null
}

/**
 * Said when the history table is not there: an app that upgraded and has not
 * run `buddy migrate` yet. The table is looked up in the catalog first, so no
 * statement fails inside the caller's transaction to find out.
 */
function warnNoHistoryTable(consequence: string): void {
  log.warn(`[auth] ${PASSWORD_HISTORY_TABLE} does not exist, so ${consequence}. Run \`buddy migrate\` to create it.`)
}

/**
 * Whether `password` is one of the account's latest `policy.history`
 * passwords: `currentHash`, the one it has now, and the hashes it replaced.
 *
 * Ask only once the caller has shown it may set the password, as the module
 * comment says.
 */
export async function reusesRecentPassword(userId: number, password: string, currentHash: unknown, policy: PasswordPolicy = passwordPolicy()): Promise<boolean> {
  if (policy.history < 1)
    return false

  const hashes: string[] = typeof currentHash === 'string' && currentHash !== '' ? [currentHash] : []
  if (policy.history > 1 && !await tableExists(PASSWORD_HISTORY_TABLE))
    warnNoHistoryTable('a new password is compared with the current one only')
  else if (policy.history > 1) {
    const rows = await db.selectFrom(PASSWORD_HISTORY_TABLE)
      .select(['password'])
      .where('user_id', '=', userId)
      .orderBy('id', 'desc')
      .limit(policy.history - 1)
      .execute() as Array<{ password?: unknown }>

    for (const row of rows) {
      if (typeof row.password === 'string' && row.password !== '')
        hashes.push(row.password)
    }
  }

  const matches = await Promise.all(hashes.map(hash => verifyHash(password, hash).catch(() => false)))
  return matches.includes(true)
}

/**
 * Keep `replacedHash`, the hash a change or a reset is replacing, in the
 * account's history, and delete what the history no longer needs. It keeps
 * `history - 1` hashes, since the current password is on the account itself,
 * so with no history it keeps none and removes any left from before. Call it
 * in the transaction that replaces the password.
 */
export async function rememberReplacedPassword(userId: number, replacedHash: unknown, policy: PasswordPolicy = passwordPolicy()): Promise<void> {
  const keep = Math.max(0, policy.history - 1)

  if (!await tableExists(PASSWORD_HISTORY_TABLE)) {
    if (keep > 0)
      warnNoHistoryTable('the replaced password is not kept in the history')
    return
  }

  if (keep === 0) {
    await db.deleteFrom(PASSWORD_HISTORY_TABLE).where('user_id', '=', userId).execute()
    return
  }

  if (typeof replacedHash === 'string' && replacedHash !== '')
    await db.insertInto(PASSWORD_HISTORY_TABLE).values({ user_id: userId, password: replacedHash, created_at: sqlDateTime() } as never).execute()
  const newest = await db.selectFrom(PASSWORD_HISTORY_TABLE)
    .select(['id'])
    .where('user_id', '=', userId)
    .orderBy('id', 'desc')
    .limit(keep)
    .execute() as Array<{ id: unknown }>
  if (newest.length === keep)
    await db.deleteFrom(PASSWORD_HISTORY_TABLE).where('user_id', '=', userId).where('id', '<', Number(newest.at(-1)!.id)).execute()
}

/** Delete every hash kept in the account's history, as erasing the account does. Returns how many. */
export async function forgetPasswordHistory(userId: number): Promise<number> {
  if (!await tableExists(PASSWORD_HISTORY_TABLE))
    return 0

  return mutationCount(await db.deleteFrom(PASSWORD_HISTORY_TABLE).where('user_id', '=', userId).execute())
}
