import type { AnalyticsConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

/**
 * AnalyticsHQ is Stacks' first-party analytics driver. Set `ANALYTICSHQ_SITE_ID`
 * to the site id from your AnalyticsHQ app to enable it. An empty site id emits
 * no tracking tags.
 */
export default {
  driver: 'analyticshq',
  environments: ['production', 'staging'],

  // Put the driver's tag in every page's <head> for you, rather than rendering
  // `getAnalyticsHead(analytics)` in a layout. Paths in `injectHeadExcept`
  // (default: the dashboard) get none, and a page that already loads the
  // script is left alone with a warning.
  injectHead: false,

  drivers: {
    analyticshq: {
      siteId: env.ANALYTICSHQ_SITE_ID || '',
    },
  },
} satisfies AnalyticsConfig
