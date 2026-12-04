/**
 * stacksjs/stacks#3555: first-party API keys and an `api` middleware that
 * enforces them. Against a real SQLite database with the auth tables migrated.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DB_PATH = join(tmpdir(), `stacks-api-keys-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'test'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig, migrateAuthTables } = await import('@stacksjs/database')
const { config } = await import('@stacksjs/config')
const keys = await import('../src/api-keys')
const { default: ApiMiddleware } = await import('../../../defaults/app/Middleware/Api')

const auth = config.auth as Record<string, any>
const apiKeysBefore = auth.apiKeys
const TEAM = { type: 'Team', id: 7 }

function request(headers: Record<string, string> = {}, params?: string): any {
  const req = new Request('http://localhost/v1/geocode', { headers }) as any
  req._middlewareParams = params ? { api: params } : undefined
  return req
}

beforeAll(async () => {
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${DB_PATH}${suffix}`))
      unlinkSync(`${DB_PATH}${suffix}`)
  }
  const release = await acquireDbConfigLock()
  try {
    await ensureDatabaseConfigLoaded()
    initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: DB_PATH, prefix: '' } } } })
  }
  finally {
    release()
  }
  auth.apiKeys = { cacheTtlSeconds: 30, negativeCacheTtlSeconds: 30, usageFlushSeconds: 3600 }
  expect(await migrateAuthTables()).toMatchObject({ success: true })
})

beforeEach(async () => {
  keys.clearApiKeyCache()
  await keys.flushApiKeyUsage()
  await db.unsafe('DELETE FROM api_keys').execute()
})

afterAll(() => {
  auth.apiKeys = apiKeysBefore
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      if (existsSync(`${DB_PATH}${suffix}`))
        unlinkSync(`${DB_PATH}${suffix}`)
    }
    catch {
      // best effort
    }
  }
})

describe('createApiKey()', () => {
  test('returns the plaintext once and stores only its digest', async () => {
    const { plaintext, key } = await keys.createApiKey({ owner: TEAM, name: 'Server', scopes: ['geocode.read'] })
    expect(plaintext.startsWith('sk_')).toBe(true)
    expect(key.hint.startsWith('sk_')).toBe(true)
    const [row] = await db.unsafe('SELECT * FROM api_keys').execute() as unknown as Array<Record<string, unknown>>
    expect(Object.values(row!)).not.toContain(plaintext)
    expect(row!.key_hash).toHaveLength(64)
  })

  test('refuses a publishable key without origins, and a malformed IP rule', async () => {
    await expect(keys.createApiKey({ owner: TEAM, name: 'Browser', kind: 'publishable' })).rejects.toThrow('origins')
    await expect(keys.createApiKey({ owner: TEAM, name: 'Bad', allowedIps: ['10.0.0.0/99'] })).rejects.toThrow('CIDR')
  })
})

describe('the api middleware', () => {
  test('accepts a valid key from the header or as a bearer, and attaches it', async () => {
    const { plaintext, key } = await keys.createApiKey({ owner: TEAM, name: 'Server', scopes: ['geocode.read'] })
    const viaHeader = request({ 'x-api-key': plaintext }, 'geocode.read')
    await ApiMiddleware.handle(viaHeader)
    expect(viaHeader._apiKey.id).toBe(key.id)
    expect(viaHeader._apiKeyOwner).toEqual({ type: 'Team', id: '7' })

    await expect(ApiMiddleware.handle(request({ authorization: `Bearer ${plaintext}` }))).resolves.toBeUndefined()
  })

  test('refuses a request without a key (401), and an unknown one (401)', async () => {
    await expect(ApiMiddleware.handle(request())).rejects.toMatchObject({ status: 401 })
    await expect(ApiMiddleware.handle(request({ 'x-api-key': 'sk_nope' }))).rejects.toMatchObject({ status: 401 })
    // A bearer that is not shaped like a key is left to other middleware.
    expect(keys.apiKeyFromRequest(request({ authorization: 'Bearer 12|personal-token' }))).toBeNull()
  })

  test('refuses a revoked key and an expired key (401)', async () => {
    const revoked = await keys.createApiKey({ owner: TEAM, name: 'Old' })
    await keys.revokeApiKey(revoked.key.id)
    await expect(ApiMiddleware.handle(request({ 'x-api-key': revoked.plaintext }))).rejects.toMatchObject({ status: 401 })

    const expired = await keys.createApiKey({ owner: TEAM, name: 'Expired', expiresAt: new Date(Date.now() - 1000) })
    await expect(ApiMiddleware.handle(request({ 'x-api-key': expired.plaintext }))).rejects.toMatchObject({ status: 401 })
  })

  test('refuses a suspended key (403, suspended) and accepts it again once unsuspended', async () => {
    const { plaintext, key } = await keys.createApiKey({ owner: TEAM, name: 'Held' })
    await keys.verifyApiKeyValue(plaintext) // cached as valid, so suspending must evict it
    expect(await keys.suspendApiKey(key.id)).toBe(true)
    expect(await keys.verifyApiKeyValue(plaintext)).toMatchObject({ ok: false, status: 403, reason: 'suspended' })
    await expect(ApiMiddleware.handle(request({ 'x-api-key': plaintext }))).rejects.toMatchObject({ status: 403 })
    expect((await keys.listApiKeys(TEAM))[0]!.suspendedAt).toBeInstanceOf(Date)

    expect(await keys.unsuspendApiKey(key.id)).toBe(true)
    expect(await keys.verifyApiKeyValue(plaintext)).toMatchObject({ ok: true })
    expect((await keys.listApiKeys(TEAM))[0]!.suspendedAt).toBeNull()
    expect(await keys.suspendApiKey(999_999)).toBe(false)
  })

  test('a suspended key cannot be rotated out of its suspension', async () => {
    const { key } = await keys.createApiKey({ owner: TEAM, name: 'Held' })
    await keys.suspendApiKey(key.id)
    await expect(keys.rotateApiKey(key.id)).rejects.toThrow('suspended')
    expect(await keys.listApiKeys(TEAM)).toHaveLength(1)
  })

  test('adds suspended_at to an api_keys table created before it existed', async () => {
    await db.unsafe('DROP TABLE api_keys').execute()
    await db.unsafe('CREATE TABLE api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid VARCHAR(36), owner_type VARCHAR(255) NOT NULL, owner_id VARCHAR(255) NOT NULL, name VARCHAR(255) NOT NULL, kind VARCHAR(16) NOT NULL DEFAULT \'secret\', prefix VARCHAR(64) NOT NULL, key_hash VARCHAR(64) NOT NULL, hint VARCHAR(80), scopes TEXT, allowed_origins TEXT, allowed_ips TEXT, expires_at TEXT, last_used_at TEXT, revoked_at TEXT, created_at TEXT, updated_at TEXT)').execute()
    expect(await migrateAuthTables()).toMatchObject({ success: true })
    const columns = await db.unsafe('PRAGMA table_info(api_keys)').execute() as unknown as Array<{ name: string }>
    expect(columns.map(c => c.name)).toContain('suspended_at')
    const { key } = await keys.createApiKey({ owner: TEAM, name: 'After upgrade' })
    expect(await keys.suspendApiKey(key.id)).toBe(true)
  })

  test('refuses a key lacking the route\'s scope (403); * covers anything', async () => {
    const narrow = await keys.createApiKey({ owner: TEAM, name: 'Narrow', scopes: ['tiles.read'] })
    await expect(ApiMiddleware.handle(request({ 'x-api-key': narrow.plaintext }, 'geocode.read'))).rejects.toMatchObject({ status: 403 })
    const wide = await keys.createApiKey({ owner: TEAM, name: 'Wide', scopes: ['*'] })
    await expect(ApiMiddleware.handle(request({ 'x-api-key': wide.plaintext }, 'geocode.read,tiles.read'))).resolves.toBeUndefined()
  })

  test('refuses a publishable key from a disallowed origin (403)', async () => {
    const browser = await keys.createApiKey({ owner: TEAM, name: 'Browser', kind: 'publishable', allowedOrigins: ['https://maps.example.com', 'https://*.example.org'] })
    expect(browser.plaintext.startsWith('pk_')).toBe(true)
    await expect(ApiMiddleware.handle(request({ 'x-api-key': browser.plaintext, 'origin': 'https://maps.example.com' }))).resolves.toBeUndefined()
    await expect(ApiMiddleware.handle(request({ 'x-api-key': browser.plaintext, 'origin': 'https://app.example.org' }))).resolves.toBeUndefined()
    await expect(ApiMiddleware.handle(request({ 'x-api-key': browser.plaintext, 'origin': 'https://evil.test' }))).rejects.toMatchObject({ status: 403 })
    await expect(ApiMiddleware.handle(request({ 'x-api-key': browser.plaintext }))).rejects.toMatchObject({ status: 403 })
  })
})

describe('verifyApiKeyValue()', () => {
  test('checks a key handed over as a value, with the same rules as a request', async () => {
    const { plaintext } = await keys.createApiKey({ owner: TEAM, name: 'Reader', scopes: ['hq.read'] })
    const { plaintext: writer } = await keys.createApiKey({ owner: TEAM, name: 'Writer', scopes: ['hq.ingest'] })
    const { plaintext: fenced } = await keys.createApiKey({ owner: TEAM, name: 'Fenced', scopes: ['hq.read'], allowedIps: ['203.0.113.0/24'] })
    const { plaintext: browser } = await keys.createApiKey({ owner: TEAM, name: 'Browser', kind: 'publishable', allowedOrigins: ['https://example.com'], scopes: ['hq.read'] })

    expect(await keys.verifyApiKeyValue(plaintext, { scopes: ['hq.read'] })).toMatchObject({ ok: true, key: { name: 'Reader', ownerId: '7' } })
    expect(await keys.verifyApiKeyValue(writer, { scopes: ['hq.read'] })).toMatchObject({ ok: false, status: 403, reason: 'scope' })
    expect(await keys.verifyApiKeyValue('sk_not-a-key')).toMatchObject({ ok: false, status: 401, reason: 'unknown' })
    expect(await keys.verifyApiKeyValue(undefined)).toMatchObject({ ok: false, status: 401, reason: 'missing' })
    // No address given: a key fenced to a range is refused rather than waved through.
    expect(await keys.verifyApiKeyValue(fenced)).toMatchObject({ ok: false, status: 403, reason: 'ip' })
    expect(await keys.verifyApiKeyValue(fenced, { ip: '203.0.113.9' })).toMatchObject({ ok: true })
    expect(await keys.verifyApiKeyValue(browser)).toMatchObject({ ok: false, status: 403, reason: 'origin' })
    expect(await keys.verifyApiKeyValue(browser, { origin: 'https://example.com' })).toMatchObject({ ok: true })
  })
})

describe('the hot path', () => {
  test('a repeated key is not looked up in the database every time, nor is a repeated unknown one', async () => {
    const { plaintext } = await keys.createApiKey({ owner: TEAM, name: 'Server' })
    expect((await keys.verifyApiKey(request({ 'x-api-key': plaintext }))).ok).toBe(true)
    // Gone from the table: a verification that asked the database would now fail.
    await db.unsafe('DELETE FROM api_keys').execute()
    expect((await keys.verifyApiKey(request({ 'x-api-key': plaintext }))).ok).toBe(true)

    expect((await keys.verifyApiKey(request({ 'x-api-key': 'sk_unknown' }))).ok).toBe(false)
    const late = await keys.createApiKey({ owner: TEAM, name: 'Late' })
    expect((await keys.verifyApiKey(request({ 'x-api-key': late.plaintext }))).ok).toBe(true)
  })

  test('last_used_at is written once per flush, however many requests a key served', async () => {
    const { plaintext, key } = await keys.createApiKey({ owner: TEAM, name: 'Server' })
    for (let i = 0; i < 25; i++)
      await keys.verifyApiKey(request({ 'x-api-key': plaintext }))
    const [before] = await db.unsafe(`SELECT last_used_at FROM api_keys WHERE id = ${key.id}`).execute() as unknown as Array<{ last_used_at: string | null }>
    expect(before?.last_used_at).toBeNull()
    expect(await keys.flushApiKeyUsage()).toBe(1)
    const [after] = await db.unsafe(`SELECT last_used_at FROM api_keys WHERE id = ${key.id}`).execute() as unknown as Array<{ last_used_at: string | null }>
    expect(after?.last_used_at).toBeTruthy()
  })
})

describe('rotateApiKey()', () => {
  test('issues a replacement with the same settings and revokes the old key', async () => {
    const old = await keys.createApiKey({ owner: TEAM, name: 'Server', scopes: ['geocode.read'], allowedIps: ['10.0.0.0/8'] })
    const fresh = await keys.rotateApiKey(old.key.id)
    expect(fresh.plaintext).not.toBe(old.plaintext)
    expect(fresh.key).toMatchObject({ name: 'Server', scopes: ['geocode.read'], allowedIps: ['10.0.0.0/8'] })
    const listed = await keys.listApiKeys(TEAM)
    expect(listed.find(k => k.id === old.key.id)?.revokedAt).toBeTruthy()
  })
})

describe('rotation overlap and updates', () => {
  test('rotateApiKey with overlapSeconds keeps the old key working until then, never longer than it had', async () => {
    const old = await keys.createApiKey({ owner: TEAM, name: 'Server' })
    expect((await keys.verifyApiKey(request({ 'x-api-key': old.plaintext }))).ok).toBe(true) // cached
    const fresh = await keys.rotateApiKey(old.key.id, { overlapSeconds: 3600 })
    expect((await keys.verifyApiKey(request({ 'x-api-key': old.plaintext }))).ok).toBe(true)
    expect((await keys.verifyApiKey(request({ 'x-api-key': fresh.plaintext }))).ok).toBe(true)
    const listed = (await keys.listApiKeys(TEAM)).find(k => k.id === old.key.id)!
    expect(listed.revokedAt).toBeNull()
    expect(listed.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 3500_000)
    expect(listed.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now() + 3600_000)

    const soon = await keys.createApiKey({ owner: TEAM, name: 'Soon', expiresAt: new Date(Date.now() + 60_000) })
    await keys.rotateApiKey(soon.key.id, { overlapSeconds: 86_400 })
    const kept = (await keys.listApiKeys(TEAM)).find(k => k.id === soon.key.id)!
    expect(kept.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now() + 60_000)
  })

  test('updateApiKey changes restrictions and drops the cached lookup at once', async () => {
    const { plaintext, key } = await keys.createApiKey({ owner: TEAM, name: 'Server', scopes: ['geocode.read'] })
    await expect(ApiMiddleware.handle(request({ 'x-api-key': plaintext }, 'geocode.read'))).resolves.toBeUndefined()
    const updated = await keys.updateApiKey(key.id, { name: 'Renamed', scopes: ['tiles.read'] })
    expect(updated).toMatchObject({ name: 'Renamed', scopes: ['tiles.read'] })
    await expect(ApiMiddleware.handle(request({ 'x-api-key': plaintext }, 'geocode.read'))).rejects.toMatchObject({ status: 403 })
    expect(await keys.updateApiKey(999_999, { name: 'x' })).toBeNull()
    await expect(keys.updateApiKey(key.id, { name: '  ' })).rejects.toThrow(/needs a name/)
  })
})

describe('IP rules', () => {
  test('match addresses and CIDR ranges, v4 and v6', () => {
    expect(keys.ipAllowed('10.1.2.3', ['10.0.0.0/8'])).toBe(true)
    expect(keys.ipAllowed('::ffff:10.1.2.3', ['10.0.0.0/8'])).toBe(true)
    expect(keys.ipAllowed('11.0.0.1', ['10.0.0.0/8', '192.168.1.5'])).toBe(false)
    expect(keys.ipAllowed('2001:db8::7', ['2001:db8::/32'])).toBe(true)
    expect(keys.ipAllowed(null, ['10.0.0.0/8'])).toBe(false)
    expect(keys.ipAllowed(null, [])).toBe(true)
  })
})
