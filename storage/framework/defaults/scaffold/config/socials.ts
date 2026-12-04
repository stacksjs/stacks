import type { SocialsConfig } from '@stacksjs/types'

/**
 * **Socials Configuration**
 *
 * Define the named identities this application posts as. Credentials are read
 * from the environment as `SOCIALS_<IDENTITY>_<PLATFORM>_<FIELD>`.
 */
export default {
  identities: {},
} satisfies SocialsConfig
