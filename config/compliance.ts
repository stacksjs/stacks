import type { ComplianceConfig } from '@stacksjs/types'

/**
 * **Compliance**
 *
 * The standard this app is held to. `false` changes nothing. `'soc2'` turns
 * on the defaults a SOC 2 audit looks for; `'hipaa'` sets everything `'soc2'`
 * does plus what the HIPAA Security Rule adds, for an app that stores
 * protected health information; `'gdpr'` turns on technical and organisational
 * defaults aligned with GDPR (Art. 5, Art. 25, Art. 30 and Art. 32).
 *
 * A profile only fills in settings you leave unset: anything you write
 * explicitly in another config file still wins. See docs/compliance/profile.md.
 *
 * `buddy compliance:check` reports what the app still needs for this
 * standard, and exits non-zero on a gap so a deploy can gate on it.
 */
export default {
  profile: false,
} satisfies ComplianceConfig
