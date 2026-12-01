import type { FetchStub } from './fixtures/fetch-stub'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { searchEngine } from '@stacksjs/config'
import algolia, { configure as configureAlgolia, deriveSecuredApiKey } from '../src/drivers/algolia'
import meilisearch from '../src/drivers/meilisearch'
import opensearch from '../src/drivers/opensearch'
import typesense, { deriveScopedKey } from '../src/drivers/typesense'
import { SearchFeatureUnsupportedError } from '../src/errors'
import { stubFetch } from './fixtures/fetch-stub'

/** Search-only keys, and scoped keys derived from them. */

const original = { typesense: searchEngine.typesense, meilisearch: searchEngine.meilisearch }
let fetchStub: FetchStub | undefined

beforeEach(() => {
  searchEngine.typesense = { host: 'ts.example.test', port: 8108, protocol: 'http', apiKey: 'admin' }
  searchEngine.meilisearch = { host: 'http://meili.example.test:7700', apiKey: 'master' }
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

function decodeTypesenseScopedKey(key: string, parentKey: string): { digest: string, embedded: Record<string, unknown> } {
  const raw = Buffer.from(key, 'base64').toString('utf8')
  const prefixAt = raw.indexOf(parentKey.slice(0, 4), 44)
  return { digest: raw.slice(0, prefixAt), embedded: JSON.parse(raw.slice(prefixAt + 4)) }
}

describe('Typesense scoped keys', () => {
  /*
   * Produced independently with the shell recipe in Typesense's API key docs:
   *   D=$(printf '%s' "$P" | openssl dgst -sha256 -hmac "$KEY" -binary | base64)
   *   printf '%s%s%s' "$D" "${KEY:0:4}" "$P" | base64
   */
  test('derivation matches the documented HMAC recipe (known vector)', () => {
    const key = deriveScopedKey('RN23GFr1s6jQ9kgSNg2O7fYcAUXU7127', { filter_by: 'company_id:124', expires_at: 1906054106 })
    expect(key).toBe('OW9DYWZGS1Q1RGdSbmo0S1QrOWxhbk9PL2kxbTU1eXA3bCthdmE5eXJKRT1STjIzeyJmaWx0ZXJfYnkiOiJjb21wYW55X2lkOjEyNCIsImV4cGlyZXNfYXQiOjE5MDYwNTQxMDZ9')
  })

  test('embeds the tenant filter, the expiry and the multi-search limit, signed under the parent', async () => {
    const parent = 'searchOnlyParentKey'
    const expiresAt = new Date('2030-01-01T00:00:00Z')

    const key = await typesense.createScopedSearchKey(parent, { filter: { tenant_id: 42 }, expiresAt, limitMultiSearches: 3 })

    const { digest, embedded } = decodeTypesenseScopedKey(key, parent)
    expect(embedded).toEqual({ filter_by: 'tenant_id:=`42`', expires_at: 1893456000, limit_multi_searches: 3 })
    expect(digest).toBe(createHmac('sha256', parent).update(JSON.stringify(embedded)).digest('base64'))
  })

  test('a key signed under another parent does not verify', async () => {
    const key = await typesense.createScopedSearchKey('parentA-key', { filter: 'tenant_id:=1' })
    const { digest, embedded } = decodeTypesenseScopedKey(key, 'parentA-key')
    expect(digest).not.toBe(createHmac('sha256', 'parentB-key').update(JSON.stringify(embedded)).digest('base64'))
  })

  test('refuses a missing parent, a bad expiry and a bad limit', async () => {
    await expect(typesense.createScopedSearchKey('', {})).rejects.toThrow(/parent key/)
    await expect(typesense.createScopedSearchKey('parent', { expiresAt: new Date('nope') })).rejects.toThrow(/valid Date/)
    await expect(typesense.createScopedSearchKey('parent', { limitMultiSearches: 0 })).rejects.toThrow(/positive integer/)
  })
})

describe('Typesense parent keys', () => {
  test('createSearchKey asks for a search-only key on the named collections and returns the secret once', async () => {
    fetchStub = stubFetch(() => Response.json({ id: 7, value: 'secret-value', description: 'tenant API', actions: ['documents:search'], collections: ['streets'], expires_at: 1893456000 }, { status: 201 }))

    const key = await typesense.createSearchKey({ indexes: ['streets'], description: 'tenant API', expiresAt: new Date('2030-01-01T00:00:00Z') })

    const request = fetchStub.requests[0]!
    expect([request.method, request.url]).toEqual(['POST', 'http://ts.example.test:8108/keys'])
    expect(request.json).toEqual({ description: 'tenant API', actions: ['documents:search'], collections: ['streets'], expires_at: 1893456000 })
    expect(key).toEqual({ id: '7', value: 'secret-value', description: 'tenant API', actions: ['documents:search'], indexes: ['streets'], expiresAt: new Date('2030-01-01T00:00:00Z') })
  })

  test('listSearchKeys never carries a secret, and revokeSearchKey deletes by id', async () => {
    fetchStub = stubFetch(request => request.method === 'GET'
      ? Response.json({ keys: [{ id: 7, value_prefix: 'secr', description: 'tenant API', actions: ['documents:search'], collections: ['streets'], expires_at: 64723363199 }] })
      : Response.json({ id: 7 }))

    const keys = await typesense.listSearchKeys()
    await typesense.revokeSearchKey('7')

    expect(keys).toEqual([{ id: '7', prefix: 'secr', description: 'tenant API', actions: ['documents:search'], indexes: ['streets'] }])
    expect(fetchStub.requests.map(r => [r.method, r.url])).toEqual([
      ['GET', 'http://ts.example.test:8108/keys'],
      ['DELETE', 'http://ts.example.test:8108/keys/7'],
    ])
  })
})

describe('Meilisearch tenant tokens', () => {
  test('a JWT signed with the parent, naming its uid, with the filter as a search rule', async () => {
    const token = await meilisearch.createScopedSearchKey('parent-search-key-0123456789', {
      parentKeyId: '6062abda-a5aa-4414-ac91-ecd7944c0f8d',
      indexes: ['streets'],
      filter: 'tenant_id = 42',
      expiresAt: new Date('2030-01-01T00:00:00Z'),
    })

    const [header, payload, signature] = token.split('.')
    const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8'))
    expect(claims).toEqual({ searchRules: { streets: { filter: 'tenant_id = 42' } }, apiKeyUid: '6062abda-a5aa-4414-ac91-ecd7944c0f8d', exp: 1893456000 })
    expect(signature).toBe(createHmac('sha256', 'parent-search-key-0123456789').update(`${header}.${payload}`).digest('base64url'))
  })

  test('needs the parent key\'s uid', async () => {
    await expect(meilisearch.createScopedSearchKey('parent', { filter: 'x = 1' })).rejects.toThrow(/parentKeyId/)
  })
})

describe('Algolia secured keys', () => {
  /*
   * Produced independently with openssl:
   *   S=$(printf '%s' "$P" | openssl dgst -sha256 -hmac parentkey123 | sed 's/^.*= //')
   *   printf '%s%s' "$S" "$P" | base64
   */
  test('derivation matches HMAC-SHA256 hex plus the query, base64 (known vector)', () => {
    expect(deriveSecuredApiKey('parentkey123', { filters: 'tenant_id:42', validUntil: '1906054106' }))
      .toBe('MTkwZjRjZjUyMWEzMGU0YTQ3Zjc1YWJmMTRmMmNiMmQ1MTFjM2E4NzA2OTVmMTljNTJkM2IzNzcxMzcwZTg5Y2ZpbHRlcnM9dGVuYW50X2lkJTNBNDImdmFsaWRVbnRpbD0xOTA2MDU0MTA2')
  })

  test('the driver embeds the portable filter and the expiry', async () => {
    const key = await algolia.createScopedSearchKey('parentkey123', { filter: { tenant_id: 42 }, expiresAt: new Date(1906054106 * 1000) })
    const decoded = Buffer.from(key, 'base64').toString('utf8')
    expect(Object.fromEntries(new URLSearchParams(decoded.slice(64)))).toEqual({ filters: 'tenant_id = 42', validUntil: '1906054106' })
  })
})

describe('drivers without keys', () => {
  test('OpenSearch throws a typed unsupported error for every key operation', async () => {
    expect(opensearch.capabilities.keys).toEqual({ manage: false, scoped: false })
    for (const attempt of [
      () => opensearch.createSearchKey({ indexes: ['x'] }),
      () => opensearch.createScopedSearchKey('parent', {}),
      () => opensearch.listSearchKeys(),
      () => opensearch.revokeSearchKey('x'),
    ])
      await expect(attempt()).rejects.toBeInstanceOf(SearchFeatureUnsupportedError)
  })
})
