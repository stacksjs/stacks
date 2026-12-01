import type { SearchCollectionSchema, SearchEngineDriver } from '@stacksjs/types'
import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { searchEngineReady } from '@stacksjs/search-engine'
import { defineModel, ensureSearchIndex, resetDeclaredSearchIndexes } from '../src/define-model'

/**
 * A model that declares its index schema has the index created from it before
 * anything is written, so the first write cannot infer the types instead.
 */

const schema: SearchCollectionSchema = {
  fields: [
    { name: 'name', type: 'string' },
    { name: 'location', type: 'geopoint' },
    { name: 'display', type: 'string', index: false, optional: true },
  ],
  tokenSeparators: ['-'],
}

const Street = defineModel({
  name: 'Street',
  table: 'streets',
  traits: {
    useSearch: { searchable: ['name'], displayable: ['display'], filterable: [], sortable: [], schema },
  },
  attributes: {
    name: { fillable: true },
    display: { fillable: true },
  },
} as const) as any

let driver: SearchEngineDriver
const restore: Array<() => void> = []

beforeAll(async () => {
  driver = await searchEngineReady()
})

afterEach(() => {
  for (const undo of restore.splice(0).reverse()) undo()
  resetDeclaredSearchIndexes()
})

function record(): string[] {
  const calls: string[] = []
  const { createIndex, addDocuments } = driver
  driver.createIndex = async (name, options) => {
    calls.push(`createIndex ${name} ${options?.schema === schema ? 'declared' : 'none'}`)
    return {} as any
  }
  driver.addDocuments = async (name, docs) => {
    calls.push(`addDocuments ${name} ${docs.length}`)
    return {} as any
  }
  restore.push(() => {
    driver.createIndex = createIndex
    driver.addDocuments = addDocuments
  })
  return calls
}

describe('a declared useSearch schema', () => {
  test('makeAllSearchable creates the index from the schema before the first batch', async () => {
    const calls = record()
    const originalQuery = Street.query
    Street.query = () => ({
      chunk: async () => { throw new Error('unordered pages') },
      orderBy: () => ({
        chunk: async (_size: number, callback: (rows: any[]) => Promise<void>) => {
          await callback([{ id: 1, name: 'Main St', display: 'Main St, Berlin' }])
          await callback([{ id: 2, name: 'High St', display: 'High St, Berlin' }])
        },
      }),
    })
    restore.push(() => { Street.query = originalQuery })

    expect(await Street.makeAllSearchable(1)).toBe(2)

    expect(calls).toEqual(['createIndex streets declared', 'addDocuments streets 1', 'addDocuments streets 1'])
  })

  test('the index is created once per process, and again after a failure', async () => {
    let attempts = 0
    const engine = {
      createIndex: async () => {
        attempts++
        if (attempts === 1) throw new Error('node down')
        return {} as any
      },
    }

    await expect(ensureSearchIndex(engine, 'streets', { schema })).rejects.toThrow('node down')
    await ensureSearchIndex(engine, 'streets', { schema })
    await ensureSearchIndex(engine, 'streets', { schema })

    expect(attempts).toBe(2)
  })

  test('a model without a schema creates nothing up front', async () => {
    let attempts = 0
    await ensureSearchIndex({ createIndex: async () => { attempts++; return {} as any } }, 'gadgets', {})
    expect(attempts).toBe(0)
  })
})

describe('Model.search().near()', () => {
  test('sends a geo search on the named field, combined with the filter and the model\'s query_by', async () => {
    const seen: unknown[] = []
    const original = driver.search
    driver.search = async (_index, params) => {
      seen.push(params)
      return { hits: [], query: '', processingTimeMs: 0, limit: 20, offset: 0, estimatedTotalHits: 0 }
    }
    restore.push(() => { driver.search = original })

    await Street.search('haupt')
      .where({ city: 'Berlin' })
      .near('location', { lat: 52.52, lng: 13.405 }, { radiusKm: 5, precisionKm: 1 })
      .get()

    expect(seen).toEqual([{
      q: 'haupt',
      query_by: 'name',
      filter: { city: 'Berlin' },
      geo: { field: 'location', near: { lat: 52.52, lng: 13.405 }, radiusKm: 5, precisionKm: 1 },
    }])
  })
})

describe('Model.scopedSearchKey()', () => {
  test('derives a key for the model\'s index with the scope as a snake_case filter', async () => {
    const calls: unknown[] = []
    const original = driver.createScopedSearchKey
    driver.createScopedSearchKey = async (parent, options) => {
      calls.push([parent, options])
      return 'scoped'
    }
    restore.push(() => { driver.createScopedSearchKey = original })
    const expiresAt = new Date('2030-01-01T00:00:00Z')

    expect(await Street.scopedSearchKey({ tenantId: 42 }, { parentKey: 'parent', expiresAt })).toBe('scoped')
    expect(calls).toEqual([['parent', { indexes: ['streets'], expiresAt, filter: { tenant_id: 42 } }]])
    await expect(Street.scopedSearchKey({}, { parentKey: 'parent' })).rejects.toThrow(/fields to scope by/)
  })
})

describe('makeAllSearchable({ index })', () => {
  test('writes into another index, created from the schema first (the --swap build)', async () => {
    const calls = record()
    const originalQuery = Street.query
    Street.query = () => ({
      chunk: async () => { throw new Error('unordered pages') },
      orderBy: () => ({ chunk: async (_size: number, callback: (rows: any[]) => Promise<void>) => callback([{ id: 1, name: 'Main St' }]) }),
    })
    restore.push(() => { Street.query = originalQuery })

    expect(await Street.makeAllSearchable(10, { index: 'streets_v2' })).toBe(1)
    expect(calls).toEqual(['createIndex streets_v2 declared', 'addDocuments streets_v2 1'])
  })
})
