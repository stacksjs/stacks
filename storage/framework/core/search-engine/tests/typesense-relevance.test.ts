import type { RecordedRequest } from './fixtures/fetch-stub'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { searchEngine } from '@stacksjs/config'
import meilisearch from '../src/drivers/meilisearch'
import typesense from '../src/drivers/typesense'
import { SearchFeatureUnsupportedError } from '../src/errors'
import { stubFetch } from './fixtures/fetch-stub'

/**
 * Synonyms, curation and presets against Typesense 30's set-based API, and
 * the per-collection routes on older servers (see #3552).
 */

const original = searchEngine.typesense
let restoreFetch: (() => void) | undefined

beforeEach(() => {
  searchEngine.typesense = { host: 'ts.example.test', port: 8108, protocol: 'http', apiKey: 'key' }
  typesense.resetClient?.()
})

afterEach(() => {
  restoreFetch?.()
  restoreFetch = undefined
  searchEngine.typesense = original
  typesense.resetClient?.()
})

/** A Typesense of the given version with in-memory sets, collections and presets. */
function server(version: string, collections: Record<string, Record<string, unknown>> = { streets: { name: 'streets' } }) {
  const sets: Record<string, { items: any[] }> = {}
  const presets: Record<string, Record<string, unknown>> = {}
  const calls: string[] = []
  const stub = stubFetch((request: RecordedRequest) => {
    const url = new URL(request.url)
    const path = decodeURIComponent(url.pathname)
    if (path !== '/debug') calls.push(`${request.method} ${path}`)
    if (path === '/debug') return Response.json({ state: 1, version })
    const notFound = () => new Response('{"message":"Not Found"}', { status: 404 })

    let match = path.match(/^\/(synonym_sets|curation_sets)\/([^/]+)(?:\/items\/([^/]+))?$/)
    if (match) {
      const [, , name, item] = match
      const set = sets[name!]
      if (item) {
        if (!set) return notFound()
        if (request.method === 'PUT') {
          set.items = [...set.items.filter(i => i.id !== item), { id: item, ...request.json }]
          return Response.json({ id: item, ...request.json })
        }
        if (request.method === 'DELETE') {
          const had = set.items.some(i => i.id === item)
          set.items = set.items.filter(i => i.id !== item)
          return had ? Response.json({ id: item }) : notFound()
        }
      }
      if (request.method === 'GET') return set ? Response.json({ name, ...set }) : notFound()
      if (request.method === 'PUT') {
        sets[name!] = { items: request.json.items ?? [] }
        return Response.json({ name, ...sets[name!] })
      }
    }
    match = path.match(/^\/collections\/([^/]+)$/)
    if (match) {
      const collection = collections[match[1]!]
      if (!collection) return notFound()
      if (request.method === 'PATCH') Object.assign(collection, request.json)
      return Response.json(collection)
    }
    match = path.match(/^\/presets\/([^/]+)$/)
    if (match) {
      const name = match[1]!
      if (request.method === 'PUT') { presets[name] = request.json.value; return Response.json({ name, value: presets[name] }) }
      if (request.method === 'GET') return presets[name] ? Response.json({ name, value: presets[name] }) : notFound()
      if (request.method === 'DELETE') { const had = Boolean(presets[name]); delete presets[name]; return had ? Response.json({ name }) : notFound() }
    }
    if (path === '/presets') return Response.json({ presets: Object.entries(presets).map(([name, value]) => ({ name, value })) })
    if (path.endsWith('/documents/search')) return Response.json({ found: 0, hits: [] })
    return Response.json({})
  })
  restoreFetch = stub.restore
  return { sets, presets, collections, calls, requests: stub.requests }
}

describe('synonyms on Typesense 30', () => {
  test('are one set, named as the upgrade migration names it, and linked to the collection', async () => {
    const ts = server('30.2', { streets: { name: 'streets', synonym_sets: ['shared'] } })

    await typesense.updateSynonyms('streets', { st: ['street', 'strasse'], ave: ['avenue'] })

    expect(ts.sets.streets_synonyms_index!.items).toEqual([
      { id: 'stacks-st', root: 'st', synonyms: ['street', 'strasse'] },
      { id: 'stacks-ave', root: 'ave', synonyms: ['avenue'] },
    ])
    // The existing link is kept.
    expect(ts.collections.streets!.synonym_sets).toEqual(['shared', 'streets_synonyms_index'])
    expect(ts.calls.some(call => call.includes('/collections/streets/synonyms'))).toBe(false)
    expect(await typesense.getSynonyms('streets')).toEqual({ st: ['street', 'strasse'], ave: ['avenue'] })
  })

  test('reads synonyms the upgrade migrated, multi-way ones included', async () => {
    const ts = server('30.0')
    ts.sets.streets_synonyms_index = { items: [{ id: 'm1', synonyms: ['rd', 'road'] }] }

    expect(await typesense.getSynonyms('streets')).toEqual({ rd: ['road'], road: ['rd'] })
  })

  test('reset empties the set and keeps the link; nothing to reset is fine', async () => {
    const ts = server('30.2')
    expect(await typesense.resetSynonyms('streets')).toBeTruthy()
    await typesense.updateSynonyms('streets', { st: ['street'] })
    await typesense.resetSynonyms('streets')

    expect(ts.sets.streets_synonyms_index!.items).toEqual([])
    expect(ts.collections.streets!.synonym_sets).toEqual(['streets_synonyms_index'])
  })

  test('the version is read once', async () => {
    const ts = server('30.2')
    await typesense.getSynonyms('streets')
    await typesense.getSynonyms('streets')
    expect(ts.requests.filter(r => r.url.endsWith('/debug'))).toHaveLength(1)
  })
})

