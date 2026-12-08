import type { FetchStub } from './fixtures/fetch-stub'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { searchEngine } from '@stacksjs/config'
import algolia, { configure as configureAlgolia } from '../src/drivers/algolia'
import meilisearch from '../src/drivers/meilisearch'
import opensearch from '../src/drivers/opensearch'
import typesense from '../src/drivers/typesense'
import { formatSearchEngineStatus, readSearchEngineStatus, searchEngineHealthProbe } from '../src/health'
import { stubFetch } from './fixtures/fetch-stub'

/** Readiness and resource use, without throwing and without hanging. */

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

describe('Typesense health()', () => {
  test('ok once it serves requests', async () => {
    fetchStub = stubFetch(() => Response.json({ ok: true }))
    expect(await typesense.health()).toEqual({ ok: true })
    expect(fetchStub.requests[0]!.url).toBe('http://ts.example.test:8108/health')
  })

  test('not ok while still loading its index (503)', async () => {
    fetchStub = stubFetch(() => Response.json({ ok: false }, { status: 503 }))
    expect(await typesense.health()).toEqual({ ok: false, detail: 'HTTP 503 (still loading or not ready)', loading: true })
  })

  test('a 503 with a resource error is a lasting problem, not loading', async () => {
    fetchStub = stubFetch(() => Response.json({ ok: false, resource_error: 'OUT_OF_DISK' }, { status: 503 }))
    expect(await typesense.health()).toEqual({ ok: false, detail: 'OUT_OF_DISK' })
  })

  test('not ok, with the reason, when out of memory', async () => {
    fetchStub = stubFetch(() => Response.json({ ok: false, resource_error: 'OUT_OF_MEMORY' }))
    expect(await typesense.health()).toEqual({ ok: false, detail: 'OUT_OF_MEMORY' })
  })

  test('a refused connection is a result, not a throw', async () => {
    fetchStub = stubFetch(() => { throw new TypeError('Unable to connect') })
    expect(await typesense.health()).toEqual({ ok: false, detail: 'Unable to connect' })
  })

  test('a node that never answers is cut off at the timeout and its request aborted', async () => {
    let aborted = false
    const originalFetch = globalThis.fetch
    globalThis.fetch = ((_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true
        reject(new Error('aborted'))
      })
    })) as typeof fetch
    try {
      const started = Date.now()
      expect(await typesense.health({ timeoutMs: 50 })).toEqual({ ok: false, detail: 'no answer within 50ms' })
      expect(Date.now() - started).toBeLessThan(1000)
      expect(aborted).toBe(true)
    }
    finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe('Typesense metrics()', () => {
  test('resident memory and disk in bytes, and documents per collection', async () => {
    fetchStub = stubFetch((request) => {
      const path = new URL(request.url).pathname
      if (path === '/metrics.json') return Response.json({ typesense_memory_resident_bytes: '734003200', typesense_memory_active_bytes: '700000000', system_disk_used_bytes: '1073741824' })
      if (path === '/stats.json') return Response.json({ latency_ms: {}, requests_per_second: {} })
      return Response.json([{ name: 'streets', num_documents: 30_000_000 }, { name: 'places', num_documents: 120 }])
    })

    const metrics = await typesense.metrics()

    expect(metrics).toMatchObject({
      memoryBytes: 734003200,
      diskBytes: 1073741824,
      documents: 30_000_120,
      indexes: [{ name: 'streets', documents: 30_000_000 }, { name: 'places', documents: 120 }],
    })
    expect((metrics.raw as any).metrics.typesense_memory_active_bytes).toBe('700000000')
  })
})

describe('other drivers', () => {
  test('Meilisearch: /health and /stats', async () => {
    fetchStub = stubFetch((request) => {
      const path = new URL(request.url).pathname
      if (path === '/health') return Response.json({ status: 'available' })
      return Response.json({ databaseSize: 4096, usedDatabaseSize: 2048, lastUpdate: null, indexes: { streets: { numberOfDocuments: 7, isIndexing: false, fieldDistribution: {} } } })
    })

    expect(await meilisearch.health()).toEqual({ ok: true })
    expect(await meilisearch.metrics()).toMatchObject({ diskBytes: 4096, documents: 7, indexes: [{ name: 'streets', documents: 7 }] })
  })

  test('OpenSearch: a red cluster is not ok; stats give heap, store and documents', async () => {
    fetchStub = stubFetch((request) => {
      const path = new URL(request.url).pathname
      if (path === '/_cluster/health') return Response.json({ status: 'red' })
      if (path === '/_cluster/stats') return Response.json({ indices: { docs: { count: 9 }, store: { size_in_bytes: 512 } }, nodes: { jvm: { mem: { heap_used_in_bytes: 256 } } } })
      return Response.json([{ 'index': 'streets', 'docs.count': '9' }, { 'index': '.kibana', 'docs.count': '1' }])
    })

    expect(await opensearch.health()).toEqual({ ok: false, detail: 'cluster red' })
    expect(await opensearch.metrics()).toMatchObject({ memoryBytes: 256, diskBytes: 512, documents: 9, indexes: [{ name: 'streets', documents: 9 }] })
  })

  test('Algolia: ok from an authenticated call, documents but no memory', async () => {
    fetchStub = stubFetch(() => Response.json({ items: [{ name: 'streets', entries: 5 }] }))

    expect(await algolia.health()).toEqual({ ok: true })
    const metrics = await algolia.metrics()
    expect(metrics).toMatchObject({ documents: 5, indexes: [{ name: 'streets', documents: 5 }] })
    expect(metrics.memoryBytes).toBeUndefined()
  })

  test('Algolia: a rejected key is not ok', async () => {
    fetchStub = stubFetch(() => Response.json({ message: 'Invalid Application-ID or API key' }, { status: 403 }))
    expect(await algolia.health()).toEqual({ ok: false, detail: 'Algolia API error: Invalid Application-ID or API key' })
  })
})

describe('status and probe', () => {
  test('readSearchEngineStatus skips metrics when unhealthy, and the table says so', async () => {
    fetchStub = stubFetch(() => Response.json({ ok: false }, { status: 503 }))

    const status = await readSearchEngineStatus('typesense', typesense)

    expect(status.metrics).toBeUndefined()
    expect(formatSearchEngineStatus(status)).toBe('Driver   typesense\nHealth   UNHEALTHY (HTTP 503 (still loading or not ready))')
  })

  test('the probe resolves when ready and rejects with the reason when not', async () => {
    fetchStub = stubFetch(() => Response.json({ ok: true }))
    const probe = searchEngineHealthProbe(() => typesense)
    expect(probe.name).toBe('search')
    await probe.run()

    fetchStub.restore()
    fetchStub = stubFetch(() => Response.json({ ok: false, resource_error: 'OUT_OF_DISK' }))
    await expect(probe.run()).rejects.toThrow('OUT_OF_DISK')
  })
})
