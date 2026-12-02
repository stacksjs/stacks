import type { AddressConfidence, GeocodeOptions, GeocodingDriver, GeocodingResult, LatLng, PlaceType, StructuredAddress, VerifiedAddress } from '../types'
import { getJson, serialized } from '../http'

/**
 * OpenStreetMap Nominatim: no account needed, which is why it is the default.
 *
 * Its usage policy is honoured here rather than left to a ban: a User-Agent
 * naming the app, and at most one request per second across the process.
 * It forbids search-as-you-type, so there is no `suggest` (or `retrieve`).
 * For volume, run your own instance (`url`) or switch to MapsHQ.
 */

export interface NominatimDriverOptions {
  /** Identifies the app to Nominatim, as its policy requires. Include a contact. */
  userAgent?: string
  /** A self-hosted instance. @default 'https://nominatim.openstreetmap.org' */
  url?: string
  fetch?: typeof fetch
  /** Milliseconds between requests. @default 1000, the public server's limit */
  minIntervalMs?: number
}

export type NominatimPrecision = 'rooftop' | 'street' | 'postal' | 'locality' | 'unknown'

/**
 * What Nominatim matched. The house number under `address` is the signal: a
 * real rooftop hit comes back as `addresstype: "place"`, `type: "house"`, and
 * reading the top level alone scored it `unknown`.
 */
export function nominatimPrecision(entry: Record<string, unknown>): NominatimPrecision {
  const address = (entry.address ?? {}) as Record<string, unknown>
  const addressType = String(entry.addresstype ?? '')
  const type = String(entry.type ?? '')
  const category = String(entry.category ?? entry.class ?? '')
  if (address.house_number || type === 'house' || type === 'building' || addressType === 'building')
    return 'rooftop'
  if (address.road || category === 'highway' || addressType === 'road')
    return 'street'
  if (addressType === 'postcode' || (address.postcode && !address.road))
    return 'postal'
  if (['city', 'town', 'village', 'suburb', 'neighbourhood'].includes(addressType))
    return 'locality'
  return 'unknown'
}

const PLACE_TYPES: Record<NominatimPrecision, PlaceType> = { rooftop: 'address', street: 'address', postal: 'postcode', locality: 'place', unknown: 'poi' }
const RELEVANCE: Record<NominatimPrecision, number> = { rooftop: 1, street: 0.8, postal: 0.5, locality: 0.3, unknown: 0.1 }

function toResult(entry: Record<string, unknown>): GeocodingResult | null {
  const lat = Number(entry.lat)
  const lng = Number(entry.lon)
  if (!Number.isFinite(lat) || !Number.isFinite(lng))
    return null
  const precision = nominatimPrecision(entry)
  const box = Array.isArray(entry.boundingbox) ? (entry.boundingbox as unknown[]).map(Number) : []
  return {
    text: String(entry.display_name ?? ''),
    center: { lat, lng },
    ...(box.length === 4 && box.every(Number.isFinite) ? { bbox: [box[2]!, box[0]!, box[3]!, box[1]!] as [number, number, number, number] } : {}),
    placeType: PLACE_TYPES[precision],
    // Nominatim's `importance` scores notability, not match quality, so
    // relevance comes from what was matched.
    relevance: RELEVANCE[precision],
    properties: { precision, address: entry.address ?? {}, osmType: entry.osm_type, osmId: entry.osm_id },
  }
}

function common(url: URL, options: GeocodeOptions): void {
  url.searchParams.set('format', 'jsonv2')
  url.searchParams.set('addressdetails', '1')
  if (options.language)
    url.searchParams.set('accept-language', options.language)
}

export function nominatimDriver(options: NominatimDriverOptions = {}): GeocodingDriver {
  const base = (options.url ?? 'https://nominatim.openstreetmap.org').replace(/\/+$/, '')
  const userAgent = options.userAgent ?? `${process.env.APP_NAME ?? 'Stacks'} (${process.env.APP_URL ?? 'stacks-app'})`
  const limited = serialized(options.minIntervalMs ?? 1000)
  const get = (url: URL, signal?: AbortSignal) => limited(() => getJson<unknown>('nominatim', url, { headers: { 'user-agent': userAgent }, signal, fetch: options.fetch }))

  async function search(query: string, opts: GeocodeOptions): Promise<GeocodingResult[]> {
    if (!query.trim())
      return []
    const url = new URL(`${base}/search`)
    url.searchParams.set('q', query)
    url.searchParams.set('limit', String(opts.limit ?? 5))
    common(url, opts)
    if (opts.countries?.length)
      url.searchParams.set('countrycodes', opts.countries.map(c => c.toLowerCase()).join(','))
    if (opts.bbox) {
      url.searchParams.set('viewbox', opts.bbox.join(','))
      url.searchParams.set('bounded', '1')
    }
    const body = await get(url, opts.signal)
    return (Array.isArray(body) ? body : []).map(entry => toResult(entry as Record<string, unknown>)).filter((r): r is GeocodingResult => r !== null)
  }

  return {
    name: 'nominatim',
    attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
    search,
    async reverse(point: LatLng, opts: GeocodeOptions) {
      const url = new URL(`${base}/reverse`)
      url.searchParams.set('lat', String(point.lat))
      url.searchParams.set('lon', String(point.lng))
      common(url, opts)
      const body = await get(url, opts.signal) as Record<string, unknown> | null
      const result = body && !body.error ? toResult(body) : null
      return result ? [result] : []
    },
    async verify(address: StructuredAddress, opts: GeocodeOptions): Promise<VerifiedAddress | null> {
      const [result] = await search([address.line, address.city, address.region, address.postalCode, address.country].filter(Boolean).join(', '), { ...opts, limit: 1, countries: address.country ? [address.country] : opts.countries })
      const precision = result?.properties?.precision as NominatimPrecision | undefined
      if (!result || (precision !== 'rooftop' && precision !== 'street'))
        return null
      const found = (result.properties?.address ?? {}) as Record<string, string>
      return {
        line: [found.house_number, found.road].filter(Boolean).join(' ') || address.line,
        city: found.city ?? found.town ?? found.village ?? address.city,
        postalCode: found.postcode ?? address.postalCode,
        latitude: result.center.lat,
        longitude: result.center.lng,
        source: 'nominatim',
        confidence: (precision === 'rooftop' ? 'rooftop' : 'street') satisfies AddressConfidence,
        ...(found.state ?? address.region ? { region: found.state ?? address.region } : {}),
        ...(found.country_code ?? address.country ? { country: (found.country_code ?? address.country)!.toUpperCase() } : {}),
      }
    },
  }
}
