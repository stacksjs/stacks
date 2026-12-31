/**
 * What a new password must meet (stacksjs/stacks#3604), read from config
 * alone.
 *
 * `auth.passwordPolicy` in config/auth.ts: a minimum length, a breach check
 * and a history. A rule the app left unset follows the compliance profile, so
 * every reader goes through {@link passwordPolicy}; `config.auth.passwordPolicy`
 * itself says nothing under a profile. This module imports nothing but
 * config, as `./session-policy` and `./mfa-policy` do, so `buddy
 * compliance:check` can read the policy without loading the database. The
 * checks are in `./password-checks`.
 */
import type { ComplianceProfile } from '@stacksjs/types'
import { complianceDefault, complianceProfile, config, isLocalHost } from '@stacksjs/config'

/** The fewest characters any new password may have, what the framework always asked. */
export const PASSWORD_MIN_LENGTH_FLOOR = 8

/** The most characters a password may have. */
export const PASSWORD_MAX_LENGTH = 255

/** The longest history the policy keeps, as Windows' "Enforce password history" does. */
export const PASSWORD_HISTORY_LIMIT = 24

/** The range service `breached: true` asks. */
export const BREACHED_PASSWORDS_ENDPOINT = 'https://api.pwnedpasswords.com/range/'

const DEFAULT_BREACH_TIMEOUT_MS = 3000
const MAX_BREACH_TIMEOUT_MS = 60_000
const SETTINGS = ['minLength', 'breached', 'history'] as const

/** A range service that answers which password hashes it knows under a 5-character prefix. */
export interface BreachedPasswordService {
  /** The service's base URL, ending in `/`. The hash prefix is appended to it. */
  endpoint: string
  /** How long to wait for an answer before letting the password through. */
  timeoutMs: number
}

/** The policy in force: what config/auth.ts says, and the profile for what it leaves unset. */
export interface PasswordPolicy {
  /** The fewest characters, counted as Unicode code points. */
  minLength: number
  /** The most characters. */
  maxLength: number
  /** The service a new password is checked with, or `false` for no check. */
  breached: BreachedPasswordService | false
  /** How many of the account's latest passwords, the current one included, a new one may not repeat. */
  history: number
}

/** The part of `config.auth` the policy reads. */
export interface PasswordPolicySettings {
  passwordPolicy?: unknown
}

function misread(setting: string, expected: string, value: unknown): Error {
  return new Error(`[auth] auth.passwordPolicy${setting} must be ${expected}, got ${JSON.stringify(value) ?? String(value)}.`)
}

function wholeNumber(value: unknown, low: number, high: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= low && value <= high
}

function breachedService(value: unknown, profile: ComplianceProfile): BreachedPasswordService | false {
  const fallback = { endpoint: BREACHED_PASSWORDS_ENDPOINT, timeoutMs: DEFAULT_BREACH_TIMEOUT_MS }
  if (value === undefined || value === null)
    return complianceDefault('breachedPasswords', undefined, false, profile) ? fallback : false
  if (typeof value === 'boolean')
    return value ? fallback : false
  if (typeof value !== 'object' || Array.isArray(value))
    throw misread('.breached', 'true, false or { endpoint, timeout }', value)

  const extra = Object.keys(value).filter(key => key !== 'endpoint' && key !== 'timeout')
  if (extra.length > 0)
    throw misread('.breached', 'true, false or { endpoint, timeout }', value)

  const { endpoint, timeout } = value as { endpoint?: unknown, timeout?: unknown }
  let base = fallback.endpoint

  if (endpoint !== undefined) {
    let url: URL | undefined
    try { url = typeof endpoint === 'string' ? new URL(endpoint) : undefined }
    catch { url = undefined }
    if (!url || url.search || url.hash)
      throw misread('.breached.endpoint', 'a URL with no query or fragment, to which the hash prefix is appended', endpoint)
    // Plain HTTP would let anyone on the path answer "never breached".
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalHost(url.hostname)))
      throw misread('.breached.endpoint', 'an https:// URL, or http:// on this machine', endpoint)

    base = url.href.endsWith('/') ? url.href : `${url.href}/`
  }

  if (timeout !== undefined && !wholeNumber(timeout, 1, MAX_BREACH_TIMEOUT_MS))
    throw misread('.breached.timeout', `a whole number of milliseconds from 1 to ${MAX_BREACH_TIMEOUT_MS}`, timeout)

  return { endpoint: base, timeoutMs: timeout === undefined ? DEFAULT_BREACH_TIMEOUT_MS : timeout }
}

/**
 * The password policy in force.
 *
 * Without a profile, and with nothing set, it is what the framework always
 * asked: 8 to 255 characters. A profile asks for 12 characters, the breach
 * check and a history of 5. A rule the app set wins, `false` and `0`
 * included. Anything the framework cannot read throws, naming the setting,
 * so a typo never weakens the policy.
 */
export function passwordPolicy(auth: PasswordPolicySettings | undefined = config.auth, profile: ComplianceProfile = complianceProfile()): PasswordPolicy {
  const raw = auth?.passwordPolicy
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw)))
    throw misread('', `an object with ${SETTINGS.join(', ')}`, raw)

  const settings = (raw ?? {}) as Record<string, unknown>
  const unknown = Object.keys(settings).filter(key => !(SETTINGS as readonly string[]).includes(key))
  if (unknown.length > 0)
    throw new Error(`[auth] auth.passwordPolicy has no ${unknown.map(key => `\`${key}\``).join(', ')}: its settings are ${SETTINGS.join(', ')}.`)

  const { minLength, history } = settings
  const setMinLength = minLength === undefined || minLength === null ? undefined : minLength
  if (setMinLength !== undefined && !wholeNumber(setMinLength, PASSWORD_MIN_LENGTH_FLOOR, PASSWORD_MAX_LENGTH))
    throw misread('.minLength', `a whole number from ${PASSWORD_MIN_LENGTH_FLOOR} to ${PASSWORD_MAX_LENGTH}`, setMinLength)

  const setHistory = history === undefined || history === null ? undefined : history
  if (setHistory !== undefined && !wholeNumber(setHistory, 0, PASSWORD_HISTORY_LIMIT))
    throw misread('.history', `a whole number from 0 to ${PASSWORD_HISTORY_LIMIT}`, setHistory)

  return {
    minLength: complianceDefault('passwordMinLength', setMinLength, PASSWORD_MIN_LENGTH_FLOOR, profile),
    maxLength: PASSWORD_MAX_LENGTH,
    breached: breachedService(settings.breached, profile),
    history: complianceDefault('passwordHistory', setHistory, 0, profile),
  }
}
