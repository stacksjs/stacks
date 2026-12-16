import type { FetchStub } from './fixtures/fetch-stub'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { searchEngine } from '@stacksjs/config'
import algolia, { configure as configureAlgolia } from '../src/drivers/algolia'
import meilisearch from '../src/drivers/meilisearch'
import opensearch from '../src/drivers/opensearch'
import typesense from '../src/drivers/typesense'
import { SearchFeatureUnsupportedError } from '../src/errors'
import { stubFetch } from './fixtures/fetch-stub'

/** Several searches in one round trip, through every driver. */

const original = { typesense: searchEngine.typesense, meilisearch: searchEngine.meilisearch, opensearch: searchEngine.opensearch }
let fetchStub: FetchStub | undefined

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

describe('Typesense multiSearch', () => {
  const twoResults = {
    results: [
      { found: 1, search_time_ms: 1, hits: [{ document: { id: 'p1', name: 'Alexanderplatz' }, text_match: 900 }] },
      { found: 1, search_time_ms: 2, hits: [{ document: { id: 's1', name: 'Alexanderstraße' }, text_match: 800, geo_distance_meters: { location: 42 } }] },
    ],
  }

  test('two collections, one request, results in order with hit metadata', async () => {
    fetchStub = stubFetch(() => Response.json(twoResults))

    const { results } = await typesense.multiSearch(
      [
        { index: 'places', q: 'alex', query_by: 'name' },
        { index: 'streets', q: 'alex', query_by: 'name,alt_names', prefix: true, geo: { field: 'location', near: { lat: 52.5, lng: 13.4 } } },
      ],
      { limit: 5, num_typos: 1, drop_tokens_threshold: 0 },
    )

    expect(fetchStub.requests).toHaveLength(1)
    const request = fetchStub.requests[0]!
    expect([request.method, request.url]).toEqual(['POST', 'http://ts.example.test:8108/multi_search'])
    expect(request.json.searches).toEqual([
      { collection: 'places', q: 'alex', query_by: 'name', per_page: '5', page: '1', num_typos: '1', drop_tokens_threshold: '0' },
      { collection: 'streets', q: 'alex', query_by: 'name,alt_names', per_page: '5', page: '1', sort_by: 'location(52.5, 13.4):asc', num_typos: '1', drop_tokens_threshold: '0', prefix: 'true' },
    ])
    expect(results.map(r => r.index)).toEqual(['places', 'streets'])
    expect(results[0]!.hits![0]).toMatchObject({ id: 'p1', _meta: { textMatch: 900 } })
    expect(results[1]!.hits![0]!._meta?.geoDistanceMeters).toEqual({ location: 42 })
  })

  test('a search\'s own parameters win over the common ones', async () => {
    fetchStub = stubFetch(() => Response.json(twoResults))

    await typesense.multiSearch([{ index: 'a', q: 'x', query_by: 'name', num_typos: 0 }, { index: 'b', q: 'x', query_by: 'name' }], { num_typos: 2 })

    expect(fetchStub.requests[0]!.json.searches.map((s: any) => s.num_typos)).toEqual(['0', '2'])
  })

  test('one failing search keeps the other\'s results', async () => {
    fetchStub = stubFetch(() => Response.json({
      results: [
        { code: 404, error: 'Could not find a collection named `nope`.' },
        twoResults.results[1],
      ],
    }))

    const { results } = await typesense.multiSearch([{ index: 'nope', q: 'x', query_by: 'name' }, { index: 'streets', q: 'x', query_by: 'name' }])

    expect(results[0]).toEqual({ index: 'nope', error: { message: 'Could not find a collection named `nope`.', status: 404 } })
    expect(results[1]!.error).toBeUndefined()
    expect(results[1]!.hits!.map(h => h.id)).toEqual(['s1'])
  })

  test('union merges into one ranked list, paged by the common parameters', async () => {
    fetchStub = stubFetch(() => Response.json({
      found: 2,
      hits: [{ document: { id: 'p1' }, text_match: 900 }, { document: { id: 's1' }, text_match: 800 }],
      union_request_params: [{ collection: 'places' }, { collection: 'streets' }],
    }))

    const response = await typesense.multiSearch(
      [{ index: 'places', q: 'alex', query_by: 'name' }, { index: 'streets', q: 'alex', query_by: 'name' }],
      { limit: 10 },
      { union: true },
    )

    const request = fetchStub.requests[0]!
    expect(request.url).toBe('http://ts.example.test:8108/multi_search?per_page=10&page=1')
    expect(request.json.union).toBe(true)
    expect(response.results).toEqual([])
    expect(response.union!.hits.map(h => h.id)).toEqual(['p1', 's1'])
  })

  test('the abort signal reaches fetch', async () => {
    let seen: AbortSignal | undefined
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      seen = init?.signal ?? undefined
      return Response.json(twoResults)
    }) as typeof fetch
    try {
      const controller = new AbortController()
      await typesense.multiSearch([{ index: 'a', q: 'x', query_by: 'name' }], {}, { signal: controller.signal })
      expect(seen).toBeInstanceOf(AbortSignal)
      expect(seen?.aborted).toBe(false)
      controller.abort()
      expect(seen?.aborted).toBe(true)
    }
    finally {
      globalThis.fetch = originalFetch
    }
  })

  test('refuses an empty list or a search without an index', async () => {
    await expect(typesense.multiSearch([])).rejects.toThrow(/at least one/)
    await expect(typesense.multiSearch([{ index: '', q: 'x', query_by: 'name' }])).rejects.toThrow(/#0 needs an `index`/)
  })

  test('use_cache and cache_ttl go in the URL, the only place Typesense reads them', async () => {
    fetchStub = stubFetch(() => Response.json({ results: [{ found: 0, hits: [] }, { found: 0, hits: [] }] }))
    await typesense.multiSearch(
      [{ index: 'a', q: 'rue', query_by: 'name', cache_ttl: 30 }, { index: 'b', q: 'rue', query_by: 'name' }],
      { use_cache: true, cache_ttl: 60 },
    )
    const request = fetchStub!.requests.at(-1)!
    const url = new URL(request.url)
    expect(url.pathname).toBe('/multi_search')
    expect(Object.fromEntries(url.searchParams)).toEqual({ use_cache: 'true', cache_ttl: '30' })
    for (const search of request.json.searches) {
      expect(search).not.toHaveProperty('use_cache')
      expect(search).not.toHaveProperty('cache_ttl')
    }

    // The cache covers the whole request: on only when every search asks for it.
    await typesense.multiSearch([{ index: 'a', q: 'rue', query_by: 'name', use_cache: true }, { index: 'b', q: 'rue', query_by: 'name' }])
    expect(new URL(fetchStub!.requests.at(-1)!.url).search).toBe('')
  })
})

