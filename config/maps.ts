import type { MapsConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

/**
 * **Maps Configuration**
 *
 * The geocoding driver `@stacksjs/maps` (and commerce's delivery geocoding)
 * uses. Switch providers here, or with `MAPS_DRIVER`, with no code change:
 *
 * - `nominatim`: OpenStreetMap, no account. One request a second and no
 *   search-as-you-type, by its usage policy.
 * - `photon`: OpenStreetMap, no account, with typeahead. No address verify.
 * - `mapshq`: every operation (search, suggest, retrieve, reverse, verify).
 *   `buddy hq:connect mapshq` writes `MAPSHQ_KEY`.
 *
 * Wherever results are shown, show the driver's attribution too
 * (`Geocoder.resolve()` then `.driver.attribution`): OpenStreetMap's licence
 * requires it.
 */
export default {
  driver: env.MAPS_DRIVER || 'nominatim',
  language: 'en',

  drivers: {
    mapshq: {
      key: env.MAPSHQ_KEY || undefined,
      url: env.MAPSHQ_API_URL || undefined,
    },
    nominatim: {
      // Name the app and a contact: Nominatim blocks generic agents.
      userAgent: undefined,
    },
    photon: {},
  },
} satisfies MapsConfig
