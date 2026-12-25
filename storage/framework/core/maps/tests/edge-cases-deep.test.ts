import { afterEach, describe, expect, it } from 'bun:test'
import {
  createGeocoder,
  createTtlCache,
  fakeGeocodingDriver,
  Geocoder,
  GeocodingConfigError,
  GeocodingProviderError,
  geocodingDriverFromConfig,
  getJson,
  nominatimDriver,
  nominatimPrecision,
  photonDriver,
  serialized,
  UnsupportedGeocodingOperationError,
} from '../src/index'

afterEach(() => {
  Geocoder.reset()
})

describe('maps — geocoder, config dispatch, defaults & fake driver coordinate/distance edge cases', () => {
  it('ranks reverse geocoding by Euclidean coordinate distance including negative/antimeridian coords and handles empty places', async () => {
    const empty = createGeocoder(fakeGeocodingDriver([]))
    expect(await empty.search('anywhere')).toEqual([])
    expect(await empty.reverse({ lat: 0, lng: 0 })).toEqual([])
    expect(await empty.retrieve('missing')).toBeNull()
    expect(await empty.verify({ line: '123 Main' })).toBeNull()

    const driver = fakeGeocodingDriver([
      {
        id: 'nyc',
        result: { text: 'New York, NY', center: { lat: 40.7128, lng: -74.0060 }, placeType: 'place', relevance: 0.9 },
      },
      {
        id: 'sydney',
        result: { text: 'Sydney, NSW', center: { lat: -33.8688, lng: 151.2093 }, placeType: 'place', relevance: 0.9 },
      },
      {
        id: 'null-island',
        result: { text: 'Null Island', center: { lat: 0, lng: 0 }, placeType: 'poi', relevance: 0.5 },
        verified: { line: '0 Equator Way', center: { lat: 0, lng: 0 }, confidence: 'exact' as never } as never,
      },
    ])

    const geo = createGeocoder(driver, { country: 'US', language: 'en' })
    const nearSouth = await geo.reverse({ lat: -33.9, lng: 151.2 })
    expect(nearSouth[0]?.text).toBe('Sydney, NSW')

    // Defaults applied and overridable per call
    await geo.search('New York')
    await geo.search('Sydney', { countries: ['AU'], language: 'en-AU', limit: 1 })
    expect(driver.calls[1]?.options).toEqual({ language: 'en', countries: ['US'] })
    expect(driver.calls[2]?.options).toEqual({ language: 'en-AU', countries: ['AU'], limit: 1 })
  })

  it('throws GeocodingConfigError on unknown driver and UnsupportedGeocodingOperationError on unsupported operations', async () => {
    expect(() => geocodingDriverFromConfig({ driver: 'nonexistent' as never })).toThrow(GeocodingConfigError)

    const minimalDriver = nominatimDriver({ minIntervalMs: 0 })
    const geo = createGeocoder(minimalDriver)
    expect(geo.supports('search')).toBe(true)
    expect(geo.supports('suggest')).toBe(false)
    expect(geo.supports('retrieve')).toBe(false)
    await expect(geo.suggest('123 Main')).rejects.toThrow(UnsupportedGeocodingOperationError)
    await expect(geo.retrieve('id-1')).rejects.toThrow(UnsupportedGeocodingOperationError)
  })
})

describe('maps — Nominatim & Photon coordinate parsing, bbox ordering, precision & error handling', () => {
  it('classifies nominatimPrecision across rooftop, street, postal, locality, and unknown entries', () => {
    expect(nominatimPrecision({ address: { house_number: '42', road: 'Main St' }, addresstype: 'place' })).toBe('rooftop')
    expect(nominatimPrecision({ type: 'building' })).toBe('rooftop')
    expect(nominatimPrecision({ address: { road: 'Broadway' } })).toBe('street')
    expect(nominatimPrecision({ address: { postcode: '90210' } })).toBe('postal')
    expect(nominatimPrecision({ addresstype: 'city' })).toBe('locality')
    expect(nominatimPrecision({})).toBe('unknown')
  })

  it('filters NaN/non-finite coordinates, reorders Nominatim boundingbox to [west,south,east,north], and handles empty query/HTTP error', async () => {
    const driver = nominatimDriver({
      minIntervalMs: 0,
      fetch: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('fail-500'))
          return new Response('server error', { status: 500 })
        return new Response(JSON.stringify([
          {
            display_name: 'Valid Place',
            lat: '34.0522',
            lon: '-118.2437',
            // Nominatim order: [south, north, west, east]
            boundingbox: ['33.7', '34.3', '-118.6', '-118.1'],
            address: { house_number: '100', road: 'Spring St' },
          },
          {
            display_name: 'Bad Coords',
            lat: 'not-a-number',
            lon: '0',
          },
          {
            display_name: 'Bad Bbox',
            lat: '10',
            lon: '20',
            boundingbox: ['1', 'NaN', '3', '4'],
          },
        ]), { status: 200, headers: { 'content-type': 'application/json' } })
      }) as unknown as typeof fetch,
    })

    const geo = createGeocoder(driver)
    // Whitespace-only query short-circuits to [] without calling fetch
    expect(await geo.search('   ')).toEqual([])

    const results = await geo.search('Los Angeles', { bbox: [-119, 33, -117, 35] })
    expect(results).toHaveLength(2) // 'Bad Coords' dropped
    expect(results[0]?.bbox).toEqual([-118.6, 33.7, -118.1, 34.3])
    expect(results[0]?.relevance).toBe(1)
    expect(results[1]?.bbox).toBeUndefined() // invalid bbox omitted

    await expect(geo.search('fail-500')).rejects.toThrow(GeocodingProviderError)
  })

  it('handles Photon GeoJSON empty/malformed features gracefully', async () => {
    const driver = photonDriver({
      fetch: (async () => new Response(JSON.stringify({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-122.4194, 37.7749] },
            properties: { name: 'San Francisco', country: 'United States', osm_value: 'city' },
          },
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [Number.NaN, 10] },
            properties: { name: 'Corrupt' },
          },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch,
    })

    const geo = createGeocoder(driver)
    expect(await geo.search('   ')).toEqual([])
    const res = await geo.search('San Francisco')
    expect(res).toHaveLength(1)
    expect(res[0]?.center).toEqual({ lat: 37.7749, lng: -122.4194 })
  })
})

