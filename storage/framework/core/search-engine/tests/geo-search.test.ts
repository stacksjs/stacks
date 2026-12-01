import type { FetchStub } from './fixtures/fetch-stub'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { searchEngine } from '@stacksjs/config'
import algolia, { configure as configureAlgolia } from '../src/drivers/algolia'
import meilisearch from '../src/drivers/meilisearch'
import opensearch from '../src/drivers/opensearch'
import typesense from '../src/drivers/typesense'
import { SearchFeatureUnsupportedError } from '../src/errors'
import { resolveGeo } from '../src/params'
import { stubFetch } from './fixtures/fetch-stub'

/** The portable `geo` parameter, translated per engine. */

const original = { typesense: searchEngine.typesense, meilisearch: searchEngine.meilisearch, opensearch: searchEngine.opensearch }
let fetchStub: FetchStub | undefined

const berlin = { lat: 52.52, lng: 13.405 }

beforeEach(() => {
  searchEngine.typesense = { host: 'ts.example.test', port: 8108, protocol: 'http', apiKey: 'key' }
  searchEngine.meilisearch = { host: 'http://meili.example.test:7700', apiKey: 'master' }
  searchEngine.opensearch = { host: 'os.example.test', protocol: 'http', port: 9200, auth: '' }
  configureAlgolia({ appId: 'APPID', apiKey: 'admin-key' })
  typesense.resetClient?.()
  meilisearch.resetClient?.()
})

afterEach(() => {
  fetchStub?.restore()
  fetchStub = undefined
  Object.assign(searchEngine, original)
  typesense.resetClient?.()
  meilisearch.resetClient?.()
})

function typesenseQuery(): Record<string, string> {
  return Object.fromEntries(new URL(fetchStub!.requests.at(-1)!.url).searchParams)
}

describe('resolveGeo', () => {
  test('defaults to nearest first when a point is given', () => {
    expect(resolveGeo({ field: 'location', near: berlin, radiusKm: 5 })).toEqual({ field: 'location', near: berlin, radiusKm: 5, sort: 'asc' })
    expect(resolveGeo({ field: 'location', near: berlin, radiusKm: 5, sort: false })).toEqual({ field: 'location', near: berlin, radiusKm: 5 })
  })

  test.each([
    [{ field: 'location', radiusKm: 5 }, /needs `geo.near`/],
    [{ field: 'location', near: { lat: 91, lng: 0 } }, /near.lat/],
    [{ field: 'location', near: berlin, radiusKm: -1 }, /radiusKm/],
    [{ field: 'location', box: [53, 13, 52, 14] }, /south edge is north/],
    [{ field: 'loc;drop', near: berlin }, /unsafe field/],
    [{ field: 'location', box: [52, 13, 53, 14], precisionKm: 1 }, /precisionKm/],
    [{ field: 'location' }, /needs `radiusKm`, `box` or a distance sort/],
  ])('refuses %j', (geo, message) => {
    expect(() => resolveGeo(geo as never)).toThrow(message)
  })
})

describe('Typesense', () => {
  const result = {
    found: 2,
    hits: [
      { document: { id: 'near' }, text_match: 100, geo_distance_meters: { location: 150 } },
      { document: { id: 'far' }, text_match: 100, geo_distance_meters: { location: 4200 } },
    ],
  }

  test('a radius filter and a distance sort, combined with a text query, a filter and a secondary sort', async () => {
    fetchStub = stubFetch(() => Response.json(result))

    const response = await typesense.search('streets', {
      q: 'haupt',
      query_by: 'name',
      filter: 'kind:=street || kind:=square',
      sort_by: '_text_match(buckets: 10):desc',
      geo: { field: 'location', near: berlin, radiusKm: 5, precisionKm: 1 },
    })

    const query = typesenseQuery()
    expect(query.q).toBe('haupt')
    expect(query.filter_by).toBe('(kind:=street || kind:=square) && location:(52.52, 13.405, 5 km)')
    expect(query.sort_by).toBe('_text_match(buckets: 10):desc,location(52.52, 13.405, precision: 1km):asc')
    expect(response.hits.map(hit => [hit.id, hit._meta?.geoDistanceMeters?.location])).toEqual([['near', 150], ['far', 4200]])
  })

  test('a box is a four-corner polygon, and a geo search alone needs no caller filter or sort', async () => {
    fetchStub = stubFetch(() => Response.json(result))

    await typesense.search('streets', { q: '', query_by: 'name', geo: { field: 'location', box: [52.4, 13.3, 52.6, 13.5] } })

    const query = typesenseQuery()
    expect(query.filter_by).toBe('location:(52.6, 13.3, 52.6, 13.5, 52.4, 13.5, 52.4, 13.3)')
    expect(query).not.toHaveProperty('sort_by')
    expect(query).not.toHaveProperty('geo')
  })

  test('farthest first, without a radius', async () => {
    fetchStub = stubFetch(() => Response.json(result))

    await typesense.search('streets', { q: 'x', query_by: 'name', geo: { field: 'location', near: berlin, sort: 'desc' } })

    expect(typesenseQuery().sort_by).toBe('location(52.52, 13.405):desc')
    expect(typesenseQuery()).not.toHaveProperty('filter_by')
  })
})

