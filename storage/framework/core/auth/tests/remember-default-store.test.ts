import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from '@stacksjs/config'
import { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection, sqlDateTime } from '@stacksjs/database/runtime'
import { hasConfirmedPassword, recordPasswordConfirmation, resetPasswordConfirmationStore } from '../src/password-confirm'
import { createRememberToken, DatabaseRememberTokenStore, getDefaultRememberTokenStore, resetDefaultRememberTokenStore, verifyRememberCookie } from '../src/remember-me'

let releaseLock: () => void
let dir: string

beforeAll(async () => {
  releaseLock = await acquireDbConfigLock()
  dir = mkdtempSync(join(tmpdir(), 'stacks-remember-default-'))
  await ensureDatabaseConfigLoaded()
  initializeDbConfig({
    app: { env: 'testing' },
    database: { default: 'sqlite', connections: { sqlite: { database: join(dir, 'db.sqlite') } }, queryLogging: { enabled: false } },
  })
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, password_changed_at TEXT, disabled_at TEXT)').execute()
  await db.insertInto('users').values({ id: 1, email: 'ada@example.test' } as never).execute()
})

afterEach(resetDefaultRememberTokenStore)

afterAll(async () => {
  await resetDatabaseConnection()
  rmSync(dir, { recursive: true, force: true })
  releaseLock()
})

describe('the default remember-me store', () => {
  test('is memory until remember_tokens exists, and that table from then on', async () => {
    const early = await createRememberToken(1, { store: getDefaultRememberTokenStore() })
    expect(await verifyRememberCookie(early.cookie, getDefaultRememberTokenStore(), { rotate: false })).toMatchObject({ valid: true })

    await new DatabaseRememberTokenStore().ensureSchema()
    resetDefaultRememberTokenStore()
    const token = await createRememberToken(1, { store: getDefaultRememberTokenStore() })
    expect(await db.selectFrom('remember_tokens').where('selector', '=', token.selector).select(['selector']).executeTakeFirst()).toBeDefined()

    // A restart, or another process: nothing of it is in memory.
    resetDefaultRememberTokenStore()
    const result = await verifyRememberCookie(token.cookie, getDefaultRememberTokenStore(), { graceSeconds: 30 })
    expect(result).toMatchObject({ valid: true, userId: '1' })
    expect(result.rotated).toBeDefined()
    // The requests the page sent with the same cookie still count.
    expect(await verifyRememberCookie(token.cookie, getDefaultRememberTokenStore(), { graceSeconds: 30 })).toMatchObject({ valid: true })

    await getDefaultRememberTokenStore().deleteAllForUser(1)
    expect(await verifyRememberCookie(result.rotated!.cookie, getDefaultRememberTokenStore())).toMatchObject({ valid: false, reason: 'not_found' })
  })

  test('refuses a token issued before the password changed, and one of a disabled account', async () => {
    const store = getDefaultRememberTokenStore()
    const old = await createRememberToken(1, { store, now: Date.now() - 60_000 })
    await db.updateTable('users').set({ password_changed_at: sqlDateTime(new Date(Date.now() - 5000)) } as never).where('id', '=', 1).execute()
    expect(await verifyRememberCookie(old.cookie, store, { ownerType: 'users' })).toEqual({ valid: false, reason: 'revoked' })
    expect(await store.findBySelector(old.selector)).toBeNull()

    const fresh = await createRememberToken(1, { store })
    expect(await verifyRememberCookie(fresh.cookie, store, { ownerType: 'users', rotate: false })).toMatchObject({ valid: true })
    await db.updateTable('users').set({ disabled_at: sqlDateTime() } as never).where('id', '=', 1).execute()
    expect(await verifyRememberCookie(fresh.cookie, store, { ownerType: 'users' })).toEqual({ valid: false, reason: 'revoked' })
  })
})

describe('the default password confirmation store', () => {
  test('is the cache when its driver is shared', async () => {
    const { cache } = await import('@stacksjs/cache')
    const request = { headers: new Headers({ authorization: 'Bearer abc' }) }
    const previous = config.cache.driver
    const written: string[] = []
    const set = cache.set.bind(cache)
    cache.set = (async (key: string, ...rest: [unknown, number?]) => {
      written.push(key)
      return set(key, ...rest)
    }) as typeof cache.set
    const { passwordConfirmationKey } = await import('../src/password-confirm')
    const key = passwordConfirmationKey(request, 1)
    try {
      config.cache.driver = 'database' as never
      await recordPasswordConfirmation(request, 1)
      expect(written).toHaveLength(1)
      expect(written[0]).toMatch(/^password-confirmed:[0-9a-f]{64}$/)
      // Another process: only the cache is shared.
      resetPasswordConfirmationStore()
      expect(await hasConfirmedPassword(key)).toBe(true)
      config.cache.driver = 'memory' as never
      expect(await hasConfirmedPassword(key)).toBe(false)
    }
    finally {
      config.cache.driver = previous
      cache.set = set
      resetPasswordConfirmationStore()
    }
  })
})
