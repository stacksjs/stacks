import type { ComplianceConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

/**
 * **Compliance**
 *
 * The standard this app is held to. `false` changes nothing. `'soc2'` turns
 * on the defaults a SOC 2 audit looks for; `'hipaa'` sets everything `'soc2'`
 * does plus what the HIPAA Security Rule adds, for an app that stores
 * protected health information.
 *
 * A profile only fills in settings you leave unset: anything you write
 * explicitly in another config file still wins. See docs/compliance/profile.md.
 *
 * `buddy compliance:check` reports what the app still needs for this
 * standard, and exits non-zero on a gap so a deploy can gate on it.
 *
 * `secureframe` sends the accounts and the evidence bundle to Secureframe
 * (`buddy compliance:sync secureframe`, daily once the key and secret are
 * set). It is a dry run until a connection or a test is mapped. See
 * docs/compliance/secureframe.md.
 */
export default {
  profile: false,

  secureframe: {
    apiKey: env.SECUREFRAME_API_KEY,
    apiSecret: env.SECUREFRAME_API_SECRET,
    connectionId: env.SECUREFRAME_CONNECTION_ID,
    // vendorName: 'My App',
    tests: {
      // 'authentication': '<test key or id>',
    },
  },
} satisfies ComplianceConfig