describe('Meilisearch', () => {
  test('_geoRadius and _geoBoundingBox filters and a _geoPoint sort, with _geoDistance surfaced', async () => {
    fetchStub = stubFetch(() => Response.json({ hits: [{ id: 1, _geoDistance: 320 }], query: 'x', processingTimeMs: 1, limit: 20, offset: 0, estimatedTotalHits: 1 }))

    const response = await meilisearch.search('streets', {
      q: 'x',
      filter: 'kind = street',
      sort: { rank: 'desc' },
      geo: { field: 'location', near: berlin, radiusKm: 2.5, box: [52.4, 13.3, 52.6, 13.5] },
    })

    expect(fetchStub.requests[0]!.json).toMatchObject({
      filter: ['kind = street', '_geoRadius(52.52, 13.405, 2500)', '_geoBoundingBox([52.6, 13.5], [52.4, 13.3])'],
      sort: ['rank:desc', '_geoPoint(52.52, 13.405):asc'],
    })
    expect(response.hits[0]!._meta?.geoDistanceMeters).toEqual({ location: 320 })
  })

  test('distance buckets are refused with a typed error', async () => {
    fetchStub = stubFetch(() => Response.json({ hits: [] }))

    const attempt = meilisearch.search('streets', { geo: { field: 'location', near: berlin, precisionKm: 1 } })
    await expect(attempt).rejects.toBeInstanceOf(SearchFeatureUnsupportedError)
    await expect(meilisearch.search('streets', { geo: { field: 'location', near: berlin, precisionKm: 1 } })).rejects.toMatchObject({ driver: 'meilisearch' })
    expect(fetchStub.requests).toEqual([])
    expect(meilisearch.capabilities.geo.precision).toBe(false)
  })
})

describe('Algolia', () => {
  test('aroundLatLng, aroundRadius in metres and aroundPrecision', async () => {
    fetchStub = stubFetch(() => Response.json({ hits: [{ objectID: '1', _rankingInfo: { geoDistance: 75 } }], nbHits: 1 }))

    const response = await algolia.search('streets', { q: 'x', geo: { field: 'location', near: berlin, radiusKm: 3, precisionKm: 0.5 } })

    expect(fetchStub.requests[0]!.json).toMatchObject({ aroundLatLng: '52.52, 13.405', aroundRadius: 3000, aroundPrecision: 500, getRankingInfo: true })
    expect(response.hits[0]!._meta?.geoDistanceMeters).toEqual({ location: 75 })
  })

  test('farthest first is unsupported', async () => {
    fetchStub = stubFetch(() => Response.json({ hits: [] }))
    await expect(algolia.search('streets', { geo: { field: 'location', near: berlin, sort: 'desc' } })).rejects.toBeInstanceOf(SearchFeatureUnsupportedError)
  })
})

describe('OpenSearch', () => {
  test('geo_distance and geo_bounding_box filters and a _geo_distance sort after the caller\'s', async () => {
    fetchStub = stubFetch(() => Response.json({ took: 1, hits: { total: 1, hits: [{ _id: '1', _source: { id: '1' }, sort: [3, 812.5] }] } }))

    const response = await opensearch.search('streets', { q: 'x', sort: { rank: 'desc' }, geo: { field: 'location', near: berlin, radiusKm: 5, box: [52.4, 13.3, 52.6, 13.5] } })

    const body = fetchStub.requests[0]!.json
    expect(body.query.bool.filter).toEqual([
      { geo_distance: { distance: '5km', location: { lat: 52.52, lon: 13.405 } } },
      { geo_bounding_box: { location: { top_left: { lat: 52.6, lon: 13.3 }, bottom_right: { lat: 52.4, lon: 13.5 } } } },
    ])
    expect(body.sort).toEqual([
      { rank: { order: 'desc' } },
      { _geo_distance: { location: { lat: 52.52, lon: 13.405 }, order: 'asc', unit: 'm' } },
    ])
    expect(response.hits[0]._meta).toEqual({ geoDistanceMeters: { location: 812.5 } })
  })
})
