import type { SearchCollectionSchema } from '@stacksjs/types'
import type { FetchStub, RecordedRequest } from './fixtures/fetch-stub'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { searchEngine } from '@stacksjs/config'
import meilisearch from '../src/drivers/meilisearch'
import opensearch, { mappingsFromSchema } from '../src/drivers/opensearch'
import typesense from '../src/drivers/typesense'
import { SearchSchemaError, settingsFromSchema, validateSearchSchema } from '../src/schema'
import { stubFetch } from './fixtures/fetch-stub'

/**
 * A collection created from a declared schema, rather than from types guessed
 * off a sample document.
 */

const BASE = 'http://ts.example.test:8108'
const original = { typesense: searchEngine.typesense, meilisearch: searchEngine.meilisearch, opensearch: searchEngine.opensearch }
let fetchStub: FetchStub | undefined

const streets: SearchCollectionSchema = {
  fields: [
    { name: 'name', type: 'string' },
    { name: 'city', type: 'string' },
    { name: 'location', type: 'geopoint' },
    { name: 'display', type: 'string', index: false, optional: true },
    { name: 'kind', type: 'string', facet: true },
    { name: 'rank', type: 'int32', sort: true },
  ],
  defaultSortingField: 'rank',
  tokenSeparators: ['-', '/'],
  symbolsToIndex: ['&'],
}

beforeEach(() => {
  searchEngine.typesense = { host: 'ts.example.test', port: 8108, protocol: 'http', apiKey: 'key' }
  searchEngine.meilisearch = { host: 'http://meili.example.test:7700', apiKey: 'master' }
  searchEngine.opensearch = { host: 'os.example.test', protocol: 'http', port: 9200, auth: '' }
  typesense.resetClient?.()
  meilisearch.resetClient?.()
})

afterEach(() => {
  fetchStub?.restore()
  fetchStub = undefined
  searchEngine.typesense = original.typesense
  searchEngine.meilisearch = original.meilisearch
  searchEngine.opensearch = original.opensearch
  typesense.resetClient?.()
  meilisearch.resetClient?.()
})

/** A Typesense that has no collections until one is created, and then has it. */
function typesenseServer(): (request: RecordedRequest) => Response {
  const collections = new Map<string, any>()
  return (request) => {
    const path = new URL(request.url).pathname
    const match = path.match(/^\/collections\/([^/]+)$/)
    if (request.method === 'GET' && match) {
      const found = collections.get(decodeURIComponent(match[1]!))
      return found ? Response.json(found) : new Response('{"message":"Not Found"}', { status: 404 })
    }
    if (request.method === 'POST' && path === '/collections') {
      collections.set(request.json.name, request.json)
      return Response.json(request.json, { status: 201 })
    }
    if (request.method === 'POST' && path.endsWith('/documents/import'))
      return new Response(request.body!.split('\n').map(() => '{"success":true}').join('\n'))
    return Response.json({})
  }
}

describe('Typesense, with a declared schema', () => {
  test('the collection is created with exactly the declared fields and options', async () => {
    fetchStub = stubFetch(typesenseServer())

    await typesense.createIndex('streets', { schema: streets })

    const create = fetchStub.requests.find(r => r.method === 'POST')!
    expect(create.url).toBe(`${BASE}/collections`)
    expect(create.json).toEqual({
      name: 'streets',
      fields: [
        { name: 'name', type: 'string' },
        { name: 'city', type: 'string' },
        { name: 'location', type: 'geopoint' },
        { name: 'display', type: 'string', index: false, optional: true },
        { name: 'kind', type: 'string', facet: true },
        { name: 'rank', type: 'int32', sort: true },
      ],
      default_sorting_field: 'rank',
      token_separators: ['-', '/'],
      symbols_to_index: ['&'],
    })
  })

  test('a filterable field is not made a facet, and later writes never patch the schema', async () => {
    fetchStub = stubFetch(typesenseServer())

    await typesense.createIndex('streets', { schema: streets, settings: { filterableAttributes: ['city', 'kind'] } })
    await typesense.updateSettings('streets', { filterableAttributes: ['city'], sortableAttributes: ['name'] })
    await typesense.addDocuments('streets', [{ id: 1, name: 'Main St', city: 'Berlin', location: [52.5, 13.4], rank: 3, extra: 'x' }])
    await typesense.addDocument('streets', { id: 2, name: 'High St', city: 'Berlin', location: [52.6, 13.5], rank: 1, more: 7 })

    expect(fetchStub.requests.filter(r => r.method === 'PATCH')).toEqual([])
    const created = fetchStub.requests.filter(r => r.method === 'POST' && r.url === `${BASE}/collections`)
    expect(created).toHaveLength(1)
    expect(created[0]!.json.fields.find((f: any) => f.name === 'city')).toEqual({ name: 'city', type: 'string' })
  })

  test('an existing collection is left as it is', async () => {
    fetchStub = stubFetch((request) => {
      if (request.method === 'GET') return Response.json({ name: 'streets', fields: [{ name: 'name', type: 'string' }] })
      return Response.json({})
    })

    await typesense.createIndex('streets', { schema: streets })

    expect(fetchStub.requests.map(r => r.method)).toEqual(['GET'])
  })

  test('a declared collection dropped out of band is recreated from the schema on the next write', async () => {
    let collectionExists = true
    let upserts = 0
    fetchStub = stubFetch((request) => {
      const path = new URL(request.url).pathname
      if (request.method === 'GET') return collectionExists ? Response.json({ name: 'streets' }) : new Response('{}', { status: 404 })
      if (request.method === 'POST' && path === '/collections') { collectionExists = true; return Response.json({}) }
      if (path.endsWith('/documents')) {
        upserts++
        return collectionExists ? Response.json({ id: '1' }) : new Response('{"message":"Not Found"}', { status: 404 })
      }
      return Response.json({})
    })

    await typesense.createIndex('streets', { schema: streets })
    collectionExists = false
    await typesense.addDocument('streets', { id: 1, name: 'Main St', rank: 1 })

    expect(upserts).toBe(2)
    expect(fetchStub.requests.some(r => r.method === 'POST' && new URL(r.url).pathname === '/collections')).toBe(true)
  })

  test('without a declared schema, filterable still means facet (unchanged)', async () => {
    fetchStub = stubFetch(typesenseServer())

    await typesense.createIndex('products', { settings: { filterableAttributes: ['status'] }, sampleDocument: { id: 1, status: 'open', price: 3 } })

    const create = fetchStub.requests.find(r => r.method === 'POST')!
    expect(create.json.fields.find((f: any) => f.name === 'status')).toMatchObject({ type: 'string', facet: true })
    expect(create.json.fields.find((f: any) => f.name === 'price')).toMatchObject({ type: 'int64', facet: false })
  })
})

