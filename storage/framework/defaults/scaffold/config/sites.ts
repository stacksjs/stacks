import type { SitesConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

/**
 * **Sites Configuration**
 *
 * Request-level multi-site tenancy: one deployment serving many public web
 * properties, resolved per request from the Host header. Off by default.
 */
export default {
  enabled: false,

  baseDomain: env.APP_URL ?? '__APP_TAG_PREFIX__.localhost',

  platformHosts: ['localhost', '__APP_TAG_PREFIX__.localhost'],

  strict: false,

  trustProxyHost: true,

  cacheTtlSeconds: 60,
} satisfies SitesConfig
