import type { FetchStub } from './fixtures/fetch-stub'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { searchEngine } from '@stacksjs/config'
import typesense, { TYPESENSE_MAX_QUERY_STRING } from '../src/drivers/typesense'
import { stubFetch } from './fixtures/fetch-stub'

/**
 * Typesense search parameters reach Typesense, and what Typesense says about
 * each hit reaches the caller.
 */

const BASE = 'http://ts.example.test:8108'
const originalOptions = searchEngine.typesense
let fetchStub: FetchStub | undefined

beforeEach(() => {
  searchEngine.typesense = { host: 'ts.example.test', port: 8108, protocol: 'http', apiKey: 'key' }
  typesense.resetClient?.()
})

afterEach(() => {
  fetchStub?.restore()
  fetchStub = undefined
  searchEngine.typesense = originalOptions
  typesense.resetClient?.()
})

function lastQuery(): Record<string, string> {
  const request = fetchStub!.requests.at(-1)!
  expect(request.method).toBe('GET')
  const url = new URL(request.url)
  expect(`${url.origin}${url.pathname}`).toBe(`${BASE}/collections/streets/documents/search`)
  return Object.fromEntries(url.searchParams)
}

const rankedResult = {
  found: 2,
  out_of: 1000,
  search_time_ms: 3,
  facet_counts: [{ field_name: 'city', counts: [{ value: 'Berlin', count: 2, highlighted: 'Berlin' }], stats: { total_values: 1 } }],
  hits: [
    {
      document: { id: '1', name: 'Hauptstraße' },
      text_match: 578730123365187705,
      text_match_info: { best_field_score: '1108091338752', fields_matched: 1, tokens_matched: 1 },
      geo_distance_meters: { location: 120 },
      highlights: [{ field: 'name', snippet: '<mark>Haupt</mark>straße' }],
    },
    {
      document: { id: '2', name: 'Hauptweg' },
      text_match: 578730089005449337,
      geo_distance_meters: { location: 950 },
    },
  ],
}

describe('Typesense search parameter pass-through', () => {
  test('prefix, num_typos and query_by_weights reach Typesense unchanged', async () => {
    fetchStub = stubFetch(() => Response.json(rankedResult))

    await typesense.search('streets', {
      q: 'haupt',
      query_by: ['name', 'alt_names'],
      prefix: [true, false],
      num_typos: 1,
      query_by_weights: [3, 1],
      min_len_1typo: 4,
      typo_tokens_threshold: 1,
      drop_tokens_threshold: 0,
      text_match_type: 'max_weight',
      prioritize_token_position: true,
      search_cutoff_ms: 15,
      max_candidates: 4,
      exclude_fields: 'search_tokens',
      limit: 5,
    })

    expect(lastQuery()).toEqual({
      q: 'haupt',
      query_by: 'name,alt_names',
      per_page: '5',
      page: '1',
      prefix: 'true,false',
      num_typos: '1',
      query_by_weights: '3,1',
      min_len_1typo: '4',
      typo_tokens_threshold: '1',
      drop_tokens_threshold: '0',
      text_match_type: 'max_weight',
      prioritize_token_position: 'true',
      search_cutoff_ms: '15',
      max_candidates: '4',
      exclude_fields: 'search_tokens',
    })
  })

  test('the portable keys are translated exactly as before', async () => {
    fetchStub = stubFetch(() => Response.json(rankedResult))

    await typesense.search('streets', {
      query: 'main',
      queryBy: 'name',
      perPage: 10,
      page: 2,
      filter: { city: 'Berlin' },
      sort: { population: 'desc' },
    })

    expect(lastQuery()).toEqual({
      q: 'main',
      query_by: 'name',
      per_page: '10',
      page: '2',
      filter_by: 'city:=`Berlin`',
      sort_by: 'population:desc',
    })
  })

  test('undefined extras are left out, and objects are refused with the key named', async () => {
    fetchStub = stubFetch(() => Response.json(rankedResult))

    await typesense.search('streets', { q: 'a', query_by: 'name', group_by: undefined })
    expect(lastQuery()).not.toHaveProperty('group_by')

    await expect(typesense.search('streets', { q: 'a', query_by: 'name', facet_by: { city: true } })).rejects.toThrow(/`facet_by`/)
  })

  test('a search too long for a URL goes through /multi_search as a POST body', async () => {
    fetchStub = stubFetch(() => Response.json({ results: [rankedResult] }))
    const ids = Array.from({ length: 1000 }, (_, i) => `id${i}`)

    const result = await typesense.search('streets', { q: 'haupt', query_by: 'name', filter_by: `id:[${ids.join(',')}]`, num_typos: 0 })

    expect(`id:[${ids.join(',')}]`.length).toBeGreaterThan(TYPESENSE_MAX_QUERY_STRING)
    const request = fetchStub.requests[0]!
    expect([request.method, request.url]).toEqual(['POST', `${BASE}/multi_search`])
    expect(request.json.searches).toHaveLength(1)
    expect(request.json.searches[0]).toMatchObject({ collection: 'streets', q: 'haupt', query_by: 'name', num_typos: '0' })
    expect(request.json.searches[0].filter_by).toContain('id999')
    expect(result.hits.map(hit => hit.id)).toEqual(['1', '2'])
  })

  test('a failed long search is an error, not an empty result', async () => {
    fetchStub = stubFetch(() => Response.json({ results: [{ code: 404, error: 'Not found.' }] }))

    await expect(typesense.search('streets', { q: 'a', query_by: 'name', filter_by: 'x'.repeat(TYPESENSE_MAX_QUERY_STRING + 1) })).rejects.toThrow(/404.*Not found/)
  })
})

