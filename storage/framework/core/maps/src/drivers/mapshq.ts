import type { GeocodeOptions, GeocodingDriver, GeocodingResult, GeocodingSuggestion, LatLng, StructuredAddress, VerifiedAddress } from '../types'
import { GeocodingConfigError } from '../errors'
import { assertValidLatLng, getJson } from '../http'

/**
 * MapsHQ: every operation, with session-billed typeahead. Connect with
 * `buddy hq:connect mapshq`, which writes `MAPSHQ_KEY`.
 *
 *   GET  /v1/search?q=&limit=&lat=&lng=&bbox=&countries=&language=
 *   GET  /v1/suggest?…&session_token=
 *   GET  /v1/retrieve/{id}?session_token=&language=
 *   GET  /v1/reverse?lat=&lng=&limit=&language=
 *   POST /v1/verify
 *
 * The key travels in the `X-MapsHQ-Key` header, never in the URL.
 */

export const MAPSHQ_API_URL = 'https://api.mapshq.org'

export interface MapsHqDriverOptions {
  /** A `mapshq_sk_…` (server) or `mapshq_pk_…` key. */
  key?: string
  /** @default 'https://api.mapshq.org' */
  url?: string
  fetch?: typeof fetch
  timeoutMs?: number
}

export function mapshqDriver(options: MapsHqDriverOptions = {}): GeocodingDriver {
  const key = options.key
  if (!key)
    throw new GeocodingConfigError('The mapshq geocoding driver needs a key: run `buddy hq:connect mapshq`, or set MAPSHQ_KEY.')

  const base = (options.url ?? MAPSHQ_API_URL).replace(/\/+$/, '')
  const headers = { 'X-MapsHQ-Key': key }
  const request = <T>(path: string, params: URLSearchParams, opts: GeocodeOptions, init: { method?: string, body?: string } = {}) => {
    const url = new URL(`${base}/v1/${path}`)
    url.search = params.toString()
    return getJson<T>('mapshq', url, { headers: init.body ? { ...headers, 'content-type': 'application/json' } : headers, signal: opts.signal, fetch: options.fetch, timeoutMs: options.timeoutMs ?? 10_000, ...init })
  }
  const params = (opts: GeocodeOptions, extra: Record<string, string | undefined> = {}): URLSearchParams => {
    if (opts.proximity)
      assertValidLatLng(opts.proximity)
    const p = new URLSearchParams()

    for (const [name, value] of Object.entries({
      limit: opts.limit !== undefined ? String(opts.limit) : undefined,
      language: opts.language,
      countries: opts.countries?.length ? opts.countries.join(',') : undefined,
      lat: opts.proximity ? String(opts.proximity.lat) : undefined,
      lng: opts.proximity ? String(opts.proximity.lng) : undefined,
      bbox: opts.bbox?.join(','),
      ...extra,
    })) {
      if (value !== undefined && value !== '')
        p.set(name, value)
    }
    return p
  }

  return {
    name: 'mapshq',
    attribution: '© MapsHQ, © OpenStreetMap contributors',
    async search(query, opts) {
      if (!query.trim())
        return []

      return (await request<{ results?: GeocodingResult[] }>('search', params(opts, { q: query }), opts)).results ?? []
    },
    async suggest(query, opts): Promise<GeocodingSuggestion[]> {
      if (!query.trim())
        return []

      const body = await request<{ results?: Array<GeocodingResult & { id?: string, secondaryText?: string }> }>('suggest', params(opts, { q: query, session_token: opts.sessionToken }), opts)
      return (body.results ?? []).filter(r => r.id).map(r => ({ id: r.id!, text: r.text, ...(r.secondaryText ? { secondaryText: r.secondaryText } : {}), placeType: r.placeType, center: r.center, properties: r.properties }))
    },
    async retrieve(id, opts) {
      if (!id.trim())
        return null

      const body = await request<{ result?: GeocodingResult, results?: GeocodingResult[] }>(`retrieve/${encodeURIComponent(id)}`, params({ language: opts.language }, { session_token: opts.sessionToken }), opts)
      return body.result ?? body.results?.[0] ?? null
    },
    async reverse(point: LatLng, opts) {
      assertValidLatLng(point)
      return (await request<{ results?: GeocodingResult[] }>('reverse', params({ limit: opts.limit, language: opts.language }, { lat: String(point.lat), lng: String(point.lng) }), opts)).results ?? []
    },
    async verify(address: StructuredAddress, opts): Promise<VerifiedAddress | null> {
      const body = await request<{ result?: VerifiedAddress | null }>('verify', new URLSearchParams(), opts, { method: 'POST', body: JSON.stringify({ ...address, language: opts.language }) })
      return body.result ? { ...body.result, source: body.result.source ?? 'mapshq' } : null
    },
  }
}
