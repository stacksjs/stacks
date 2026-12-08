/**
 * The compliance profile resolver (stacksjs/stacks#3599).
 *
 * `config/compliance.ts` names the standard an app is held to. Packages read
 * every setting the profile touches through `complianceDefault()`, which
 * keeps one rule everywhere: a setting the app wrote explicitly wins, one it
 * left unset takes the profile's value, and with no profile it is exactly
 * what it was before profiles existed.
 *
 * Each slice of stacksjs/stacks#3595 adds its setting to `ComplianceDefaults`
 * and its values to the profiles below, so this file is also the list of what
 * a profile changes.
 */
import type { ComplianceProfile } from '@stacksjs/types'
import { config } from './config'

export type { ComplianceProfile }

/** A profile other than `false`. */
export type ComplianceStandard = Exclude<ComplianceProfile, false>

/** Every setting a profile supplies a default for. */
export interface ComplianceDefaults {
  /**
   * Days audit and security-event records are kept before they may be pruned.
   * SOC 2 auditors sample a year of evidence; HIPAA (45 CFR 164.316(b)(2))
   * keeps required documentation for six years.
   */
  auditRetentionDays: number
  /**
   * Days `activities` rows, the `useActivityLog` feed of who changed what,
   * are kept before the daily retention run deletes them. A profile keeps
   * them as long as the audit trail they help reconstruct.
   */
  activityRetentionDays: number
  /**
   * Days `requests` rows (`server.captureRequests`) are kept before the daily
   * retention run deletes them. They are the access log an auditor samples
   * (SOC 2 CC7.2, HIPAA 164.312(b)), so a profile keeps them as long as the
   * audit trail.
   */
  requestRetentionDays: number
  /**
   * Every database dump is encrypted with the backup key, and `db:backup`
   * fails without one rather than write plaintext. SOC 2 CC6.1 and HIPAA
   * 164.312(a)(2)(iv) protect data at rest, and a dump is all of it.
   */
  encryptedBackups: boolean
  /**
   * In production, `db:backup` fails without an offsite destination. SOC 2
   * A1.2 and HIPAA 164.308(a)(7)(ii)(A) ask for copies that survive losing
   * the system they were taken from.
   */
  offsiteBackups: boolean
  /** A backup is taken every day by the scheduler (SOC 2 A1.2, HIPAA 164.308(a)(7)(ii)(A)). */
  scheduledBackups: boolean
  /**
   * The newest backup is restored into a scratch database every month and its
   * row counts checked, with a dated receipt. SOC 2 A1.3 and HIPAA
   * 164.308(a)(7)(ii)(D) ask for recovery that has been tested.
   */
  restoreTests: boolean
  /**
   * A value of an `encrypted` model attribute that does not decrypt fails the
   * read with an `EncryptedAttributeError`, rather than reading as `null`
   * (stacksjs/stacks#3615). A replaced key or a changed value is then a
   * failure someone sees, not data that quietly reads as empty (SOC 2 CC6.1,
   * HIPAA 164.312(c)(1)).
   */
  throwOnDecryptFailure: boolean
  /**
   * Milliseconds a signed-in session may go unused before it stops working
   * (`auth.idleTimeout`), refresh included. HIPAA 164.312(a)(2)(iii) asks for
   * automatic logoff after a period of inactivity; SOC 2 CC6.1 for access
   * that ends. Neither names a number: 15 minutes is the inactivity limit
   * NIST SP 800-63B-4 gives its highest assurance level (section 2.3.3).
   */
  idleTimeout: number
  /**
   * Milliseconds a session may last from sign-in, however often it is
   * refreshed (`auth.sessionLifetime`). Without it a browser that keeps
   * refreshing stays signed in for good. 12 hours is the overall limit
   * NIST SP 800-63B-4 gives its highest assurance level (section 2.3.3).
   */
  sessionLifetime: number
  /**
   * Whether a remember-me cookie may sign a person back in (`auth.rememberMe`).
   * It does so without a password, after the idle timeout or the session
   * lifetime has ended the session, so a profile turns it off.
   */
  rememberMe: boolean
}

// 366 covers a leap year, so "at least one year" holds on any date.
const ONE_YEAR = 366
// Six years plus the two leap days they can contain.
const SIX_YEARS = 6 * 365 + 2
const MINUTE = 60_000
const HOUR = 60 * MINUTE

const SOC2: Readonly<ComplianceDefaults> = Object.freeze({
  auditRetentionDays: ONE_YEAR,
  activityRetentionDays: ONE_YEAR,
  requestRetentionDays: ONE_YEAR,
  encryptedBackups: true,
  offsiteBackups: true,
  scheduledBackups: true,
  restoreTests: true,
  throwOnDecryptFailure: true,
  idleTimeout: 15 * MINUTE,
  sessionLifetime: 12 * HOUR,
  rememberMe: false,
})

const HIPAA: Readonly<ComplianceDefaults> = Object.freeze({
  // Everything SOC 2 sets, then HIPAA's own values.
  ...SOC2,
  auditRetentionDays: SIX_YEARS,
  activityRetentionDays: SIX_YEARS,
  requestRetentionDays: SIX_YEARS,
})

/** What each profile sets. `hipaa` always includes every key `soc2` has. */
export const COMPLIANCE_PROFILES: Readonly<Record<ComplianceStandard, Readonly<ComplianceDefaults>>> = Object.freeze({
  soc2: SOC2,
  hipaa: HIPAA,
})

/**
 * The app's profile. A misspelled one throws: an app that asked for HIPAA
 * must never quietly run with no profile at all.
 */
export function complianceProfile(): ComplianceProfile {
  const profile = (config as { compliance?: { profile?: unknown } }).compliance?.profile ?? false
  if (profile === false || profile === 'soc2' || profile === 'hipaa')
    return profile
  throw new Error(`[config] compliance.profile must be false, 'soc2' or 'hipaa', got ${JSON.stringify(profile)}.`)
}

/**
 * The value to use for a setting a profile can supply.
 *
 * `explicit` is what the app's own config says, `undefined` when it says
 * nothing; any other value, `false` and `0` included, wins. `fallback` is the
 * framework's default without a profile.
 */
export function complianceDefault<K extends keyof ComplianceDefaults>(
  key: K,
  explicit: ComplianceDefaults[K] | undefined,
  fallback: ComplianceDefaults[K],
  profile: ComplianceProfile = complianceProfile(),
): ComplianceDefaults[K] {
  if (explicit !== undefined)
    return explicit
  return profile === false ? fallback : COMPLIANCE_PROFILES[profile][key]
}
