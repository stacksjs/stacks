import { describe, expect, it } from 'bun:test'
import {
  createGeocoder,
  createTtlCache,
  fakeGeocodingDriver,
  getJson,
  mapshqDriver,
  nominatimDriver,
  photonDriver,
  serialized,
} from '../src/index'

describe('maps hardening edge cases', () => {
  it('ranks antimeridian and antipodal coordinates accurately via spherical Haversine distance', async () => {
    const driver = fakeGeocodingDriver([
      { id: 'origin', result: { text: 'Null Island', center: { lat: 0, lng: 0 }, placeType: 'poi' } },
      { id: 'fiji-east', result: { text: 'Fiji East', center: { lat: 0, lng: 179.9 }, placeType: 'place' } },
      { id: 'south-pole', result: { text: 'South Pole', center: { lat: -90, lng: 0 }, placeType: 'place' } },
    ])

    // Across the antimeridian: 0.2 deg away from Fiji East vs 179.9 deg from Null Island
    const nearAntimeridian = await driver.reverse!({ lat: 0, lng: -179.9 }, { limit: 3 })
    expect(nearAntimeridian[0]?.text).toBe('Fiji East')
    expect(nearAntimeridian[2]?.text).toBe('Null Island')

    // Antipodal point to South Pole (North Pole) must rank without NaN
    const fromNorthPole = await driver.reverse!({ lat: 90, lng: 180 }, { limit: 3 })
    expect(fromNorthPole).toHaveLength(3)
    expect(fromNorthPole[2]?.text).toBe('South Pole')
  })

  it('rejects out-of-bounds and non-finite coordinates on reverse() and proximity across all drivers', async () => {
    let fetchCount = 0
    const mockFetch = (async () => {
      fetchCount += 1
      return Response.json([])
    }) as unknown as typeof fetch

    const drivers = [
      fakeGeocodingDriver([]),
      nominatimDriver({ fetch: mockFetch, minIntervalMs: 0, cacheTtlMs: 0 }),
      photonDriver({ fetch: mockFetch, cacheTtlMs: 0 }),
      mapshqDriver({ key: 'mapshq_sk_test', fetch: mockFetch }),
    ]

    const invalidPoints = [
      { lat: 90.001, lng: 0 },
      { lat: -90.001, lng: 0 },
      { lat: 0, lng: 180.001 },
      { lat: 0, lng: -180.001 },
      { lat: Number.NaN, lng: 0 },
      { lat: 0, lng: Number.POSITIVE_INFINITY },
    ]

    for (const driver of drivers) {
      const geo = createGeocoder(driver)
      for (const pt of invalidPoints) {
        await expect(geo.reverse(pt)).rejects.toThrow(RangeError)
      }
      if (driver.name !== 'fake') {
        await expect(geo.search('coffee', { proximity: { lat: Number.NaN, lng: 0 } })).rejects.toThrow(RangeError)
        await expect(geo.search('coffee', { proximity: { lat: 95, lng: 0 } })).rejects.toThrow(RangeError)
      }
    }

    expect(fetchCount).toBe(0)
  })

  it('filters out-of-range provider coordinates, omits malformed Photon extents, and short-circuits blank MapsHQ retrieve()', async () => {
    const nom = nominatimDriver({
      minIntervalMs: 0,
      cacheTtlMs: 0,
      fetch: (async () => Response.json([
        { display_name: 'Out of lat range', lat: '91.5', lon: '10' },
        { display_name: 'Out of lng range', lat: '10', lon: '-181.2' },
        { display_name: 'Boundary Valid', lat: '-90', lon: '180' },
      ])) as unknown as typeof fetch,
    })
    const nomRes = await nom.search!('boundary', {})
    expect(nomRes).toHaveLength(1)
    expect(nomRes[0]?.center).toEqual({ lat: -90, lng: 180 })

    const pho = photonDriver({
      cacheTtlMs: 0,
      fetch: (async () => Response.json({
        features: [
          { geometry: { coordinates: [181, 0] }, properties: { name: 'Bad Lng' } },
          { geometry: { coordinates: [0, -95] }, properties: { name: 'Bad Lat' } },
          { geometry: { coordinates: [10, 20] }, properties: { name: 'Bad Extent', extent: [1, Number.NaN, 3, 4] } },
          { geometry: { coordinates: [10, 20] }, properties: { name: 'Short Extent', extent: [1, 2] } },
        ],
      })) as unknown as typeof fetch,
    })
    const phoRes = await pho.search!('test', {})
    expect(phoRes).toHaveLength(2)
    expect(phoRes[0]?.bbox).toBeUndefined()
    expect(phoRes[1]?.bbox).toBeUndefined()

    let mapshqCalls = 0
    const mhq = mapshqDriver({
      key: 'mapshq_sk_test',
      fetch: (async () => {
        mapshqCalls += 1
        return Response.json({})
      }) as unknown as typeof fetch,
    })
    expect(await mhq.retrieve!('   ', {})).toBeNull()
    expect(mapshqCalls).toBe(0)
  })

  it('guards createTtlCache, getJson, and serialized against NaN/Infinity numeric options', async () => {
    // NaN maxEntries falls back to bounded default, NaN ttlMs on set() is ignored (not stored forever)
    const cache = createTtlCache<string, string>({ maxEntries: Number.NaN, ttlMs: Number.NaN })
    cache.set('k1', 'v1', Number.NaN)
    cache.set('k2', 'v2', Number.POSITIVE_INFINITY)
    expect(cache.size).toBe(0)
    cache.set('k3', 'v3', 5000)
    expect(cache.get('k3')).toBe('v3')

    // getJson does not crash on NaN timeoutMs/maxBytes or loop forever on retries: Infinity
    let attempts = 0
    await expect(getJson('test', new URL('https://example.test/fail'), {
      timeoutMs: Number.NaN,
      maxBytes: Number.NaN,
      retries: Number.POSITIVE_INFINITY,
      retryDelayMs: Number.NaN,
      fetch: (async () => {
        attempts += 1
        return new Response('unavailable', { status: 503 })
      }) as unknown as typeof fetch,
    })).rejects.toThrow(/responded 503/)
    // Default GET retries = 2 => 3 total attempts (not infinite)
    expect(attempts).toBe(3)

    // serialized with NaN interval runs cleanly
    const run = serialized(Number.NaN)
    expect(await run(async () => 'ok')).toBe('ok')
  })
})
