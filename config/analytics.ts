import type { AnalyticsConfig } from '@stacksjs/types'
import services from './services'

const analyticsUrl = services.analyticshq.url.replace(/\/+$/, '')

/**
 * **Analytics Configuration**
 *
 * This configuration defines all of your Analytics options. Because Stacks is fully-typed, you
 * may hover any of the options below and the definitions will be provided. In case you
 * have any questions, feel free to reach out via Discord or GitHub Discussions.
 */
export default {
  driver: 'analyticshq',
  environments: ['production', 'staging'],

  // Put the driver's tag in every page's <head> for you, rather than rendering
  // `getAnalyticsHead(analytics)` in a layout. Paths in `injectHeadExcept`
  // (default: the dashboard) get none, and a page that already loads the
  // script is left alone with a warning.
  injectHead: true,

  drivers: {
    analyticshq: {
      siteId: services.analyticshq.project || '69c8bfbf9ceec19f6f41c06d',
      ...(analyticsUrl !== 'https://analyticshq.org' ? { scriptUrl: `${analyticsUrl}/script.js` } : {}),
    },
  },
} satisfies AnalyticsConfig
