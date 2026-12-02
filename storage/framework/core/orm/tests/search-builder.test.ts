import type { SearchEngineDriver } from '@stacksjs/types'
import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { searchEngine } from '@stacksjs/config'
import { searchEngineReady } from '@stacksjs/search-engine'
import meilisearch from '../../search-engine/src/drivers/meilisearch'
import opensearch from '../../search-engine/src/drivers/opensearch'
import typesense from '../../search-engine/src/drivers/typesense'
import { defineModel } from '../src/define-model'

/**
 * `Model.search()` through to the request a driver sends.
 *
 * The builder sends `{ q, limit, offset, filter }`. The Meilisearch driver read
 * `query`, `page` and `perPage` instead, so `Product.search('widget').get()`
 * returned the first twenty documents of the index and `.paginate(10, 3)`
 * returned page one every time; Typesense read `q` but not `limit` / `offset`.
 * And `removeAllFromSearch()` looked for a `deleteAllDocuments` no driver had,
 * then deleted only the ids still in the database, leaving every orphan.
 *
 * The configured driver's members are pointed at the driver under test, and
 * `fetch` is recorded; both are put back after each test.
 */

interface Recorded { method: string, url: string, body: any }

let driver: SearchEngineDriver
let restore: Array<() => void> = []

function recordFetch(respond: (r: Recorded) => Response): Recorded[] {
  const original = globalThis.fetch
  const requests: Recorded[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? init.body : undefined
    let json: any
    try { json = body === undefined ? undefined : JSON.parse(body) }
    catch { json = body }
    const recorded = { method: init?.method ?? 'GET', url: String(input), body: json }
    requests.push(recorded)
    return respond(recorded)
  }) as typeof fetch
  restore.push(() => { globalThis.fetch = original })
  return requests
}

function routeSearchTo(target: SearchEngineDriver): void {
  // Taken before reassigning, in case the configured driver is the target.
  const original = driver.search
  const search = target.search
  driver.search = (index, params) => search(index, params)
  restore.push(() => { driver.search = original })
}

function setOption<K extends 'meilisearch' | 'typesense' | 'opensearch'>(key: K, value: (typeof searchEngine)[K]): void {
  const original = searchEngine[key]
  searchEngine[key] = value
  restore.push(() => { searchEngine[key] = original })
}

beforeAll(async () => {
  driver = await searchEngineReady()
})

afterEach(() => {
  for (const undo of restore.reverse()) undo()
  restore = []
  meilisearch.resetClient?.()
  typesense.resetClient?.()
})

const Gadget = defineModel({
  name: 'Gadget',
  table: 'gadgets',
  traits: {
    useSearch: { searchable: ['name'], filterable: ['status'], sortable: [], displayable: [] },
  },
  attributes: {
    name: { fillable: true },
    status: { fillable: true },
  },
} as const) as any

describe('Model.search() through the Meilisearch driver', () => {
  const meiliResponse = { hits: [{ id: 21 }], query: 'widget', processingTimeMs: 1, limit: 10, offset: 20, estimatedTotalHits: 31 }

  test('.get() searches for the query', async () => {
    setOption('meilisearch', { host: 'http://meili.example.test:7700', apiKey: 'k' })
    meilisearch.resetClient?.()
    routeSearchTo(meilisearch)
    const requests = recordFetch(() => Response.json(meiliResponse))

    await Gadget.search('widget').get()

    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe('http://meili.example.test:7700/indexes/gadgets/search')
    expect(requests[0]!.body).toEqual({ q: 'widget', limit: 20, offset: 0 })
  })

  test('.paginate(10, 3) asks for page 3', async () => {
    setOption('meilisearch', { host: 'http://meili.example.test:7700', apiKey: 'k' })
    meilisearch.resetClient?.()
    routeSearchTo(meilisearch)
    const requests = recordFetch(() => Response.json(meiliResponse))

    const page = await Gadget.search('widget').paginate(10, 3)

    expect(requests[0]!.body).toEqual({ q: 'widget', limit: 10, offset: 20 })
    expect(page).toEqual({ hits: [{ id: 21 }], total: 31, page: 3, perPage: 10 })
  })

  test('.where() with Meilisearch syntax passes through, and an object is escaped', async () => {
    setOption('meilisearch', { host: 'http://meili.example.test:7700', apiKey: 'k' })
    meilisearch.resetClient?.()
    routeSearchTo(meilisearch)
    const requests = recordFetch(() => Response.json(meiliResponse))

    await Gadget.search('widget').where('status = \'published\'').get()
    await Gadget.search('widget').where(['status = \'published\'', 'price > 10']).get()
    await Gadget.search('widget').where({ status: 'it\'s' }).get()

    expect(requests.map(r => r.body.filter)).toEqual([
      'status = \'published\'',
      ['status = \'published\'', 'price > 10'],
      ['status = \'it\\\'s\''],
    ])
  })
})

