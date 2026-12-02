import type { CorsConfig } from '@stacksjs/types'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

/**
 * The `api` middleware behind CORS. Since stacksjs/stacks#3555 it requires an
 * API key: a request without a valid one is refused with a 401 before the
 * handler runs, and that refusal still carries the CORS headers, so a browser
 * caller can read why. A preflight is answered before the key is asked for.
 * Keys are real, on a throwaway SQLite database with the auth tables.
 */
const DB_PATH = join(tmpdir(), `stacks-api-guard-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH

const { acquireDbConfigLock, ensureDatabaseConfigLoaded, initializeDbConfig, migrateAuthTables } = await import('@stacksjs/database')
const { config, overridesReady } = await import('@stacksjs/config')
const { clearApiKeyCache, createApiKey } = await import('@stacksjs/auth')
const { clearMiddlewareCache, createStacksRouter } = await import('../src/stacks-router')

function removeDatabase(): void {
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${DB_PATH}${suffix}`))
      unlinkSync(`${DB_PATH}${suffix}`)
  }
}

let apiKey = ''
beforeAll(async () => {
  removeDatabase()
  const release = await acquireDbConfigLock()
  try {
    await ensureDatabaseConfigLoaded()
    initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: DB_PATH, prefix: '' } } } })
  }
  finally {
    release()
  }
  expect(await migrateAuthTables()).toMatchObject({ success: true })
  apiKey = (await createApiKey({ owner: { type: 'Team', id: 1 }, name: 'Router test' })).plaintext
})
afterAll(() => removeDatabase())

let originalCors: CorsConfig | undefined
beforeEach(async () => {
  await overridesReady
  originalCors = config.cors
  config.cors = { origin: '*' }
  clearMiddlewareCache()
  clearApiKeyCache()
})
afterEach(() => {
  config.cors = originalCors
  clearMiddlewareCache()
})

const headers = (key?: string, extra: Record<string, string> = {}) => ({ origin: 'https://caller.test', ...(key === undefined ? {} : { 'x-api-key': key }), ...extra })

describe('API guard and CORS ordering', () => {
  test('cold and warm API rejection stays fail-closed with CORS headers', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false })
    let calls = 0
    router.get('/api-guard', () => { calls++; return { ok: true } }).middleware(['api', 'cors'])
    for (let round = 0; round < 2; round++) {
      for (const key of [undefined, 'sk_not-a-key', apiKey]) {
        const before = calls
        const allowed = key === apiKey
        const response = await router.handleRequest(new Request('http://localhost/api-guard', { headers: headers(key) }))
        expect(response.status).toBe(allowed ? 200 : 401)
        expect(response.headers.get('access-control-allow-origin')).toBe('*')
        expect(calls).toBe(before + (allowed ? 1 : 0))
        const body = await response.json()
        if (allowed) expect(body).toEqual({ ok: true })
        else expect(body.message).toContain('API key')
      }
    }
  })

  test('CORS preflight wins over an API guard that would reject it', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false })
    let calls = 0
    router.options('/api-guard', () => { calls++; return { ok: true } }).middleware(['api', 'cors'])
    const response = await router.handleRequest(new Request('http://localhost/api-guard', {
      method: 'OPTIONS',
      headers: headers(undefined, { 'access-control-request-method': 'POST' }),
    }))
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    expect(response.headers.get('access-control-allow-methods')).toBe('POST')
    expect(await response.text()).toBe('')
    expect(calls).toBe(0)
  })

  test('native requests preserve accepted, rejected and preflight responses', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false })
    let calls = 0
    const handler = () => { calls++; return { ok: true } }
    router.get('/native-api', handler).middleware(['api', 'cors'])
    router.options('/native-api', handler).middleware(['api', 'cors'])
    const server = await router.serve({ port: 0, nativeRoutes: true })
    try {
      const url = `http://localhost:${server.port}/native-api`
      const accepted = await fetch(url, { headers: headers(apiKey) })
      expect(accepted.status).toBe(200)
      expect(await accepted.json()).toEqual({ ok: true })
      const rejected = await fetch(url, { headers: headers() })
      expect(rejected.status).toBe(401)
      expect(rejected.headers.get('access-control-allow-origin')).toBe('*')
      expect((await rejected.json()).message).toContain('API key')
      const preflight = await fetch(url, { method: 'OPTIONS', headers: headers(undefined, { 'access-control-request-method': 'POST' }) })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('access-control-allow-origin')).toBe('*')
      expect(calls).toBe(1)
    }
    finally {
      await server.stop(true)
    }
  })
})
