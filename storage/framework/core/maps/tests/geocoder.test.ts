/**
 * stacksjs/stacks#3564: one geocoding contract, drivers chosen by config, a
 * typed error for an operation a driver lacks, and a fake driver for tests.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import {
  createGeocoder,
  fakeGeocodingDriver,
  Geocoder,
  GeocodingConfigError,
  GeocodingProviderError,
  geocodingDriverFromConfig,
  mapshqDriver,
  nominatimDriver,
  photonDriver,
  UnsupportedGeocodingOperationError,
} from '../src'

const pico = {
  id: 'addr_1',
  result: { text: '12320 W Pico Blvd, Los Angeles, CA 90064', center: { lat: 34.0286, lng: -118.4516 }, placeType: 'address' as const },
  secondaryText: 'Los Angeles, CA',
  verified: { line: '12320 W Pico Blvd', city: 'Los Angeles', postalCode: '90064', latitude: 34.0286, longitude: -118.4516, confidence: 'rooftop' as const },
}
const sawtelle = { id: 'addr_2', result: { text: '2304 Sawtelle Blvd, Los Angeles, CA 90064', center: { lat: 34.0361, lng: -118.4453 }, placeType: 'address' as const } }

/** A fetch that records each request and answers from `respond`. */
function recording(respond: (url: URL, init: RequestInit) => unknown, status = 200) {
  const requests: Array<{ url: URL, init: RequestInit }> = []
  const fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    requests.push({ url, init })
    return new Response(JSON.stringify(respond(url, init)), { status, headers: { 'content-type': 'application/json' } })
  }) as typeof globalThis.fetch
  return { fetch, requests }
}

afterEach(() => Geocoder.reset())

describe('the fake driver', () => {
  test('covers every operation, typed', async () => {
    const geocoder = createGeocoder(fakeGeocodingDriver([pico, sawtelle]))
    expect((await geocoder.search('pico'))[0]!.center).toEqual(pico.result.center)
    const [suggestion] = await geocoder.suggest('12320 W Pi')
    expect(suggestion).toMatchObject({ id: 'addr_1', secondaryText: 'Los Angeles, CA' })
    expect(await geocoder.retrieve(suggestion!.id)).toEqual(pico.result)
    expect((await geocoder.reverse({ lat: 34.036, lng: -118.445 }))[0]!.text).toContain('Sawtelle')
    expect(await geocoder.verify({ line: '12320 W Pico Blvd', city: 'Los Angeles', postalCode: '90064' })).toMatchObject({ confidence: 'rooftop', source: 'fake' })
    expect(await geocoder.verify({ line: '1 Nowhere St', city: 'Los Angeles', postalCode: '90064' })).toBeNull()
  })

  test('config defaults apply unless a call sets its own, and the signal reaches the driver', async () => {
    const driver = fakeGeocodingDriver([pico])
    const geocoder = createGeocoder(driver, { country: 'US', language: 'en' })
    const controller = new AbortController()
    await geocoder.search('pico')
    await geocoder.search('pico', { language: 'de', countries: ['DE'], signal: controller.signal })
    expect(driver.calls[0]!.options).toEqual({ language: 'en', countries: ['US'] })
    expect(driver.calls[1]!.options).toMatchObject({ language: 'de', countries: ['DE'], signal: controller.signal })
  })
})

describe('unsupported operations', () => {
  test('throw a typed error naming the driver and the operation', async () => {
    const geocoder = createGeocoder(nominatimDriver())
    expect(geocoder.supports('suggest')).toBe(false)
    const error = await geocoder.suggest('pico').catch(e => e)
    expect(error).toBeInstanceOf(UnsupportedGeocodingOperationError)
    expect(error).toMatchObject({ driver: 'nominatim', operation: 'suggest' })
    await expect(createGeocoder(photonDriver()).verify({ line: 'x', city: 'y', postalCode: 'z' })).rejects.toBeInstanceOf(UnsupportedGeocodingOperationError)
  })
})

