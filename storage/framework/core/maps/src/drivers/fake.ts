import type { GeocodeOptions, GeocodingDriver, GeocodingOperation, GeocodingResult, GeocodingSuggestion, LatLng, StructuredAddress, VerifiedAddress } from '../types'

/** A place the fake driver knows. */
export interface FakePlace {
  id: string
  result: GeocodingResult
  /** Shown by `suggest`. Defaults to the result's text. */
  secondaryText?: string
  /** What `verify` answers for an address on this line. */
  verified?: Omit<VerifiedAddress, 'source'>
}

export interface FakeGeocodingDriver extends GeocodingDriver {
  /** Every call, in order, with the options it got. */
  readonly calls: Array<{ operation: GeocodingOperation, input: unknown, options: GeocodeOptions }>
}

const distance = (a: LatLng, b: LatLng) => Math.hypot(a.lat - b.lat, a.lng - b.lng)

/**
 * A driver that answers from a list of places, for tests: no network, every
 * operation, and a record of each call. `search`/`suggest` match on the text,
 * `reverse` answers the nearest place, `verify` matches the address line.
 */
export function fakeGeocodingDriver(places: readonly FakePlace[] = [], options: { name?: string } = {}): FakeGeocodingDriver {
  const calls: FakeGeocodingDriver['calls'] = []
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
