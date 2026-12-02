import type { SearchEngineDriver } from '@stacksjs/types'
import type { FetchStub } from './fixtures/fetch-stub'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { searchEngine } from '@stacksjs/config'
import { swapReindex, versionedIndexName } from '../src/documents/swap'
import algolia from '../src/drivers/algolia'
import meilisearch from '../src/drivers/meilisearch'
import opensearch from '../src/drivers/opensearch'
import typesense from '../src/drivers/typesense'
import { SearchFeatureUnsupportedError } from '../src/errors'
import { stubFetch } from './fixtures/fetch-stub'

/** Aliases, and a reindex that builds a new collection and switches to it atomically. */

const original = { typesense: searchEngine.typesense, opensearch: searchEngine.opensearch }
let fetchStub: FetchStub | undefined

beforeEach(() => {
  searchEngine.typesense = { host: 'ts.example.test', port: 8108, protocol: 'http', apiKey: 'key' }
  searchEngine.opensearch = { host: 'os.example.test', protocol: 'http', port: 9200, auth: '' }
  typesense.resetClient?.()
})

afterEach(() => {
  fetchStub?.restore()
  fetchStub = undefined
  Object.assign(searchEngine, original)
  typesense.resetClient?.()
})

describe('Typesense aliases', () => {
  test('upsert, get, list and delete through /aliases', async () => {
    fetchStub = stubFetch((request) => {
      const path = new URL(request.url).pathname
      if (request.method === 'PUT') return Response.json({ name: 'streets', collection_name: request.json.collection_name })
      if (path === '/aliases') return Response.json({ aliases: [{ name: 'streets', collection_name: 'streets_2' }] })
      if (path === '/aliases/missing') return new Response('{"message":"Not Found"}', { status: 404 })
      if (request.method === 'GET') return Response.json({ name: 'streets', collection_name: 'streets_2' })
      return Response.json({ name: 'streets' })
    })

    expect(await typesense.upsertAlias('streets', 'streets_2')).toEqual({ alias: 'streets', index: 'streets_2' })
    expect(await typesense.getAlias('streets')).toEqual({ alias: 'streets', index: 'streets_2' })
    expect(await typesense.getAlias('missing')).toBeNull()
    expect(await typesense.listAliases()).toEqual([{ alias: 'streets', index: 'streets_2' }])
    await typesense.deleteAlias('streets')

    expect(fetchStub.requests.map(r => [r.method, new URL(r.url).pathname, r.json])).toEqual([
      // Already pointing there, so there are no set links to carry over.
      ['GET', '/aliases/streets', undefined],
      ['PUT', '/aliases/streets', { collection_name: 'streets_2' }],
      ['GET', '/aliases/streets', undefined],
      ['GET', '/aliases/missing', undefined],
      ['GET', '/aliases', undefined],
      ['DELETE', '/aliases/streets', undefined],
    ])
  })

  test('an alias cannot shadow a collection of its own name', async () => {
    await expect(typesense.upsertAlias('streets', 'streets')).rejects.toThrow(/same name/)
  })
})

describe('OpenSearch aliases', () => {
  test('repointing removes and adds in one atomic _aliases request', async () => {
    fetchStub = stubFetch((request) => {
      if (request.method === 'GET') return Response.json({ streets_1: { aliases: { streets: {} } } })
      return Response.json({ acknowledged: true })
    })

    await opensearch.upsertAlias('streets', 'streets_2')

    expect(fetchStub.requests.at(-1)!.json).toEqual({
      actions: [{ remove: { index: 'streets_1', alias: 'streets' } }, { add: { index: 'streets_2', alias: 'streets' } }],
    })
  })
})

test('engines without aliases say so', async () => {
  expect(meilisearch.capabilities.aliases).toBe(false)
  expect(algolia.capabilities.aliases).toBe(false)
  await expect(meilisearch.upsertAlias('a', 'b')).rejects.toBeInstanceOf(SearchFeatureUnsupportedError)
  await expect(algolia.listAliases()).rejects.toThrow(/moveIndex/)
})

/**
 * An in-memory engine with aliases: enough to watch the order of operations
 * and to answer "what does a search through the alias see" at every step.
 */
function fakeEngine(initial: { collections: Record<string, number>, aliases: Record<string, string> }) {
  const collections = { ...initial.collections }
  const aliases = { ...initial.aliases }
  const log: string[] = []
  const driver = {
    capabilities: { aliases: true },
    createIndex: async (name: string) => { collections[name] = 0; log.push(`create ${name}`) },
    deleteIndex: async (name: string) => { delete collections[name]; log.push(`drop ${name}`) },
    getAlias: async (alias: string) => aliases[alias] ? { alias, index: aliases[alias]! } : null,
    upsertAlias: async (alias: string, index: string) => { aliases[alias] = index; log.push(`alias ${alias} -> ${index}`); return { alias, index } },
    metrics: async () => ({ indexes: Object.entries(collections).map(([name, documents]) => ({ name, documents })), raw: {} }),
  } as unknown as SearchEngineDriver
  /** What a search through the alias would find right now. */
  const searchable = (alias: string) => collections[aliases[alias] ?? alias] ?? 'missing'
  return { driver, collections, aliases, log, searchable }
}

