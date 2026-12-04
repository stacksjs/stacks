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
}

const SOC2: Readonly<ComplianceDefaults> = Object.freeze({
  // 366 covers a leap year, so "at least one year" holds on any date.
  auditRetentionDays: 366,
})

const HIPAA: Readonly<ComplianceDefaults> = Object.freeze({
  // Everything SOC 2 sets, then HIPAA's own values.
  ...SOC2,
  // Six years plus the two leap days they can contain.
  auditRetentionDays: 6 * 365 + 2,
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
