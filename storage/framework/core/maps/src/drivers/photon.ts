import type { GeocodeOptions, GeocodingDriver, GeocodingResult, GeocodingSuggestion, LatLng, PlaceType } from '../types'
import { getJson } from '../http'

/**
 * Photon (Komoot): keyless, built on OpenStreetMap, and made for
 * search-as-you-type, so it has `suggest` where Nominatim does not. No
 * `retrieve` (suggestions carry their point) and no `verify`.
 */

export interface PhotonDriverOptions {
  /** A self-hosted instance. @default 'https://photon.komoot.io' */
  url?: string
  fetch?: typeof fetch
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
  if (!Number.isFinite(lat) || !Number.isFinite(lng))
    return null
  const p = feature.properties ?? {}
  const { main, secondary } = label(p)
  const precision = p.housenumber ? 'rooftop' : p.street || p.type === 'street' ? 'street' : p.type === 'postcode' ? 'postal' : p.type === 'city' ? 'locality' : 'unknown'
  return {
    text: secondary ? `${main}, ${secondary}` : main,
    center: { lat: lat!, lng: lng! },
    ...(p.extent ? { bbox: [p.extent[0], p.extent[3], p.extent[2], p.extent[1]] as [number, number, number, number] } : {}),
    placeType: TYPES[String(p.type)] ?? 'poi',
    properties: { ...p, precision },
  }
}

export function photonDriver(options: PhotonDriverOptions = {}): GeocodingDriver {
  const base = (options.url ?? 'https://photon.komoot.io').replace(/\/+$/, '')
  const params = (url: URL, opts: GeocodeOptions) => {
    url.searchParams.set('limit', String(opts.limit ?? 5))
    if (opts.language)
      url.searchParams.set('lang', opts.language)
    if (opts.proximity) {
      url.searchParams.set('lat', String(opts.proximity.lat))
      url.searchParams.set('lon', String(opts.proximity.lng))
    }
    if (opts.bbox)
      url.searchParams.set('bbox', opts.bbox.join(','))
  }
  const features = async (url: URL, opts: GeocodeOptions): Promise<GeocodingResult[]> => {
    const body = await getJson<{ features?: PhotonFeature[] }>('photon', url, { signal: opts.signal, fetch: options.fetch })
    const results = (body.features ?? []).map(toResult).filter((r): r is GeocodingResult => r !== null)
    const countries = opts.countries?.map(c => c.toUpperCase())
    return countries?.length ? results.filter(r => countries.includes(String(r.properties?.countrycode ?? '').toUpperCase())) : results
  }
  const search = async (query: string, opts: GeocodeOptions) => {
    if (!query.trim())
      return []
    const url = new URL(`${base}/api`)
    url.searchParams.set('q', query)
    params(url, opts)
    return await features(url, opts)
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
      const url = new URL(`${base}/reverse`)
      url.searchParams.set('lat', String(point.lat))
      url.searchParams.set('lon', String(point.lng))
      url.searchParams.set('limit', String(opts.limit ?? 1))
      if (opts.language)
        url.searchParams.set('lang', opts.language)
      return await features(url, opts)
    },
  }
}
