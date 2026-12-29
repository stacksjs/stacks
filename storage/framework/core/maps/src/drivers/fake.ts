import type { GeocodeOptions, GeocodingDriver, GeocodingResult, GeocodingSuggestion, LatLng, StructuredAddress, VerifiedAddress } from '../types'
import { assertValidLatLng } from '../http'

/** A place the fake driver knows. */
export interface FakePlace {
  id: string
  result: GeocodingResult
  /** Shown by `suggest`. Defaults to the result's text. */
  secondaryText?: string
  /** What `verify` answers for an address on this line. */
  verified?: Omit<VerifiedAddress, 'source'>
}

export type FakeGeocodingCall =
  | { readonly operation: 'search', readonly input: string, readonly options: GeocodeOptions }
  | { readonly operation: 'suggest', readonly input: string, readonly options: GeocodeOptions }
  | { readonly operation: 'retrieve', readonly input: string, readonly options: GeocodeOptions }
  | { readonly operation: 'reverse', readonly input: LatLng, readonly options: GeocodeOptions }
  | { readonly operation: 'verify', readonly input: StructuredAddress, readonly options: GeocodeOptions }

export interface FakeGeocodingDriverOptions {
  name?: string
}

export interface FakeGeocodingDriver extends GeocodingDriver {
  /** Every call, in order, with the options it got. */
  readonly calls: readonly FakeGeocodingCall[]
}

function distance(a: LatLng, b: LatLng): number {
  const toRad = Math.PI / 180
  const dLat = (b.lat - a.lat) * toRad
  const dLng = (b.lng - a.lng) * toRad
  const sinLat = Math.sin(dLat / 2)
  const sinLng = Math.sin(dLng / 2)
  const h = sinLat * sinLat + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * sinLng * sinLng
  // Clamp to [0, 1] so antipodal floating-point drift never yields NaN
  return 2 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))))
}

/**
 * A driver that answers from a list of places, for tests: no network, every
 * operation, and a record of each call. `search`/`suggest` match on the text,
 * `reverse` answers the nearest place, `verify` matches the address line.
 */
export function fakeGeocodingDriver(places: readonly FakePlace[] = [], options: FakeGeocodingDriverOptions = {}): FakeGeocodingDriver {
  const calls: FakeGeocodingCall[] = []
  const matching = (query: string) => places.filter(place => place.result.text.toLowerCase().includes(query.trim().toLowerCase()))
  return {
    name: options.name ?? 'fake',
    calls,
    async search(query: string, opts: GeocodeOptions) {
      calls.push({ operation: 'search', input: query, options: opts })
      return matching(query).slice(0, opts.limit ?? 5).map(place => place.result)
    },
    async suggest(query: string, opts: GeocodeOptions): Promise<GeocodingSuggestion[]> {
      calls.push({ operation: 'suggest', input: query, options: opts })
      return matching(query).slice(0, opts.limit ?? 5).map(place => ({ id: place.id, text: place.result.text, ...(place.secondaryText ? { secondaryText: place.secondaryText } : {}), placeType: place.result.placeType, center: place.result.center }))
    },
    async retrieve(id: string, opts: GeocodeOptions) {
      calls.push({ operation: 'retrieve', input: id, options: opts })
      return places.find(place => place.id === id)?.result ?? null
    },
    async reverse(point: LatLng, opts: GeocodeOptions) {
      assertValidLatLng(point)
      calls.push({ operation: 'reverse', input: point, options: opts })
      return [...places].sort((a, b) => distance(a.result.center, point) - distance(b.result.center, point)).slice(0, opts.limit ?? 1).map(place => place.result)
    },
    async verify(address: StructuredAddress, opts: GeocodeOptions) {
      calls.push({ operation: 'verify', input: address, options: opts })
      const place = places.find(p => p.verified && p.verified.line.toLowerCase() === address.line.trim().toLowerCase())
      return place?.verified ? { ...place.verified, source: options.name ?? 'fake' } : null
    },
  }
}