describe('curation', () => {
  test('pins a document to position 1 and hides another, in a linked curation set', async () => {
    const ts = server('30.2')

    const saved = await typesense.upsertCuration('streets', { id: 'main-st', query: 'main street', pin: [{ id: '42', position: 1 }], hide: ['7'] })

    expect(ts.sets.streets_curations_index!.items).toEqual([
      { id: 'main-st', rule: { query: 'main street', match: 'exact' }, includes: [{ id: '42', position: 1 }], excludes: [{ id: '7' }] },
    ])
    expect(ts.collections.streets!.curation_sets).toEqual(['streets_curations_index'])
    expect(saved).toEqual({ id: 'main-st', query: 'main street', match: 'exact', pin: [{ id: '42', position: 1 }], hide: ['7'] })
    expect(await typesense.listCurations('streets')).toEqual([saved])

    await typesense.deleteCuration('streets', 'main-st')
    await typesense.deleteCuration('streets', 'main-st')
    expect(await typesense.listCurations('streets')).toEqual([])
  })

  test('uses /collections/{c}/overrides before Typesense 30', async () => {
    const ts = server('29.0')

    await typesense.upsertCuration('streets', { id: 'pin', query: 'main', match: 'contains', pin: [{ id: '1', position: 1 }], filterCuratedHits: true })

    const put = ts.requests.find(r => r.method === 'PUT')!
    expect(new URL(put.url).pathname).toBe('/collections/streets/overrides/pin')
    expect(put.json).toEqual({ rule: { query: 'main', match: 'contains' }, includes: [{ id: '1', position: 1 }], filter_curated_hits: true })
  })

  test('refuses a rule that applies to nothing, or a bad position', async () => {
    server('30.2')
    await expect(typesense.upsertCuration('streets', { id: 'x', pin: [{ id: '1', position: 1 }] })).rejects.toThrow(/`query` or a `filterBy`/)
    await expect(typesense.upsertCuration('streets', { id: 'x', query: 'a', pin: [{ id: '1', position: 0 }] })).rejects.toThrow(/1-based/)
  })
})

describe('presets', () => {
  test('store translated parameters and apply with the preset search parameter', async () => {
    const ts = server('30.2')

    const preset = await typesense.upsertPreset('street_typeahead', {
      queryBy: ['name', 'alt_names'],
      filter: { country: 'DE' },
      sort_by: '_text_match(buckets: 10):desc',
      prefix: [true, false],
      num_typos: 1,
      limit: 8,
    })

    expect(ts.presets.street_typeahead).toEqual({
      query_by: 'name,alt_names',
      filter_by: 'country:=`DE`',
      sort_by: '_text_match(buckets: 10):desc',
      per_page: '8',
      prefix: 'true,false',
      num_typos: '1',
    })
    expect(preset.name).toBe('street_typeahead')
    expect(await typesense.getPreset('street_typeahead')).toEqual({ name: 'street_typeahead', params: ts.presets.street_typeahead! })
    expect(await typesense.listPresets()).toHaveLength(1)

    await typesense.search('streets', { q: 'haupt', query_by: 'name', preset: 'street_typeahead' })
    const search = ts.requests.find(r => r.url.includes('/documents/search'))!
    expect(new URL(search.url).searchParams.get('preset')).toBe('street_typeahead')

    await typesense.deletePreset('street_typeahead')
    expect(await typesense.getPreset('street_typeahead')).toBeNull()
    await typesense.deletePreset('street_typeahead')
  })

  test('a preset cannot store a geo point', async () => {
    server('30.2')
    await expect(typesense.upsertPreset('near', { geo: { field: 'location', near: { lat: 1, lng: 2 } } })).rejects.toThrow(/cannot store `geo`/)
  })
})

describe('repointing an alias carries the set links to the new collection', () => {
  test('the new collection gets the old one\'s synonym and curation sets before the alias moves', async () => {
    const ts = server('30.2', {
      streets_v1: { name: 'streets_v1', synonym_sets: ['streets_synonyms_index'], curation_sets: ['streets_curations_index'] },
      streets_v2: { name: 'streets_v2' },
    })
    const restoreServer = restoreFetch!
    // The alias lookup is answered here; everything else by the server above.
    const inner = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/aliases/streets') && (init?.method ?? 'GET') === 'GET')
        return Response.json({ name: 'streets', collection_name: 'streets_v1' })
      if (url.endsWith('/aliases/streets'))
        return Response.json({ name: 'streets', collection_name: 'streets_v2' })
      return inner(input, init)
    }) as typeof fetch
    restoreFetch = () => { globalThis.fetch = inner; restoreServer() }

    await typesense.upsertAlias('streets', 'streets_v2')

    expect(ts.collections.streets_v2).toMatchObject({ synonym_sets: ['streets_synonyms_index'], curation_sets: ['streets_curations_index'] })
  })
})

test('ranking and typo settings stay unsupported, and say how to do it instead', async () => {
  await expect(typesense.updateTypoTolerance('streets', {})).rejects.toThrow(/upsertPreset\(\)/)
  await expect(typesense.updateRankingRules('streets', [])).rejects.toBeInstanceOf(SearchFeatureUnsupportedError)
})

test('engines without curation or presets say so', async () => {
  expect(meilisearch.capabilities).toMatchObject({ curation: false, presets: false })
  await expect(meilisearch.upsertCuration('x', { id: 'a', query: 'b' })).rejects.toBeInstanceOf(SearchFeatureUnsupportedError)
  await expect(meilisearch.upsertPreset('x', {})).rejects.toBeInstanceOf(SearchFeatureUnsupportedError)
})
