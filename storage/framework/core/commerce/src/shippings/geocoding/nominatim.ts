import type { GeocodingDriver as MapsGeocodingDriver, GeocodingResult } from '@stacksjs/maps'
import type { GeocodePrecision, GeocodeQuery, GeocodeResult, GeocodingDriver } from './types'
import { nominatimDriver as mapsNominatimDriver, UnsupportedGeocodingOperationError } from '@stacksjs/maps'
import { formatQuery, PRECISION_RANK } from './types'

/**
 * Delivery geocoding over `@stacksjs/maps` (stacksjs/stacks#3564).
 *
 * The providers live in `@stacksjs/maps` now, chosen by `config/maps.ts`.
 * Commerce keeps its one-method `GeocodingDriver` (an address in, one point
 * with a precision out), so this adapts any maps driver to it.
 */

const CONFIDENCE: Record<GeocodePrecision, number> = { rooftop: 1, street: 0.8, postal: 0.5, locality: 0.3, unknown: 0.1 }

function precisionOf(result: GeocodingResult): GeocodePrecision {
  const reported = result.properties?.precision
  if (typeof reported === 'string' && reported in PRECISION_RANK)
    return reported as GeocodePrecision

  switch (result.placeType) {
    case 'address': return 'street'
    case 'postcode': return 'postal'
    case 'place':
    case 'district': return 'locality'
    default: return 'unknown'
  }
}

/** A commerce geocoding driver over a `@stacksjs/maps` driver. */
export function fromMapsDriver(driver: MapsGeocodingDriver): GeocodingDriver {
  return {
    name: driver.name,
    async geocode(query: GeocodeQuery): Promise<GeocodeResult | null> {
      if (!driver.search)
        throw new UnsupportedGeocodingOperationError(driver.name, 'search')

      const search = formatQuery(query)
      if (!search)
        return null

      const [first] = await driver.search(search, { limit: 1, ...(query.country ? { countries: [query.country] } : {}) })
      if (!first)
        return null

      const precision = precisionOf(first)
      return {
        latitude: first.center.lat,
        longitude: first.center.lng,
        formatted: first.text || search,
        // Precision, not the provider's notability score, is the honest
        // signal of whether a driver can deliver there.
        confidence: CONFIDENCE[precision],
        precision,
        provider: driver.name,
      }
    },
  }
}

export interface NominatimOptions {
  /**
   * Identifies your application to Nominatim, per their usage policy. Include
   * a contact address: they use it to reach you before blocking you.
   */
  userAgent?: string
  /** The search endpoint of a self-hosted instance, e.g. `https://nominatim.example/search`. */
  endpoint?: string
}

/**
 * OpenStreetMap Nominatim, through `@stacksjs/maps` (which keeps its
 * one-request-a-second limit and User-Agent). Kept for code that builds the
 * driver itself; `config/maps.ts` is the way to choose one.
 */
export function nominatimDriver(options: NominatimOptions = {}): GeocodingDriver {
  return fromMapsDriver(mapsNominatimDriver({
    userAgent: options.userAgent,
    url: options.endpoint?.replace(/\/search\/?$/, ''),
  }))
}