describe('Meilisearch multiSearch', () => {
  test('one /multi-search request, results in order', async () => {
    fetchStub = stubFetch(() => Response.json({
      results: [
        { indexUid: 'places', hits: [{ id: 1 }], query: 'x', processingTimeMs: 1, limit: 5, offset: 0, estimatedTotalHits: 1 },
        { indexUid: 'streets', hits: [{ id: 2 }], query: 'x', processingTimeMs: 1, limit: 5, offset: 0, estimatedTotalHits: 1 },
      ],
    }))

    const { results } = await meilisearch.multiSearch([{ index: 'places', q: 'x' }, { index: 'streets', q: 'x', filter: 'kind = street' }], { limit: 5 })

    expect(fetchStub.requests).toHaveLength(1)
    expect(fetchStub.requests[0]!.json).toEqual({
      queries: [
        { indexUid: 'places', q: 'x', limit: 5, offset: 0 },
        { indexUid: 'streets', q: 'x', limit: 5, offset: 0, filter: 'kind = street' },
      ],
    })
    expect(results.map(r => [r.index, r.hits?.[0]?.id])).toEqual([['places', 1], ['streets', 2]])
  })

  test('union is a federated search, paged by the federation', async () => {
    fetchStub = stubFetch(() => Response.json({ hits: [{ id: 1 }, { id: 2 }], processingTimeMs: 1, limit: 10, offset: 0, estimatedTotalHits: 2 }))

    const response = await meilisearch.multiSearch([{ index: 'places', q: 'x' }, { index: 'streets', q: 'x' }], { limit: 10 }, { union: true })

    expect(fetchStub.requests[0]!.json).toEqual({ federation: { limit: 10, offset: 0 }, queries: [{ indexUid: 'places', q: 'x' }, { indexUid: 'streets', q: 'x' }] })
    expect(response.union!.hits).toHaveLength(2)
  })

  test('a failed request is reported on every entry, since Meilisearch cannot isolate it', async () => {
    fetchStub = stubFetch(() => Response.json({ message: 'Index `nope` not found.', code: 'index_not_found', type: 'invalid_request' }, { status: 400 }))

    const { results } = await meilisearch.multiSearch([{ index: 'nope', q: 'x' }, { index: 'streets', q: 'x' }])

    expect(results.map(r => r.index)).toEqual(['nope', 'streets'])
    expect(results.every(r => r.error && /not found/.test(r.error.message))).toBe(true)
    expect(meilisearch.capabilities.multiSearch.isolatedErrors).toBe(false)
  })
})