describe('Model.search() through the Typesense driver', () => {
  test('.paginate(10, 3) with a filter sends page 3, query_by and filter_by', async () => {
    setOption('typesense', { host: 'ts.example.test', port: 8108, protocol: 'http', apiKey: 'k' })
    typesense.resetClient?.()
    routeSearchTo(typesense)
    const requests = recordFetch(() => Response.json({ found: 31, hits: [{ document: { id: '21' } }], search_time_ms: 1 }))

    const page = await Gadget.search('widget').where('status:=published').paginate(10, 3)

    const url = new URL(requests[0]!.url)
    expect(`${url.origin}${url.pathname}`).toBe('http://ts.example.test:8108/collections/gadgets/documents/search')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      q: 'widget',
      query_by: 'name',
      per_page: '10',
      page: '3',
      filter_by: 'status:=published',
    })
    expect(page).toEqual({ hits: [{ id: '21' }], total: 31, page: 3, perPage: 10 })
  })
})

/**
 * The model's real query builder, with `get()` answered from `pages` and the
 * SQL of every page recorded, so the paging is checked against the queries
 * the builder actually renders.
 */
function pagedQuery(model: any, pages: any[][]): { sql: string[], bindings: unknown[][], restore: () => void } {
  const original = model.query
  const sql: string[] = []
  const bindings: unknown[][] = []
  let page = 0
  model.query = function () {
    const builder = original.call(model)
    const wrap = (b: any): any => new Proxy(b, {
      get(target, prop) {
        if (prop === 'get') {
          return async () => {
            const rendered = target.toSql()
            sql.push(rendered.sql)
            bindings.push(rendered.params ?? rendered.bindings ?? [])
            return pages[page++] ?? []
          }
        }
        const value = Reflect.get(target, prop)
        return typeof value === 'function' ? (...args: unknown[]) => wrap(value.apply(target, args)) : value
      },
    })
    return wrap(builder)
  }
  return { sql, bindings, restore: () => { model.query = original } }
}