describe('Typesense hit metadata', () => {
  test('text-match score, its breakdown, geo distance and highlights are on each hit', async () => {
    fetchStub = stubFetch(() => Response.json(rankedResult))

    const result = await typesense.search('streets', { q: 'haupt', query_by: 'name', sort_by: 'location(52.5, 13.4):asc' })

    const [first, second] = result.hits
    expect(first!._meta?.textMatch).toBe(578730123365187705)
    expect(first!._meta?.textMatchInfo).toEqual({ best_field_score: '1108091338752', fields_matched: 1, tokens_matched: 1 })
    expect(first!._meta?.geoDistanceMeters).toEqual({ location: 120 })
    expect(first!._meta?.highlights).toEqual([{ field: 'name', snippet: '<mark>Haupt</mark>straße' }])
    expect(second!._meta?.geoDistanceMeters?.location).toBe(950)
    expect(second!._meta?.raw).toMatchObject({ text_match: 578730089005449337 })
  })

  test('hits are still the documents', async () => {
    fetchStub = stubFetch(() => Response.json(rankedResult))

    const result = await typesense.search('streets', { q: 'haupt', query_by: 'name' })

    expect(result.hits[0]).toMatchObject({ id: '1', name: 'Hauptstraße' })
    expect(result).toMatchObject({ estimatedTotalHits: 2, processingTimeMs: 3, query: 'haupt' })
  })

  test('a hit Typesense said nothing about carries no _meta', async () => {
    fetchStub = stubFetch(() => Response.json({ found: 1, hits: [{ document: { id: '7' } }] }))

    const result = await typesense.search('streets', { q: '', query_by: 'name' })

    expect(result.hits).toEqual([{ id: '7' }])
  })

  test('facet counts are on the response', async () => {
    fetchStub = stubFetch(() => Response.json(rankedResult))

    const result = await typesense.search('streets', { q: 'haupt', query_by: 'name', facet_by: 'city' })

    expect(result.facetCounts).toEqual([
      { field: 'city', counts: [{ value: 'Berlin', count: 2, highlighted: 'Berlin' }], stats: { total_values: 1 } },
    ])
  })

  test('grouped hits come back as groups, and flattened as hits', async () => {
    fetchStub = stubFetch(() => Response.json({
      found: 2,
      grouped_hits: [
        { group_key: ['Berlin'], found: 2, hits: [{ document: { id: '1' }, text_match: 10 }, { document: { id: '2' }, text_match: 9 }] },
      ],
    }))

    const result = await typesense.search('streets', { q: 'haupt', query_by: 'name', group_by: 'city', group_limit: 2 })

    expect(lastQuery()).toMatchObject({ group_by: 'city', group_limit: '2' })
    expect(result.groups).toHaveLength(1)
    expect(result.groups![0]!.groupKey).toEqual(['Berlin'])
    expect(result.hits.map(hit => [hit.id, hit._meta?.textMatch])).toEqual([['1', 10], ['2', 9]])
  })
})
