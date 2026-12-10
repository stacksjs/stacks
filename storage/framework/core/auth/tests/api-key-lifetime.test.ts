/**
 * stacksjs/stacks#3607: the longest an API key may live.
 *
 * `auth.apiKeys.maxLifetime` in config/auth.ts, or 90 days under a compliance
 * profile. A key made without an expiry is given one that far ahead, no key
 * may be made or changed to outlive it, and a rotation's replacement keeps
 * within it. Keys made before the maximum keep working; `apiKeysInUse()`
 * counts them for `buddy compliance:check`.
 *
 * Against a real SQLite database with the auth tables migrated, as
 * api-keys.test.ts is.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DB_PATH = join(tmpdir(), `stacks-api-key-lifetime-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'test'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig, migrateAuthTables, migrateTraitTables } = await import('@stacksjs/database')
const { config } = await import('@stacksjs/config')
const keys = await import('../src/api-keys')
const { apiKeyMaxLifetimeMs } = await import('../src/api-key-policy')

const DAY = 86_400_000
const SECOND = 1000
const TEAM = { type: 'Team', id: 7 }
const auth = config.auth as Record<string, any>
const compliance = config.compliance as Record<string, any>
const before = { apiKeys: auth.apiKeys, profile: compliance.profile }
const BASE = { cacheTtlSeconds: 30, negativeCacheTtlSeconds: 30, usageFlushSeconds: 3600 }

/** How long a key lives from its creation, to the second its columns hold. */
function lifetime(key: { createdAt: Date | null, expiresAt: Date | null }): number | null {
  return key.createdAt && key.expiresAt ? key.expiresAt.getTime() - key.createdAt.getTime() : null
}

async function rows(): Promise<number> {
  const [row] = await db.unsafe('SELECT COUNT(*) AS n FROM api_keys').execute() as unknown as Array<{ n: number }>
  return Number(row!.n)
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
  expect(await migrateAuthTables()).toMatchObject({ success: true })
  expect(await migrateTraitTables()).toMatchObject({ success: true })
})

beforeEach(async () => {
  auth.apiKeys = { ...BASE }
  compliance.profile = false
  keys.clearApiKeyCache()
  await db.unsafe('DELETE FROM api_keys').execute()
})