describe('validateSearchSchema', () => {
  test.each([
    [{ fields: [{ name: 'location', type: 'point' }] }, /field "location": unknown type "point"/],
    [{ fields: [{ name: 'name', type: 'string' }, { name: 'name', type: 'string' }] }, /field "name": is declared more than once/],
    [{ fields: [{ name: 'name', type: 'string' }], defaultSortingField: 'name' }, /field "name": `defaultSortingField` must be int32, int64 or float/],
    [{ fields: [{ name: 'rank', type: 'int32', optional: true }], defaultSortingField: 'rank' }, /field "rank": `defaultSortingField` cannot be optional/],
    [{ fields: [{ name: 'name', type: 'string' }], defaultSortingField: 'rank' }, /field "rank": `defaultSortingField` names a field/],
    [{ fields: [{ name: 'id', type: 'int64' }] }, /field "id": the document id must be typed `string`/],
    [{ fields: [{ name: 'name', type: 'string' }], tokenSeparators: ['--'] }, /tokenSeparators/],
    [{ fields: [] }, /non-empty/],
  ])('refuses %j', (schema, message) => {
    expect(() => validateSearchSchema('streets', schema as SearchCollectionSchema)).toThrow(SearchSchemaError)
    expect(() => validateSearchSchema('streets', schema as SearchCollectionSchema)).toThrow(message)
  })

  test('an invalid schema fails before anything is sent', async () => {
    fetchStub = stubFetch(typesenseServer())

    await expect(typesense.createIndex('streets', { schema: { fields: [{ name: 'x', type: 'nope' as never }] } })).rejects.toThrow(/field "x"/)
    expect(fetchStub.requests).toEqual([])
  })
})

describe('the portable parts, on schemaless engines', () => {
  test('settingsFromSchema: indexed text searchable, facets and geo filterable, sort fields and geo sortable', () => {
    const { settings, ignored } = settingsFromSchema(streets, '_geo')
    expect(settings).toEqual({
      searchableAttributes: ['name', 'city', 'kind'],
      filterableAttributes: ['_geo', 'kind'],
      sortableAttributes: ['_geo', 'rank'],
    })
    expect(ignored).toEqual(['defaultSortingField'])
  })

  test('Meilisearch creates the index and applies the mapped settings and separators', async () => {
    fetchStub = stubFetch(() => Response.json({ taskUid: 1, indexUid: 'streets', status: 'enqueued', type: 'indexCreation', enqueuedAt: new Date().toISOString() }, { status: 202 }))

    await meilisearch.createIndex('streets', { primaryKey: 'id', schema: streets })

    const [create, settings] = fetchStub.requests
    expect([create!.method, new URL(create!.url).pathname, create!.json]).toEqual(['POST', '/indexes', { uid: 'streets', primaryKey: 'id' }])
    expect([settings!.method, new URL(settings!.url).pathname]).toEqual(['PATCH', '/indexes/streets/settings'])
    expect(settings!.json).toMatchObject({
      searchableAttributes: ['name', 'city', 'kind'],
      filterableAttributes: ['_geo', 'kind'],
      sortableAttributes: ['_geo', 'rank'],
      separatorTokens: ['-', '/'],
      nonSeparatorTokens: ['&'],
    })
  })

  test('OpenSearch maps the schema onto index mappings', async () => {
    fetchStub = stubFetch(() => Response.json({ acknowledged: true }))

    await opensearch.createIndex('streets', { schema: streets })

    const request = fetchStub.requests[0]!
    expect([request.method, request.url]).toEqual(['PUT', 'http://os.example.test:9200/streets'])
    expect(request.json.mappings.properties).toEqual(mappingsFromSchema('streets', streets).properties)
    expect(request.json.mappings.properties).toMatchObject({
      location: { type: 'geo_point' },
      display: { type: 'text', index: false },
      kind: { type: 'text', fields: { keyword: { type: 'keyword', ignore_above: 256 } } },
      rank: { type: 'integer' },
    })
    expect(request.json).not.toHaveProperty('schema')
  })
})