describe('config/maps.ts picks the driver', () => {
  test('switching providers is a config change', () => {
    expect(geocodingDriverFromConfig({}).name).toBe('nominatim')
    expect(geocodingDriverFromConfig({ driver: 'photon' }).name).toBe('photon')
    expect(geocodingDriverFromConfig({ driver: 'mapshq', drivers: { mapshq: { key: 'mapshq_sk_test' } } }).name).toBe('mapshq')
    expect(() => geocodingDriverFromConfig({ driver: 'mapshq', drivers: { mapshq: { key: '' } } })).toThrow(GeocodingConfigError)
    expect(() => geocodingDriverFromConfig({ driver: 'nope' })).toThrow(GeocodingConfigError)
  })

  test('the Geocoder facade uses a test driver until reset', async () => {
    Geocoder.use(fakeGeocodingDriver([pico]))
    expect((await Geocoder.search('pico'))).toHaveLength(1)
    expect((await Geocoder.resolve()).driver.name).toBe('fake')
  })

  test('mapshq geocoder ignores MAPSHQ_URL (dashboard) and uses MAPSHQ_API_URL or the API default', async () => {
    const prevUrl = process.env.MAPSHQ_URL
    const prevApiUrl = process.env.MAPSHQ_API_URL
    const prevFetch = globalThis.fetch
    try {
      process.env.MAPSHQ_URL = 'https://mapshq.org'
      delete process.env.MAPSHQ_API_URL
      const defaultRec = recording(() => ({ results: [pico.result] }))
      globalThis.fetch = defaultRec.fetch
      await createGeocoder(geocodingDriverFromConfig({ driver: 'mapshq', drivers: { mapshq: { key: 'mapshq_sk_test' } } })).search('pico')
      expect(defaultRec.requests[0]!.url.origin).toBe('https://api.mapshq.org')

      process.env.MAPSHQ_API_URL = 'https://custom-api.mapshq.test'
      const overrideRec = recording(() => ({ results: [pico.result] }))
      globalThis.fetch = overrideRec.fetch
      await createGeocoder(geocodingDriverFromConfig({ driver: 'mapshq', drivers: { mapshq: { key: 'mapshq_sk_test' } } })).search('pico')
      expect(overrideRec.requests[0]!.url.origin).toBe('https://custom-api.mapshq.test')
    }
    finally {
      globalThis.fetch = prevFetch
      if (prevUrl === undefined) delete process.env.MAPSHQ_URL
      else process.env.MAPSHQ_URL = prevUrl
      if (prevApiUrl === undefined) delete process.env.MAPSHQ_API_URL
      else process.env.MAPSHQ_API_URL = prevApiUrl
    }
  })
})

describe('the MapsHQ driver', () => {
  test('sends the key as a header, never in the URL, on every endpoint', async () => {
    const { fetch, requests } = recording((url) => {
      if (url.pathname === '/v1/suggest')
        return { results: [{ id: 'addr_1', text: '12320 W Pico Blvd', secondaryText: 'Los Angeles', center: { lat: 1, lng: 2 } }] }
      if (url.pathname.startsWith('/v1/retrieve/'))
        return { result: pico.result }
      if (url.pathname === '/v1/verify')
        return { result: { ...pico.verified } }
      return { results: [pico.result] }
    })
    const geocoder = createGeocoder(mapshqDriver({ key: 'mapshq_sk_secret', url: 'https://api.mapshq.test', fetch }))
    await geocoder.search('pico', { countries: ['US'], limit: 3, proximity: { lat: 34, lng: -118 } })
    const [suggestion] = await geocoder.suggest('12320 W Pi', { sessionToken: 'sess_1' })
    expect(await geocoder.retrieve(suggestion!.id, { sessionToken: 'sess_1' })).toEqual(pico.result)
    await geocoder.reverse({ lat: 34.0286, lng: -118.4516 })
    expect(await geocoder.verify({ line: '12320 W Pico Blvd', city: 'Los Angeles', postalCode: '90064' })).toMatchObject({ confidence: 'rooftop', source: 'mapshq' })

    expect(requests.map(r => `${r.init.method} ${r.url.pathname}`)).toEqual(['GET /v1/search', 'GET /v1/suggest', 'GET /v1/retrieve/addr_1', 'GET /v1/reverse', 'POST /v1/verify'])
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toEqual({ q: 'pico', countries: 'US', limit: '3', lat: '34', lng: '-118' })
    expect(requests[1]!.url.searchParams.get('session_token')).toBe('sess_1')
    for (const request of requests) {
      expect(new Headers(request.init.headers).get('x-mapshq-key')).toBe('mapshq_sk_secret')
      expect(request.url.href).not.toContain('mapshq_sk_secret')
    }
  })

  test('an error answer is a provider error with its status and code', async () => {
    const { fetch } = recording(() => ({ code: 'quota_exceeded', message: 'Plan quota used up' }), 429)
    const error = await createGeocoder(mapshqDriver({ key: 'k', fetch })).search('pico').catch(e => e)
    expect(error).toBeInstanceOf(GeocodingProviderError)
    expect(error).toMatchObject({ status: 429, code: 'quota_exceeded' })
  })
})

