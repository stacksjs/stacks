/**
 * The standard an app is held to (stacksjs/stacks#3599).
 *
 * `false` changes nothing. `'soc2'` turns on the defaults a SOC 2 audit looks
 * for, and `'hipaa'` sets everything `'soc2'` does plus what the HIPAA
 * Security Rule adds, for an app that stores protected health information.
 */
export type ComplianceProfile = false | 'soc2' | 'hipaa'

export interface ComplianceConfig {
  /**
   * The profile. A setting you write explicitly anywhere in `config/` always
   * wins; the profile only fills in the ones you leave unset.
   *
   * @default false
   */
  profile: ComplianceProfile
}
