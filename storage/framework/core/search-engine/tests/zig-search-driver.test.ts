import type { FetchStub } from './fixtures/fetch-stub'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { searchEngine } from '@stacksjs/config'
import zigSearch, { deriveZigSearchScopedKey } from '../src/drivers/zig-search'
import { stubFetch } from './fixtures/fetch-stub'

const original = (searchEngine as any).zigSearch
let fetchStub: FetchStub | undefined
const temps: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-zig-search-'))
  temps.push(dir)
  return dir
}

beforeEach(() => {
  ;(searchEngine as any).zigSearch = {
    mode: 'server',
    host: 'zs.example.test',
    port: 8108,
    protocol: 'http',
    apiKey: 'admin-key',
    namespace: 'tenant-1',
  }
  zigSearch.resetClient?.()
})

afterEach(() => {
  fetchStub?.restore()
  fetchStub = undefined
  ;(searchEngine as any).zigSearch = original
  zigSearch.resetClient?.()
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('zig-search driver (server mode)', () => {
  test('search sends native /v1/collections/{name}/search with Bearer key, namespace, filter, sort, and geo', async () => {
    fetchStub = stubFetch(() => Response.json({
      found: 1,
      found_exact: true,
      hits: [{ document: { id: '1', name: 'Alexanderplatz' }, score: { missing: 0, typos: 0, proximity: 0, attribute: 0, inexact: 0 } }],
    }))

    const res = await zigSearch.search('streets', {
      q: 'alex',
      limit: 5,
      offset: 10,
      filter: { country: 'DE' },
      sort: { rank: 'desc' },
      geo: { field: 'location', near: { lat: 52.52, lng: 13.405 }, radiusKm: 2 },
    })

    const req = fetchStub.requests[0]!
    expect([req.method, req.url]).toEqual(['POST', 'http://zs.example.test:8108/v1/collections/streets/search'])
    expect(req.headers.authorization).toBe('Bearer admin-key')
    expect(req.headers['x-namespace']).toBe('tenant-1')
    expect(req.json).toMatchObject({
      q: 'alex',
      limit: 5,
      offset: 10,
      filter: '(country = "DE") AND geo_radius(location, 52.52, 13.405, 2000)',
      sort: '-rank,location@52.52:13.405',
    })
    expect(res.estimatedTotalHits).toBe(1)
    expect(res.hits[0]!.name).toBe('Alexanderplatz')
  })

  test('offline scoped search keys follow zss_<id>.<b64url>.<hmac_hex>', async () => {
    const scoped = await zigSearch.createScopedSearchKey('my-search-key', {
      indexes: ['streets'],
      filter: { tenant_id: 42 },
      expiresAt: new Date('2030-01-01T00:00:00Z'),
    })
    expect(scoped.startsWith('zss_')).toBe(true)
    expect(scoped.split('.').length).toBe(3)
    expect(scoped).toBe(deriveZigSearchScopedKey('my-search-key', {
      filter: 'tenant_id = 42',
      collections: 'streets',
      expires: 1893456000,
    }))
  })

  test('health, aliases, and streaming import speak native /v1 endpoints', async () => {
    fetchStub = stubFetch((req) => {
      const path = new URL(req.url).pathname
      if (path === '/health') return Response.json({ ok: true })
      if (path === '/v1/aliases/live') return Response.json({ alias: 'live', collection: 'v2' })
      if (path === '/v1/collections/items/documents') return Response.json({ indexed: 2 })
      return Response.json({})
    })

    expect(await zigSearch.health()).toEqual({ ok: true })
    expect(await zigSearch.upsertAlias('live', 'v2')).toEqual({ alias: 'live', index: 'v2' })
    const imported = await zigSearch.importDocuments('items', [{ id: '1', name: 'A' }, { id: '2', name: 'B' }])
    expect(imported).toEqual({ imported: 2, failed: 0, failureSample: [] })
  })

  test('supports SearchHQ pool url without port, omits empty namespace, sends NDJSON content-type, stem, typos, and timeout_ms', async () => {
    ;(searchEngine as any).zigSearch = {
      mode: 'server',
      url: 'https://pool.searchhq.org/',
      apiKey: 'shq_test_key',
      namespace: '',
    }
    zigSearch.resetClient?.()

    fetchStub = stubFetch((req) => {
      const path = new URL(req.url).pathname
      if (path.endsWith('/documents')) return Response.json({ put: 1, failed: 0, refused: 0 })
      if (path.endsWith('/search')) return Response.json({ found: 1, hits: [{ document: { id: '1', name: 'Half Dome' } }] })
      return Response.json({})
    })

    await zigSearch.createIndex('trails', {
      schema: {
        stem: 'en',
        fields: [
          { name: 'name', type: 'string' },
          { name: 'country', type: 'string', facet: true },
        ],
      },
    })
    await zigSearch.addDocuments('trails', [{ id: '1', name: 'Half Dome', country: 'US' }])
    await zigSearch.search('trails', { q: 'half dom', typos: 2, timeout_ms: 400 })

    const [createReq, addReq, searchReq] = fetchStub.requests
    expect(createReq!.url).toBe('https://pool.searchhq.org/v1/collections/trails')
    expect(createReq!.headers.authorization).toBe('Bearer shq_test_key')
    expect(createReq!.headers['x-namespace']).toBeUndefined()
    expect(createReq!.json).toMatchObject({ id: 'id', fields: ['name', 'country'], text: { stem: 'en' } })

    expect(addReq!.url).toBe('https://pool.searchhq.org/v1/collections/trails/documents')
    expect(addReq!.headers['content-type']).toBe('application/x-ndjson')
    expect(addReq!.body).toBe('{"id":"1","name":"Half Dome","country":"US"}\n')

    expect(searchReq!.url).toBe('https://pool.searchhq.org/v1/collections/trails/search')
    expect(searchReq!.json).toMatchObject({ q: 'half dom', typos: 2, timeout_ms: 400 })
  })

  test('omits default https port when protocol is https and port is unset', async () => {
    ;(searchEngine as any).zigSearch = {
      mode: 'server',
      protocol: 'https',
      host: 'pool.searchhq.org',
      apiKey: 'shq_test_key',
    }
    zigSearch.resetClient?.()
    fetchStub = stubFetch(() => Response.json({ ok: true }))

    expect(await zigSearch.health()).toEqual({ ok: true })
    expect(fetchStub.requests[0]!.url).toBe('https://pool.searchhq.org/health')
  })
})

const localBinding = join(homedir(), 'Code/Libraries/zig-search/ts/index.ts')
const localLib = join(homedir(), 'Code/Libraries/zig-search/zig-out/lib/libzig-search.dylib')
const describeEmbedded = existsSync(localBinding) && existsSync(localLib) ? describe : describe.skip

describeEmbedded('zig-search driver (embedded mode — zero server)', () => {
  test('runs createIndex, addDocuments, search, filters, aliases, multiSearch, and metrics in-process', async () => {
    ;(searchEngine as any).zigSearch = {
      mode: 'embedded',
      dataDir: tempDir(),
      bindingPath: localBinding,
    }
    zigSearch.resetClient?.()

    expect(await zigSearch.health()).toEqual({ ok: true })

    await zigSearch.createIndex('books_v1', {
      schema: {
        fields: [
          { name: 'title', type: 'string' },
          { name: 'author', type: 'string', facet: true, sort: true },
          { name: 'year', type: 'int32', sort: true },
        ],
      },
    })

    await zigSearch.addDocuments('books_v1', [
      { id: '1', title: 'The Hobbit', author: 'Tolkien', year: 1937 },
      { id: '2', title: 'Dune', author: 'Herbert', year: 1965 },
      { id: '3', title: 'The Lord of the Rings', author: 'Tolkien', year: 1954 },
    ])

    await zigSearch.upsertAlias('books', 'books_v1')

    const found = await zigSearch.search('books', {
      q: 'the',
      filter: { author: 'Tolkien' },
      sort: 'year:asc',
      facets: ['author'],
    })
    expect(found.estimatedTotalHits).toBe(2)
    expect(found.hits.map(h => h.id)).toEqual(['1', '3'])
    expect(found.facetDistribution?.author).toEqual({ Tolkien: 2 })

    const multi = await zigSearch.multiSearch([
      { index: 'books', q: 'hobbit' },
      { index: 'books', q: 'dune' },
    ], {}, { union: true })
    expect(multi.union!.hits.map(h => h.id)).toEqual(['1', '2'])

    const m = await zigSearch.metrics()
    expect(m.documents).toBe(3)

    await zigSearch.deleteDocument('books_v1', '2')
    expect((await zigSearch.metrics()).documents).toBe(2)
  })
})

test('maps server preset values to the shared search parameters', async () => {
  const params = { q: 'ramen' }
  const preset = { name: 'lunch', value: params }
  fetchStub = stubFetch(req => Response.json(req.url.endsWith('/presets') ? { presets: [preset] } : preset))
  const expected = { name: 'lunch', params }
  expect(await zigSearch.upsertPreset('lunch', params)).toEqual(expected)
  expect(fetchStub.requests[0]?.json).toEqual({ value: params })
  expect(await zigSearch.getPreset('lunch')).toEqual(expected)
  expect(await zigSearch.listPresets()).toEqual([expected])
})

test('imports split NDJSON chunks and reports rejected source lines', async () => {
  fetchStub = stubFetch(() => Response.json({ indexed: 1 }))
  const data = new TextEncoder().encode('{"id":"1","name":"Café"}\n[]\n{"id":"2"}')
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const split = data.indexOf(195) + 1
      controller.enqueue(data.slice(0, split))
      controller.enqueue(data.slice(split))
      controller.close()
    },
  })
  const result = await zigSearch.importDocuments('items', stream, { batchSize: 1 })
  expect(result).toEqual({ imported: 2, failed: 1, failureSample: [{ line: 2, error: 'not a JSON object' }] })
  expect(fetchStub.requests.map(req => req.json)).toEqual([{ id: '1', name: 'Café' }, { id: '2' }])
})
