import type { GeocodeOptions, GeocodingDriver, GeocodingResult, GeocodingSuggestion, LatLng, PlaceType } from '../types'
import { assertValidLatLng, createTtlCache, getJson, isValidLatLng } from '../http'

/**
 * Photon (Komoot): keyless, built on OpenStreetMap, and made for
 * search-as-you-type, so it has `suggest` where Nominatim does not. No
 * `retrieve` (suggestions carry their point) and no `verify`.
 */

export interface PhotonDriverOptions {
  /** A self-hosted instance. @default 'https://photon.komoot.io' */
  url?: string
  fetch?: typeof fetch
  /** Cache TTL in milliseconds (0 to disable). @default 60000 */
  cacheTtlMs?: number
  /** Maximum cached entries. @default 256 */
  cacheMaxEntries?: number
}

interface PhotonFeature {
  geometry?: { coordinates?: [number, number] }
  properties?: Record<string, unknown> & { name?: string, street?: string, housenumber?: string, city?: string, state?: string, country?: string, postcode?: string, type?: string, osm_type?: string, osm_id?: number, extent?: [number, number, number, number] }
}

const TYPES: Record<string, PlaceType> = { house: 'address', street: 'address', city: 'place', locality: 'place', district: 'district', county: 'district', state: 'region', country: 'country', postcode: 'postcode' }

function label(p: NonNullable<PhotonFeature['properties']>): { main: string, secondary: string } {
  const street = [p.street, p.housenumber].filter(Boolean).join(' ')
  const main = p.name ?? (street || p.city || p.state || p.country || '')
  const secondary = [p.name && street ? street : undefined, p.postcode, p.city !== main ? p.city : undefined, p.state, p.country].filter(Boolean).join(', ')
  return { main: String(main), secondary }
}

function toResult(feature: PhotonFeature): GeocodingResult | null {
  const [lng, lat] = feature.geometry?.coordinates ?? []
  if (lat === undefined || lng === undefined || !isValidLatLng({ lat, lng }))
    return null

  const p = feature.properties ?? {}
  const { main, secondary } = label(p)
  const precision = p.housenumber ? 'rooftop' : p.street || p.type === 'street' ? 'street' : p.type === 'postcode' ? 'postal' : p.type === 'city' ? 'locality' : 'unknown'
  const validExtent = Array.isArray(p.extent) && p.extent.length === 4 && p.extent.every(Number.isFinite)
  return {
    text: secondary ? `${main}, ${secondary}` : main,
    center: { lat, lng },
    ...(validExtent ? { bbox: [p.extent![0], p.extent![3], p.extent![2], p.extent![1]] as [number, number, number, number] } : {}),
    placeType: TYPES[String(p.type)] ?? 'poi',
    properties: { ...p, precision },
  }
}

export function photonDriver(options: PhotonDriverOptions = {}): GeocodingDriver {
  const base = (options.url ?? 'https://photon.komoot.io').replace(/\/+$/, '')
  const cacheTtlMs = options.cacheTtlMs ?? 60_000
  const cache = cacheTtlMs > 0
    ? createTtlCache<string, unknown>({ ttlMs: cacheTtlMs, maxEntries: options.cacheMaxEntries ?? 256 })
    : undefined

  const params = (url: URL, opts: GeocodeOptions, defaultLimit: number) => {
    const requestedLimit = opts.limit ?? defaultLimit
    const hasCountries = Boolean(opts.countries?.length)
    // Photon does not natively support ISO country filtering; overfetch intelligently
    // when countries are specified so server truncation doesn't drop matching entries.
    const fetchLimit = hasCountries ? Math.min(50, Math.max(requestedLimit * 5, 25)) : requestedLimit
    url.searchParams.set('limit', String(fetchLimit))
    if (opts.language)
      url.searchParams.set('lang', opts.language)

    if (opts.proximity) {
      assertValidLatLng(opts.proximity)
      url.searchParams.set('lat', String(opts.proximity.lat))
      url.searchParams.set('lon', String(opts.proximity.lng))
    }

    if (opts.bbox)
      url.searchParams.set('bbox', opts.bbox.join(','))
  }
  const features = async (url: URL, opts: GeocodeOptions, defaultLimit: number): Promise<GeocodingResult[]> => {
    const body = await getJson<{ features?: PhotonFeature[] }>('photon', url, { signal: opts.signal, fetch: options.fetch, cache, cacheTtlMs })
    const results = (body.features ?? []).map(toResult).filter((r): r is GeocodingResult => r !== null)
    const countries = opts.countries?.map(c => c.toUpperCase())
    const requestedLimit = opts.limit ?? defaultLimit

    if (countries?.length) {
      return results
        .filter(r => countries.includes(String(r.properties?.countrycode ?? '').toUpperCase()))
        .slice(0, requestedLimit)
    }

    return results.slice(0, requestedLimit)
  }
  const search = async (query: string, opts: GeocodeOptions) => {
    if (!query.trim())
      return []

    const url = new URL(`${base}/api`)
    url.searchParams.set('q', query)
    params(url, opts, 5)
    return await features(url, opts, 5)
  }
  return {
    name: 'photon',
    attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
    search,
    async suggest(query: string, opts: GeocodeOptions): Promise<GeocodingSuggestion[]> {
      return (await search(query, opts)).map((result) => {
        const p = result.properties ?? {}
        const { main, secondary } = label(p as NonNullable<PhotonFeature['properties']>)
        return { id: `${String(p.osm_type ?? '')}${String(p.osm_id ?? '')}` || result.text, text: main, ...(secondary ? { secondaryText: secondary } : {}), placeType: result.placeType, center: result.center, properties: p }
      })
    },
    async reverse(point: LatLng, opts: GeocodeOptions) {
      assertValidLatLng(point)
      const url = new URL(`${base}/reverse`)
      params(url, opts, 1)
      url.searchParams.set('lat', String(point.lat))
      url.searchParams.set('lon', String(point.lng))
      return await features(url, opts, 1)
    },
  }
}