afterAll(() => {
  auth.apiKeys = before.apiKeys
  compliance.profile = before.profile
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

describe('apiKeyMaxLifetimeMs()', () => {
  test('no maximum without a profile, and 90 days under either profile', () => {
    expect(apiKeyMaxLifetimeMs({}, false)).toBe(0)
    expect(apiKeyMaxLifetimeMs({ apiKeys: { header: 'X-Key' } }, false)).toBe(0)
    expect(apiKeyMaxLifetimeMs({}, 'soc2')).toBe(90 * DAY)
    expect(apiKeyMaxLifetimeMs({}, 'hipaa')).toBe(90 * DAY)
  })

  test('what the app sets wins, false and 0 included', () => {
    expect(apiKeyMaxLifetimeMs({ apiKeys: { maxLifetime: 30 * DAY } }, false)).toBe(30 * DAY)
    expect(apiKeyMaxLifetimeMs({ apiKeys: { maxLifetime: 365 * DAY } }, 'soc2')).toBe(365 * DAY)
    expect(apiKeyMaxLifetimeMs({ apiKeys: { maxLifetime: false } }, 'soc2')).toBe(0)
    expect(apiKeyMaxLifetimeMs({ apiKeys: { maxLifetime: 0 } }, 'hipaa')).toBe(0)
  })

  test('a setting it cannot read throws, rather than leave keys without a maximum', () => {
    for (const value of ['90d', '7776000000', -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, true, {}, 101 * 366 * DAY]) {
      expect(() => apiKeyMaxLifetimeMs({ apiKeys: { maxLifetime: value } }, 'soc2')).toThrow('auth.apiKeys.maxLifetime')
    }
  })

  test('reads config/auth.ts and the profile when given neither', () => {
    expect(apiKeyMaxLifetimeMs()).toBe(0)
    compliance.profile = 'soc2'
    expect(apiKeyMaxLifetimeMs()).toBe(90 * DAY)
    auth.apiKeys = { ...BASE, maxLifetime: 7 * DAY }
    expect(apiKeyMaxLifetimeMs()).toBe(7 * DAY)
  })
})

describe('createApiKey() under a maximum lifetime', () => {
  test('without a profile a key made without an expiry still never expires', async () => {
    const { key } = await keys.createApiKey({ owner: TEAM, name: 'Server' })
    expect(key.expiresAt).toBeNull()
  })

  test('under a profile a key made without an expiry expires 90 days after it was made', async () => {
    compliance.profile = 'soc2'
    const omitted = await keys.createApiKey({ owner: TEAM, name: 'Server' })
    const unset = await keys.createApiKey({ owner: TEAM, name: 'Script', expiresAt: null })
    for (const { key } of [omitted, unset]) {
      expect(lifetime(key)).toBeGreaterThan(90 * DAY - SECOND)
      expect(lifetime(key)).toBeLessThanOrEqual(90 * DAY)
    }
  })

  test('a key made without an expiry stops working when its lifetime ends', async () => {
    auth.apiKeys = { ...BASE, maxLifetime: 2 * SECOND }
    const { plaintext, key } = await keys.createApiKey({ owner: TEAM, name: 'Short-lived' })
    expect(key.expiresAt).not.toBeNull()
    expect(await keys.verifyApiKeyValue(plaintext)).toMatchObject({ ok: true })

    await Bun.sleep(Math.max(0, key.expiresAt!.getTime() - Date.now()) + 100)
    expect(await keys.verifyApiKeyValue(plaintext)).toMatchObject({ ok: false, status: 401, reason: 'expired' })
  }, 15_000)

  test('a key asked to outlive the maximum is refused, and none is made', async () => {
    compliance.profile = 'hipaa'
    const asked = new Date(Date.now() + 91 * DAY)
    await expect(keys.createApiKey({ owner: TEAM, name: 'Too long', expiresAt: asked })).rejects.toThrow('may live at most 90 days')
    expect(await rows()).toBe(0)
  })

  test('a key asked to expire sooner keeps its own expiry', async () => {
    compliance.profile = 'soc2'
    const asked = new Date(Date.now() + 7 * DAY)
    const { key } = await keys.createApiKey({ owner: TEAM, name: 'A week', expiresAt: asked })
    expect(Math.abs(key.expiresAt!.getTime() - asked.getTime())).toBeLessThan(SECOND)
  })
})

describe('updateApiKey() and rotateApiKey() keep within it', () => {
  test('an expiry can be brought forward, but not removed or moved past the maximum', async () => {
    compliance.profile = 'soc2'
    const { key } = await keys.createApiKey({ owner: TEAM, name: 'Server' })

    await expect(keys.updateApiKey(key.id, { expiresAt: null })).rejects.toThrow('may live at most 90 days')
    await expect(keys.updateApiKey(key.id, { expiresAt: new Date(key.createdAt!.getTime() + 91 * DAY) })).rejects.toThrow('may live at most 90 days')

    const sooner = new Date(Date.now() + 10 * DAY)
    const updated = await keys.updateApiKey(key.id, { expiresAt: sooner })
    expect(Math.abs(updated!.expiresAt!.getTime() - sooner.getTime())).toBeLessThan(SECOND)
    // A change that leaves the expiry alone is not checked against it.
    expect((await keys.updateApiKey(key.id, { name: 'Renamed' }))!.name).toBe('Renamed')
  })

  test('a key made before the maximum is replaced by one that keeps within it, and the old one stays for the overlap', async () => {
    const { key: legacy } = await keys.createApiKey({ owner: TEAM, name: 'Legacy' })
    expect(legacy.expiresAt).toBeNull()

    compliance.profile = 'soc2'
    const { key: replacement } = await keys.rotateApiKey(legacy.id, { overlapSeconds: 3600 })
    expect(lifetime(replacement)).toBeGreaterThan(90 * DAY - SECOND)
    expect(lifetime(replacement)).toBeLessThanOrEqual(90 * DAY)

    const [old] = await keys.listApiKeys(TEAM).then(listed => listed.filter(each => each.id === legacy.id))
    expect(old!.revokedAt).toBeNull()
    expect(old!.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now() + 3600 * SECOND)
  })

  test('a rotation keeps an expiry that is already sooner', async () => {
    compliance.profile = 'soc2'
    const asked = new Date(Date.now() + 7 * DAY)
    const { key } = await keys.createApiKey({ owner: TEAM, name: 'A week', expiresAt: asked })
    const { key: replacement } = await keys.rotateApiKey(key.id)
    expect(Math.abs(replacement.expiresAt!.getTime() - asked.getTime())).toBeLessThan(SECOND)
  })
})

describe('apiKeysInUse()', () => {
  test('counts the keys still in use, those that never expire, and how long the rest live', async () => {
    await keys.createApiKey({ owner: TEAM, name: 'Never expires' })
    await keys.createApiKey({ owner: TEAM, name: 'A year', expiresAt: new Date(Date.now() + 365 * DAY) })
    const { key: revoked } = await keys.createApiKey({ owner: TEAM, name: 'Revoked' })
    await keys.revokeApiKey(revoked.id)
    await keys.createApiKey({ owner: TEAM, name: 'Expired', expiresAt: new Date(Date.now() - DAY) })

    const inUse = await keys.apiKeysInUse()
    expect([inUse.live, inUse.withoutExpiry, inUse.lifetimesMs.length]).toEqual([2, 1, 1])
    expect(Math.abs(inUse.lifetimesMs[0]! - 365 * DAY)).toBeLessThan(2 * SECOND)
  })

  test('a suspended key still counts: it can be reinstated', async () => {
    const { key } = await keys.createApiKey({ owner: TEAM, name: 'On hold' })
    await keys.suspendApiKey(key.id)
    expect(await keys.apiKeysInUse()).toEqual({ live: 1, withoutExpiry: 1, lifetimesMs: [] })
  })
})
