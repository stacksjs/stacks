import type { FetchStub } from './fixtures/fetch-stub'
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { searchEngine } from '@stacksjs/config'
import { defaults } from '../../config/src/defaults'
import { envEnum, validateEnv } from '../../env/src'
import typesense from '../src/drivers/typesense'
import { stubFetch } from './fixtures/fetch-stub'

/**
 * The default driver is named in four places - the framework defaults, the
 * app's config/search-engine.ts, the env schema and the type's doc comment -
 * and they used to name three different engines. They agree now; this keeps
 * them agreeing.
 */

const ROOT = join(import.meta.dir, '..', '..', '..', '..', '..')
const DRIVERS = ['meilisearch', 'algolia', 'typesense', 'opensearch', 'zig-search', 'database', 'collection', 'null']

function read(path: string): string {
  return readFileSync(join(ROOT, path), 'utf8')
}

describe('the default search driver', () => {
  test('is the same in config, types and env validation', () => {
    const typeSource = read('storage/framework/core/types/src/search-engine.ts')
    const typeDefault = typeSource.match(/The search engine to utilize[\s\S]*?@default '(\w+)'/)?.[1]

    const envSource = read('config/env.ts')
    const envBlock = envSource.slice(envSource.indexOf('SEARCH_ENGINE_DRIVER: {'))
    const envDefault = envBlock.match(/default: '(\w+)'/)?.[1]
    const envValues = [...(envBlock.match(/schema\.enum\(\[([^\]]*)\]\)/)?.[1] ?? '').matchAll(/'([\w-]+)'/g)].map(m => m[1])

    const appConfigDefault = read('config/search-engine.ts').match(/driver: env\.SEARCH_ENGINE_DRIVER \|\| '(\w+)'/)?.[1]

    const frameworkDefault = process.env.SEARCH_ENGINE_DRIVER ? 'meilisearch' : defaults.searchEngine.driver

    expect(typeDefault).toBe('meilisearch')
    expect(envDefault).toBe(typeDefault)
    expect(appConfigDefault).toBe(typeDefault)
    expect(frameworkDefault).toBe(typeDefault)

    expect([...envValues].sort()).toEqual([...DRIVERS].sort())
    expect([...envEnum.SEARCH_ENGINE_DRIVER!].sort()).toEqual([...DRIVERS].sort())
  })

  test('every driver passes env validation, opensearch included', () => {
    for (const driver of DRIVERS) {
      const errors = validateEnv({ SEARCH_ENGINE_DRIVER: driver } as never)
      expect(errors).toEqual([])
    }
    expect(validateEnv({ SEARCH_ENGINE_DRIVER: 'elastic' } as never)).toHaveLength(1)
  })

  test('the env schema declares every driver\'s connection keys', () => {
    const envSource = read('config/env.ts')
    const typesSource = read('storage/framework/core/env/src/types.ts')
    const example = read('.env.example')
    for (const key of [
      'TYPESENSE_HOST',
      'TYPESENSE_PORT',
      'TYPESENSE_PROTOCOL',
      'TYPESENSE_API_KEY',
      'ZIG_SEARCH_MODE',
      'ZIG_SEARCH_URL',
      'ZIG_SEARCH_HOST',
      'ZIG_SEARCH_PORT',
      'ZIG_SEARCH_PROTOCOL',
      'ZIG_SEARCH_API_KEY',
      'ZIG_SEARCH_NAMESPACE',
      'ZIG_SEARCH_DATA_DIR',
      'SEARCHHQ_POOL_URL',
      'OPENSEARCH_HOST',
      'OPENSEARCH_PORT',
      'OPENSEARCH_PROTOCOL',
      'OPENSEARCH_AUTH',
      'ALGOLIA_APP_ID',
      'ALGOLIA_API_KEY',
      'ALGOLIA_SEARCH_KEY',
    ]) {
      expect(envSource).toContain(`${key}: {`)
      expect(typesSource).toContain(`${key}:`)
      expect(example).toContain(`${key}=`)
    }
  })
})

describe('the Typesense connection', () => {
  const original = searchEngine.typesense
  let fetchStub: FetchStub | undefined

  afterEach(() => {
    fetchStub?.restore()
    searchEngine.typesense = original
    typesense.resetClient?.()
  })

  test('comes from config.searchEngine.typesense, not process.env', async () => {
    const saved = process.env.TYPESENSE_HOST
    process.env.TYPESENSE_HOST = 'wrong.example.test'
    try {
      searchEngine.typesense = { host: 'typed.example.test', port: 9108, protocol: 'https', apiKey: 'typed-key' }
      typesense.resetClient?.()
      fetchStub = stubFetch(() => Response.json({ found: 0, hits: [] }))

      await typesense.search('streets', { q: 'main', query_by: 'name' })

      const request = fetchStub.requests[0]!
      expect(new URL(request.url).origin).toBe('https://typed.example.test:9108')
      expect(request.headers['x-typesense-api-key']).toBe('typed-key')
    }
    finally {
      if (saved === undefined) delete process.env.TYPESENSE_HOST
      else process.env.TYPESENSE_HOST = saved
    }
  })
})