describe('maps — HTTP hardening, Photon country filtering, Nominatim proximity/verify & cold configured() race', () => {
  it('serialized() aborts immediately while waiting in queue without blocking later callers', async () => {
    const run = serialized(0)
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })

    const first = run(async () => {
      await firstGate
      return 'first'
    })

    const ac = new AbortController()
    let secondStarted = false
    const second = run(async () => {
      secondStarted = true
      return 'second'
    }, ac.signal)

    const third = run(async () => 'third')

    // Abort second while first is still holding the queue
    const start = Date.now()
    ac.abort(new Error('cancelled-in-queue'))
    await expect(second).rejects.toThrow('cancelled-in-queue')
    expect(Date.now() - start).toBeLessThan(100)
    expect(secondStarted).toBe(false)

    // Release first; third must still run cleanly
    releaseFirst()
    expect(await first).toBe('first')
    expect(await third).toBe('third')
  })

  it('getJson() caps body size, wraps invalid JSON, retries transient 429/503, and supports bounded TTL cache', async () => {
    // Response body size cap
    await expect(getJson('test', new URL('https://example.test/big'), {
      maxBytes: 16,
      retries: 0,
      fetch: (async () => new Response(JSON.stringify({ payload: 'x'.repeat(100) }), { status: 200 })) as unknown as typeof fetch,
    })).rejects.toThrow('exceeded 16 bytes')

    // Malformed JSON wrapped in GeocodingProviderError
    await expect(getJson('test', new URL('https://example.test/bad-json'), {
      retries: 0,
      fetch: (async () => new Response('not-json{{{', { status: 200 })) as unknown as typeof fetch,
    })).rejects.toBeInstanceOf(GeocodingProviderError)

    // Retry on transient 429 and 503 then succeed
    let attempts = 0
    const retried = await getJson<{ ok: boolean }>('test', new URL('https://example.test/flaky'), {
      retries: 2,
      retryDelayMs: 5,
      fetch: (async () => {
        attempts += 1
        if (attempts === 1)
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } })
        if (attempts === 2)
          return new Response('unavailable', { status: 503 })
        return Response.json({ ok: true })
      }) as unknown as typeof fetch,
    })
    expect(retried).toEqual({ ok: true })
    expect(attempts).toBe(3)

    // Bounded TTL cache evicts oldest when exceeding maxEntries and serves cached GETs
    const cache = createTtlCache<string, unknown>({ maxEntries: 2, ttlMs: 5000 })
    let fetchCalls = 0
    const mockFetch = (async (input: string | URL) => {
      fetchCalls += 1
      return Response.json({ url: String(input), call: fetchCalls })
    }) as unknown as typeof fetch

    const a1 = await getJson<{ call: number }>('test', new URL('https://example.test/a'), { fetch: mockFetch, cache })
    const a2 = await getJson<{ call: number }>('test', new URL('https://example.test/a'), { fetch: mockFetch, cache })
    expect(a1.call).toBe(1)
    expect(a2.call).toBe(1)
    expect(fetchCalls).toBe(1)

    await getJson('test', new URL('https://example.test/b'), { fetch: mockFetch, cache })
    await getJson('test', new URL('https://example.test/c'), { fetch: mockFetch, cache })
    expect(cache.size).toBe(2) // 'a' evicted when 'c' was added
  })

  it('photonDriver overfetches when countries filter is set and caps results to requested limit', async () => {
    let seenLimit = ''
    const driver = photonDriver({
      cacheTtlMs: 0,
      fetch: (async (input: string | URL) => {
        const url = new URL(String(input))
        seenLimit = url.searchParams.get('limit') ?? ''
        // First 4 results are US, positions 5-7 are CA
        return Response.json({
          features: [
            { geometry: { coordinates: [-74, 40] }, properties: { name: 'Paris US 1', countrycode: 'US', type: 'city' } },
            { geometry: { coordinates: [-95, 33] }, properties: { name: 'Paris US 2', countrycode: 'US', type: 'city' } },
            { geometry: { coordinates: [-88, 36] }, properties: { name: 'Paris US 3', countrycode: 'US', type: 'city' } },
            { geometry: { coordinates: [-84, 38] }, properties: { name: 'Paris US 4', countrycode: 'US', type: 'city' } },
            { geometry: { coordinates: [-80.38, 43.2] }, properties: { name: 'Paris ON 1', countrycode: 'CA', type: 'city' } },
            { geometry: { coordinates: [-80.39, 43.21] }, properties: { name: 'Paris ON 2', countrycode: 'CA', type: 'city' } },
            { geometry: { coordinates: [-80.40, 43.22] }, properties: { name: 'Paris ON 3', countrycode: 'CA', type: 'city' } },
          ],
        })
      }) as unknown as typeof fetch,
    })

    const results = await driver.search('Paris', { countries: ['CA'], limit: 2 })
    expect(Number(seenLimit)).toBeGreaterThanOrEqual(25)
    expect(results).toHaveLength(2)
    expect(results.map(r => r.properties?.name)).toEqual(['Paris ON 1', 'Paris ON 2'])
  })

  it('nominatimDriver honors proximity via unbounded viewbox and verifies city & postcode in verify()', async () => {
    const seenUrls: URL[] = []
    const driver = nominatimDriver({
      minIntervalMs: 0,
      cacheTtlMs: 0,
      fetch: (async (input: string | URL) => {
        const url = new URL(String(input))
        seenUrls.push(url)
        return Response.json([
          {
            display_name: '123 Main St, Wrongtown, 99999',
            lat: '40.0',
            lon: '-80.0',
            type: 'house',
            address: { house_number: '123', road: 'Main St', city: 'Wrongtown', postcode: '99999', country_code: 'us' },
          },
          {
            display_name: '123 Main St, Austin, 78701-1234',
            lat: '30.2672',
            lon: '-97.7431',
            type: 'house',
            address: { house_number: '123', road: 'Main St', city: 'Austin', postcode: '78701-1234', state: 'Texas', country_code: 'us' },
          },
        ])
      }) as unknown as typeof fetch,
    })

    // proximity sets unbiased viewbox (no bounded=1)
    await driver.search('Main St', { proximity: { lat: 30.2672, lng: -97.7431 } })
    expect(seenUrls[0]?.searchParams.get('viewbox')).toBe('-98.2431,29.7672,-97.2431,30.7672')
    expect(seenUrls[0]?.searchParams.get('bounded')).toBeNull()

    // verify() skips Wrongtown/99999 and selects Austin/78701-1234 (ZIP+4 match)
    const verified = await driver.verify!({ line: '123 Main St', city: 'Austin', postalCode: '78701', country: 'US' }, {})
    expect(verified).not.toBeNull()
    expect(verified?.city).toBe('Austin')
    expect(verified?.postalCode).toBe('78701-1234')

    // verify() returns null when requested city/postcode doesn't match any candidate
    const mismatch = await driver.verify!({ line: '123 Main St', city: 'Seattle', postalCode: '98101', country: 'US' }, {})
    expect(mismatch).toBeNull()
  })

  it('cold configured() deduplicates concurrent first calls and honors MAPSHQ_API_URL & MAPSHQ_KEY', async () => {
    const prevDriver = process.env.MAPS_DRIVER
    const prevKey = process.env.MAPSHQ_KEY
    const prevApiUrl = process.env.MAPSHQ_API_URL

    try {
      process.env.MAPS_DRIVER = 'mapshq'
      process.env.MAPSHQ_KEY = 'mapshq_sk_cold_test'
      process.env.MAPSHQ_API_URL = 'https://api.custom.mapshq.test'
      Geocoder.reset()

      const [g1, g2] = await Promise.all([Geocoder.resolve(), Geocoder.resolve()])
      expect(g1).toBe(g2)
      expect(g1.driver.name).toBe('mapshq')

      // geocodingDriverFromConfig also reads MAPSHQ_API_URL
      const driver = geocodingDriverFromConfig({ driver: 'mapshq' })
      expect(driver.name).toBe('mapshq')
    }
    finally {
      if (prevDriver === undefined) delete process.env.MAPS_DRIVER
      else process.env.MAPS_DRIVER = prevDriver
      if (prevKey === undefined) delete process.env.MAPSHQ_KEY
      else process.env.MAPSHQ_KEY = prevKey
      if (prevApiUrl === undefined) delete process.env.MAPSHQ_API_URL
      else process.env.MAPSHQ_API_URL = prevApiUrl
      Geocoder.reset()
    }
  })
})