describe('the Nominatim driver', () => {
  test('identifies the app, maps precision, and has reverse and verify', async () => {
    const house = { lat: '34.0286050', lon: '-118.4515680', type: 'house', addresstype: 'place', display_name: '12320, West Pico Boulevard, Los Angeles', address: { house_number: '12320', road: 'West Pico Boulevard', city: 'Los Angeles', postcode: '90064', state: 'California', country_code: 'us' } }
    const { fetch, requests } = recording(url => (url.pathname === '/reverse' ? house : [house]))
    const geocoder = createGeocoder(nominatimDriver({ userAgent: 'Test App (ops@example.com)', fetch, minIntervalMs: 0 }))
    const [result] = await geocoder.search('12320 W Pico Blvd', { countries: ['US'] })
    expect(result).toMatchObject({ placeType: 'address', relevance: 1, properties: { precision: 'rooftop' } })
    expect((await geocoder.reverse({ lat: 34.0286, lng: -118.4516 }))[0]!.center.lat).toBeCloseTo(34.0286, 3)
    expect(await geocoder.verify({ line: '12320 W Pico Blvd', city: 'Los Angeles', postalCode: '90064', country: 'US' })).toMatchObject({ line: '12320 West Pico Boulevard', postalCode: '90064', confidence: 'rooftop', country: 'US', region: 'California' })
    expect(new Headers(requests[0]!.init.headers).get('user-agent')).toBe('Test App (ops@example.com)')
    expect(requests[0]!.url.searchParams.get('countrycodes')).toBe('us')
  })
})

describe('the Photon driver', () => {
  test('suggests as you type', async () => {
    const { fetch, requests } = recording(() => ({ features: [{ geometry: { coordinates: [-118.4516, 34.0286] }, properties: { housenumber: '12320', street: 'West Pico Boulevard', city: 'Los Angeles', countrycode: 'US', type: 'house', osm_type: 'N', osm_id: 42 } }] }))
    const [suggestion] = await createGeocoder(photonDriver({ fetch })).suggest('12320 W Pi', { language: 'en' })
    expect(suggestion).toMatchObject({ id: 'N42', text: 'West Pico Boulevard 12320', center: { lat: 34.0286, lng: -118.4516 }, placeType: 'address' })
    expect(requests[0]!.url.pathname).toBe('/api')
  })
})

test('Photon keeps the reverse lookup point when search proximity is supplied', async () => {
  const { fetch, requests } = recording(() => ({ features: [] }))
  await createGeocoder(photonDriver({ fetch })).reverse({ lat: 0, lng: -1 }, { proximity: { lat: 34, lng: -118 } })
  expect(Object.fromEntries(requests[0]!.url.searchParams)).toMatchObject({ lat: '0', lon: '-1' })
})

test('Nominatim rejects missing coordinate values while preserving real zeroes', async () => {
  const { fetch } = recording(() => [
    { lat: null, lon: '4' },
    { lat: '10', lon: ' ' },
    { lat: false, lon: [] },
    { lat: '0', lon: 0, display_name: 'Origin' },
  ])
  const results = await createGeocoder(nominatimDriver({ fetch })).search('Origin')
  expect(results.map(result => result.center)).toEqual([{ lat: 0, lng: 0 }])
})

test('Nominatim skips a different house number on the same street', async () => {
  const { fetch } = recording(() => ['12322', '12320'].map(number => ({
    lat: '34', lon: '-118', address: { house_number: number, road: 'W Pico Blvd' },
  })))
  const address = await createGeocoder(nominatimDriver({ fetch })).verify(pico.verified)
  expect(address?.line).toBe('12320 W Pico Blvd')
})

test('Nominatim requires a full locality match instead of a substring', async () => {
  const { fetch } = recording(() => ['New York', 'York'].map(city => ({
    lat: '40', lon: '-74', address: { road: 'Main St', city },
  })))
  const address = await createGeocoder(nominatimDriver({ fetch })).verify({ line: 'Main St', city: ' YORK ', postalCode: '' })
  expect(address?.city).toBe('York')
})
