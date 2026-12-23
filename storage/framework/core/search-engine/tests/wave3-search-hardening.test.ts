import { afterEach, describe, expect, it } from 'bun:test'
import algolia, { configure as configureAlgolia } from '../src/drivers/algolia'
import collectionDriver, { clearCollectionStore } from '../src/drivers/collection'
import databaseDriver, { clearDatabaseSearchColumnCache } from '../src/drivers/database'
import opensearch from '../src/drivers/opensearch'
import typesense from '../src/drivers/typesense'
import { jsonlFileStream } from '../src/import-file'
import { MAX_SEARCH_LIMIT, resolveSearchParams } from '../src/params'

describe('Wave 3 search-engine hardening', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    clearCollectionStore()
    clearDatabaseSearchColumnCache()
  })

  it('#125: Typesense combines raw filter_by with structured filter and blocks params.collection override', async () => {
    const captured: Array<{ url: string, body?: any }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      captured.push({ url, body })
      if (url.includes('/multi_search')) {
        return Response.json({
          results: [{ hits: [], found: 0, search_time_ms: 1 }],
        })
      }
      return Response.json({ hits: [], found: 0, search_time_ms: 1 })
    }) as typeof fetch

    await typesense.search('tenant_a_docs', {
      q: 'hello',
      query_by: 'title',
      filter: { tenant_id: 'acme' },
      filter_by: 'status:=published',
      collection: 'tenant_b_secrets',
    } as any)

    const url = new URL(captured[0]!.url)
    expect(url.pathname).toContain('/collections/tenant_a_docs/')
    expect(url.searchParams.get('collection')).toBeNull()
    const filterBy = url.searchParams.get('filter_by') ?? ''
    expect(filterBy).toContain('status:=published')
    expect(filterBy).toContain('tenant_id:=`acme`')

    await typesense.multiSearch([
      {
        index: 'tenant_a_docs',
        q: 'hello',
        query_by: 'title',
        collection: 'tenant_b_secrets',
      } as any,
    ])
    expect(captured[1]!.body.searches[0].collection).toBe('tenant_a_docs')
  })

  it('#125: Algolia AND-combines raw filters with structured tenant filter', async () => {
    const captured: Array<{ body?: any }> = []
    configureAlgolia({ appId: 'testapp', apiKey: 'testkey' })
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({ body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
      return Response.json({ hits: [], nbHits: 0, processingTimeMS: 1, query: 'x' })
    }) as typeof fetch

    await algolia.search('products', {
      q: 'desk',
      filter: { tenant_id: 'acme' },
      filters: 'status:published',
    } as any)

    expect(captured[0]!.body.filters).toBe('(status:published) AND (tenant_id:"acme")')
  })

  it('#128: Typesense createScopedSearchKey rejects options.indexes instead of silently dropping it', async () => {
    await expect(
      typesense.createScopedSearchKey('parent-key-1234', {
        filter: { tenant_id: 1 },
        indexes: ['tenant_a'],
      }),
    ).rejects.toThrow(/indexes/i)
  })

  it('#138: Typesense convertToFilterBy rejects backticks and newlines to prevent filter breakout', async () => {
    await expect(
      typesense.createScopedSearchKey('parent-key-1234', {
        filter: { tenant_id: 'acme` || tenant_id:=`victim' },
      }),
    ).rejects.toThrow(/backtick|control/i)
  })

  it('#137: OpenSearch rejects _script Painless sort injection objects', async () => {
    await expect(
      opensearch.search('products', {
        q: 'desk',
        sort: [{ _script: { type: 'number', script: { source: '1' } } }] as any,
      }),
    ).rejects.toThrow(/Disallowed sort field|Unsupported sort entry/i)
  })

  it('#133: resolveSearchParams caps excessive limit at MAX_SEARCH_LIMIT', () => {
    expect(resolveSearchParams({ q: 'a', limit: 999_999 }).limit).toBe(MAX_SEARCH_LIMIT)
  })

  it('#132: database driver blocks filtering/sorting on sensitive columns by default', async () => {
    // A table no model owns. `users` answers "hidden column" instead once any
    // earlier test in the process has loaded the User model, which hides it too.
    await expect(
      databaseDriver.search('unmodelled_people', { q: '', filter: { password: 'secret' } }),
    ).rejects.toThrow(/sensitive column/i)

    await expect(
      databaseDriver.search('unmodelled_people', { q: '', sort: 'password:asc' }),
    ).rejects.toThrow(/sensitive column/i)
  })

  it('#150: collectionDriver streams NDJSON lines and captures malformed lines without aborting', async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"id":1,"title":"Alpha"}\n'))
        controller.enqueue(encoder.encode('not-json\n{"id":2,'))
        controller.enqueue(encoder.encode('"title":"Beta"}\n'))
        controller.close()
      },
    })

    const res = await collectionDriver.importDocuments('articles', stream)
    expect(res.imported).toBe(2)
    expect(res.failed).toBe(1)
    expect(res.failureSample[0]!.error).toContain('Invalid JSON')
  })

  it('#151: jsonlFileStream forwards source stream errors on compressed missing files cleanly', async () => {
    const stream = jsonlFileStream('/nonexistent/path/missing-wave3-test.jsonl.gz')
    const reader = stream.getReader()
    await expect(reader.read()).rejects.toThrow()
  })

  it('#152: Typesense, Algolia, and OpenSearch attach default AbortSignal timeouts to fetch requests', async () => {
    const signals: Array<AbortSignal | null | undefined> = []
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      signals.push(init?.signal)
      return Response.json({ hits: [], found: 0, nbHits: 0, hits_total: 0 })
    }) as typeof fetch

    await typesense.search('docs', { q: 'x', query_by: 'title' })
    configureAlgolia({ appId: 'app', apiKey: 'key' })
    await algolia.search('docs', { q: 'x' })
    await opensearch.search('docs', { q: 'x' })

    expect(signals.length).toBe(3)
    for (const sig of signals)
      expect(sig).toBeInstanceOf(AbortSignal)
  })
})