const at = new Date('2026-12-01T10:15:00.123Z')

describe('swapReindex', () => {
  test('builds, fills and checks the new collection before the alias moves; searches see a full index throughout', async () => {
    const engine = fakeEngine({ collections: { streets_old: 100 }, aliases: { streets: 'streets_old' } })
    const seenDuringImport: unknown[] = []

    const result = await swapReindex(engine.driver, {
      alias: 'streets',
      schema: { fields: [{ name: 'name', type: 'string' }] },
      now: () => at,
      importInto: async (index) => {
        for (let batch = 1; batch <= 3; batch++) {
          engine.collections[index] = batch * 40
          seenDuringImport.push(engine.searchable('streets'))
        }
        return 120
      },
    })

    expect(seenDuringImport).toEqual([100, 100, 100])
    expect(engine.searchable('streets')).toBe(120)
    expect(result).toEqual({ alias: 'streets', index: 'streets_20261201T101500123Z', previous: 'streets_old', documents: 120, previousKept: false })
    expect(engine.log).toEqual(['create streets_20261201T101500123Z', 'alias streets -> streets_20261201T101500123Z', 'drop streets_old'])
  })

  test('a failed import leaves the alias alone and drops the new collection', async () => {
    const engine = fakeEngine({ collections: { streets_old: 100 }, aliases: { streets: 'streets_old' } })

    await expect(swapReindex(engine.driver, { alias: 'streets', now: () => at, importInto: async () => { throw new Error('rejected document') } }))
      .rejects.toThrow('rejected document')

    expect(engine.aliases.streets).toBe('streets_old')
    expect(engine.collections).toEqual({ streets_old: 100 })
    expect(engine.searchable('streets')).toBe(100)
  })

  test('a count that does not match what was imported leaves the alias alone', async () => {
    const engine = fakeEngine({ collections: { streets_old: 100 }, aliases: { streets: 'streets_old' } })

    await expect(swapReindex(engine.driver, {
      alias: 'streets',
      now: () => at,
      importInto: async (index) => { engine.collections[index] = 90; return 120 },
    })).rejects.toThrow(/holds 90 document\(s\) after importing 120; the alias was not moved/)

    expect(engine.aliases.streets).toBe('streets_old')
    expect(Object.keys(engine.collections)).toEqual(['streets_old'])
  })

  test('--keep-previous keeps the old collection, and pointing the alias back rolls back', async () => {
    const engine = fakeEngine({ collections: { streets_old: 100 }, aliases: { streets: 'streets_old' } })

    const result = await swapReindex(engine.driver, {
      alias: 'streets',
      keepPrevious: true,
      now: () => at,
      importInto: async (index) => { engine.collections[index] = 5; return 5 },
    })

    expect(result.previousKept).toBe(true)
    expect(engine.collections.streets_old).toBe(100)

    await engine.driver.upsertAlias('streets', result.previous!)
    expect(engine.searchable('streets')).toBe(100)
  })

  test('refuses to swap over a real collection unless told to replace it', async () => {
    const engine = fakeEngine({ collections: { streets: 100 }, aliases: {} })
    const importInto = async (index: string) => { engine.collections[index] = 3; return 3 }

    await expect(swapReindex(engine.driver, { alias: 'streets', now: () => at, importInto })).rejects.toThrow(/is a collection, not an alias/)
    expect(engine.log).toEqual([])

    await swapReindex(engine.driver, { alias: 'streets', now: () => at, importInto, replaceCollection: true })
    expect(engine.log).toEqual(['create streets_20261201T101500123Z', 'drop streets', 'alias streets -> streets_20261201T101500123Z'])
    expect(engine.searchable('streets')).toBe(3)
  })

  test('the first swap of a new index needs no previous collection', async () => {
    const engine = fakeEngine({ collections: {}, aliases: {} })
    const result = await swapReindex(engine.driver, { alias: 'streets', now: () => at, importInto: async (index) => { engine.collections[index] = 1; return 1 } })
    expect(result.previous).toBeUndefined()
    expect(engine.aliases.streets).toBe(versionedIndexName('streets', at))
  })

  test('an engine without aliases cannot --swap', async () => {
    await expect(swapReindex(meilisearch, { alias: 'streets', importInto: async () => 0 })).rejects.toBeInstanceOf(SearchFeatureUnsupportedError)
  })
})