describe('Algolia multiSearch', () => {
  test('one queries request with every parameter encoded', async () => {
    fetchStub = stubFetch(() => Response.json({ results: [{ hits: [{ objectID: 'a' }], nbHits: 1 }, { hits: [], nbHits: 0 }] }))

    const { results } = await algolia.multiSearch([{ index: 'places', q: 'x', facets: ['city'] }, { index: 'streets', q: 'y' }], { limit: 5 })

    const body = fetchStub.requests[0]!.json
    expect(fetchStub.requests[0]!.url).toBe('https://APPID.algolia.net/1/indexes/*/queries')
    expect(body.requests[0].indexName).toBe('places')
    expect(Object.fromEntries(new URLSearchParams(body.requests[0].params))).toEqual({ query: 'x', page: '0', hitsPerPage: '5', facets: '["city"]' })
    expect(results.map(r => [r.index, r.estimatedTotalHits])).toEqual([['places', 1], ['streets', 0]])
  })

  test('union is unsupported', async () => {
    await expect(algolia.multiSearch([{ index: 'a' }], {}, { union: true })).rejects.toBeInstanceOf(SearchFeatureUnsupportedError)
  })
})

describe('OpenSearch multiSearch', () => {
  test('one _msearch NDJSON request, with per-search errors isolated', async () => {
    fetchStub = stubFetch(() => Response.json({
      responses: [
        { took: 1, hits: { total: { value: 1 }, hits: [{ _id: '1', _source: { name: 'A' } }] } },
        { error: { type: 'index_not_found_exception', reason: 'no such index [nope]' }, status: 404 },
      ],
    }))

    const { results } = await opensearch.multiSearch([{ index: 'places', q: 'a' }, { index: 'nope', q: 'a' }], { limit: 3 })

    const request = fetchStub.requests[0]!
    expect([request.method, request.url, request.headers['content-type']]).toEqual(['POST', 'http://os.example.test:9200/_msearch', 'application/x-ndjson'])
    const lines = request.body!.trim().split('\n').map(line => JSON.parse(line))
    expect(lines[0]).toEqual({ index: 'places' })
    expect(lines[1]).toMatchObject({ from: 0, size: 3, query: { multi_match: { query: 'a' } } })
    expect(lines[2]).toEqual({ index: 'nope' })
    expect(results[0]!.hits).toEqual([{ id: '1', name: 'A' }])
    expect(results[1]).toEqual({ index: 'nope', error: { message: 'no such index [nope]', status: 404 } })
  })
})