describe('Model.makeAllSearchable()', () => {
  test('pages by primary key (keyset), with no OFFSET and no count per page', async () => {
    const paged = pagedQuery(Gadget, [
      [{ id: 1, name: 'A', status: 'open' }, { id: 2, name: 'B', status: 'open' }],
      [{ id: 5, name: 'C', status: 'open' }, { id: 9, name: 'D', status: 'open' }],
      [{ id: 12, name: 'E', status: 'open' }],
    ])
    const originalAdd = driver.addDocuments
    const batches: string[][] = []
    driver.addDocuments = async (index, documents) => {
      expect(index).toBe('gadgets')
      batches.push(documents.map(row => row.id))
      return {} as any
    }
    try {
      expect(await Gadget.makeAllSearchable(2)).toBe(5)
      expect(batches).toEqual([['1', '2'], ['5', '9'], ['12']])
      expect(paged.sql).toEqual([
        'SELECT * FROM gadgets ORDER BY id ASC LIMIT 2',
        'SELECT * FROM gadgets WHERE id > ? ORDER BY id ASC LIMIT 2',
        'SELECT * FROM gadgets WHERE id > ? ORDER BY id ASC LIMIT 2',
      ])
      expect(paged.bindings.slice(1)).toEqual([[2], [9]])
      expect(paged.sql.join(' ')).not.toMatch(/OFFSET|COUNT/i)
    }
    finally {
      paged.restore()
      driver.addDocuments = originalAdd
    }
  })

  test('pages a UUID primary key the same way', async () => {
    const paged = pagedQuery(Gadget, [
      [{ id: '0b9c-a', name: 'A' }, { id: '7f2e-b', name: 'B' }],
      [],
    ])
    const originalAdd = driver.addDocuments
    driver.addDocuments = async () => ({}) as any
    try {
      expect(await Gadget.makeAllSearchable(2)).toBe(2)
      expect(paged.bindings[1]).toEqual(['7f2e-b'])
    }
    finally {
      paged.restore()
      driver.addDocuments = originalAdd
    }
  })

  test('propagates a rejected batch without retrying the whole table', async () => {
    const paged = pagedQuery(Gadget, [[{ id: 1, name: 'A', status: 'open' }]])
    const originalAll = Gadget.all
    const originalAdd = driver.addDocuments
    let allCalls = 0
    let batchCalls = 0
    Gadget.all = async () => { allCalls++; return [] }
    driver.addDocuments = async () => { batchCalls++; throw new Error('rejected document') }
    try {
      await expect(Gadget.makeAllSearchable(2)).rejects.toThrow('rejected document')
      expect(batchCalls).toBe(1)
      expect(allCalls).toBe(0)
    }
    finally {
      paged.restore()
      Gadget.all = originalAll
      driver.addDocuments = originalAdd
    }
  })

  test('without a query builder, loads only a table known to be small, in bounded batches', async () => {
    const originalQuery = Gadget.query
    const originalAll = Gadget.all
    const originalCount = Gadget.count
    const originalAdd = driver.addDocuments
    const batches: number[] = []
    let rows = 5
    Gadget.query = undefined
    Gadget.count = async () => rows
    Gadget.all = async () => Array.from({ length: rows }, (_, id) => ({ id: id + 1, name: `Item ${id}`, status: 'open' }))
    driver.addDocuments = async (index, documents) => { expect(index).toBe('gadgets'); batches.push(documents.length); return {} as any }
    try {
      expect(await Gadget.makeAllSearchable(2)).toBe(5)
      expect(batches).toEqual([2, 2, 1])
      rows = 10_001
      await expect(Gadget.makeAllSearchable(2)).rejects.toThrow(/will not load 10001 rows at once/)
      await expect(Gadget.makeAllSearchable(0)).rejects.toThrow('positive integer')
      await expect(Gadget.makeAllSearchable(Number.NaN)).rejects.toThrow('positive integer')
    }
    finally {
      Gadget.query = originalQuery
      Gadget.all = originalAll
      Gadget.count = originalCount
      driver.addDocuments = originalAdd
    }
  })
})

describe('Model.removeAllFromSearch()', () => {
  test('empties the index through the driver\'s deleteAllDocuments', async () => {
    setOption('opensearch', { host: 'os.example.test', protocol: 'https', port: 9443, auth: '' })
    const original = driver.deleteAllDocuments
    const deleteAll = opensearch.deleteAllDocuments
    const calls: string[] = []
    driver.deleteAllDocuments = async (index: string) => {
      calls.push(index)
      return await deleteAll(index)
    }
    restore.push(() => { driver.deleteAllDocuments = original })
    const requests = recordFetch(() => Response.json({ deleted: 4 }))

    // No database is configured for `gadgets`: the old row-by-row fallback
    // would have had to query it.
    await Gadget.removeAllFromSearch()

    expect(calls).toEqual(['gadgets'])
    expect(requests.map(r => [r.method, r.url, r.body])).toEqual([
      ['POST', 'https://os.example.test:9443/gadgets/_delete_by_query?refresh=true', { query: { match_all: {} } }],
    ])
  })

  test('paginate() refuses a page that is not 1-based', async () => {
    await expect(Gadget.search('widget').paginate(10, 0)).rejects.toThrow(/1-based/)
  })
})
