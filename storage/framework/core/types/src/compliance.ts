/**
 * The standard an app is held to (stacksjs/stacks#3599).
 *
 * `false` changes nothing. `'soc2'` turns on the defaults a SOC 2 audit looks
 * for, `'hipaa'` sets everything `'soc2'` does plus what the HIPAA Security
 * Rule adds for protected health information, and `'gdpr'` applies technical
 * and organisational security defaults aligned with GDPR (Art. 5, Art. 25,
 * Art. 30, Art. 32).
 */
export type ComplianceProfile = false | 'soc2' | 'hipaa' | 'gdpr'

export interface ComplianceConfig {
  /**
   * The profile. A setting you write explicitly anywhere in `config/` always
   * wins; the profile only fills in the ones you leave unset.
   *
   * @default false
   */
  profile: ComplianceProfile
}
