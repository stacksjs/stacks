/**
 * Configured terms are agreed to at sign-up, on the server.
 *
 * With `auth.registration.terms` set, the register form shows a checkbox, but
 * a checkbox is only a convenience: any client can post to /register without
 * one. `RegisterAction` is what refuses a sign-up that did not agree, or that
 * agreed to a version no longer in force, and `user:registered` carries what
 * was agreed to and when so a listener can record it.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { releaseOrm } from 'bun-query-builder'

const DB_PATH = join(tmpdir(), `stacks-registration-terms-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'testing'

const { configureOrm } = await import('bun-query-builder')
const { config } = await import('@stacksjs/config')
const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const { ensureFrameworkAuthTables } = await import('./helpers/auth-schema')
const { listen, off } = await import('@stacksjs/events')
const { resetRateLimiters } = await import('@stacksjs/router')

const RegisterAction = (await import('../../../defaults/app/Actions/Auth/RegisterAction')).default

const PASSWORD = 'correct-horse-battery'

let releaseDbConfigLock: () => void
let registered: Array<Record<string, unknown>> = []
const onRegistered = (payload: unknown): void => {
  registered.push(payload as Record<string, unknown>)
}

/** Re-pin both connections to this file's database; see login-action-cookie.test.ts. */
async function forceConfig(): Promise<void> {
  process.env.DB_CONNECTION = 'sqlite'
  process.env.DB_DATABASE_PATH = DB_PATH
  configureOrm({ database: DB_PATH })
  await ensureDatabaseConfigLoaded()
  initializeDbConfig({
    app: { env: 'testing' },
    database: {
      default: 'sqlite',
      connections: { sqlite: { database: DB_PATH, prefix: '' } },
    },
  })
}

function request(fields: Record<string, unknown>): any {
  const all = { password: PASSWORD, ...fields }
  return {
    get: (key: string) => all[key as keyof typeof all],
    all: () => ({ ...all }),
  }
}

async function storedName(email: string): Promise<unknown> {
  const row = await db.selectFrom('users').select(['name']).where('email', '=', email).executeTakeFirst()
  return row ? row.name : undefined
}

/** The status a call to the action ends in, thrown or returned. */
async function statusOf(run: () => Promise<unknown>): Promise<{ status: number, message: string }> {
  try {
    const res = await run() as Response
    return { status: res.status, message: '' }
  }
  catch (error) {
    const failure = error as { status?: number, statusCode?: number, message?: string }
    return { status: Number(failure.status ?? failure.statusCode ?? 500), message: String(failure.message ?? '') }
  }
}

beforeAll(async () => {
  releaseDbConfigLock = await acquireDbConfigLock()
  await forceConfig()

  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name VARCHAR(255),
      email VARCHAR(255) NOT NULL,
      password VARCHAR(255) NOT NULL,
      password_changed_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()
  await ensureFrameworkAuthTables()

  listen('user:registered' as never, onRegistered as never)
})

const originalRegistration = config.auth.registration

beforeEach(async () => {
  await forceConfig()
  // Each test spends its own budget.
  resetRateLimiters()
  config.auth.registration = originalRegistration
  registered = []
})

afterAll(() => {
  off('user:registered' as never, onRegistered as never)
  config.auth.registration = originalRegistration
  resetRateLimiters()
  releaseOrm()
  releaseDbConfigLock?.()
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${DB_PATH}${suffix}`))
      unlinkSync(`${DB_PATH}${suffix}`)
  }
})

const TERMS = { url: '/legal/terms', privacyUrl: '/legal/privacy', version: '2026-12-01' }

async function users(email: string): Promise<number> {
  const rows = await db.selectFrom('users').select(['id']).where('email', '=', email).execute()
  return rows.length
}

describe('registration terms', () => {
  test('without configured terms nothing is asked, and the event carries no terms', async () => {
    config.auth.registration = { ...originalRegistration, terms: undefined }
    const outcome = await statusOf(() => RegisterAction.handle(request({ email: 'plain@example.com', name: 'Plain Person' })))
    expect(outcome.status).toBe(200)
    expect(registered).toHaveLength(1)
    expect(registered[0]!.termsVersion).toBeUndefined()
    expect(registered[0]!.termsAcceptedAt).toBeUndefined()
  })

  test('with terms configured, a sign-up that did not agree is refused and creates nothing', async () => {
    config.auth.registration = { ...originalRegistration, terms: TERMS }
    for (const ticked of [undefined, false, 'off', '']) {
      const outcome = await statusOf(() => RegisterAction.handle(request({ email: 'unticked@example.com', name: 'Unticked Person', terms_accepted: ticked })))
      expect(outcome.status).toBe(422)
    }
    expect(await users('unticked@example.com')).toBe(0)
    expect(registered).toHaveLength(0)
  })

  test('a form showing an older version is refused', async () => {
    config.auth.registration = { ...originalRegistration, terms: TERMS }
    const outcome = await statusOf(() => RegisterAction.handle(request({ email: 'stale@example.com', name: 'Stale Person', terms_accepted: true, terms_version: '2025-01-01' })))
    expect(outcome.status).toBe(422)
    expect(await users('stale@example.com')).toBe(0)
  })

  test('agreeing registers, and user:registered carries the version and the time', async () => {
    config.auth.registration = { ...originalRegistration, terms: TERMS }
    const before = Date.now()
    const outcome = await statusOf(() => RegisterAction.handle(request({ email: 'agreed@example.com', name: 'Agreed Person', terms_accepted: true, terms_version: TERMS.version })))
    expect(outcome.status).toBe(200)
    expect(await users('agreed@example.com')).toBe(1)
    expect(registered).toHaveLength(1)
    expect(registered[0]!.termsVersion).toBe(TERMS.version)
    const at = Date.parse(String(registered[0]!.termsAcceptedAt))
    expect(at).toBeGreaterThanOrEqual(before - 1000)
    expect(at).toBeLessThanOrEqual(Date.now())
  })

  test('a form post\'s "on" counts as agreeing, and an absent version is the current one', async () => {
    config.auth.registration = { ...originalRegistration, terms: TERMS }
    const outcome = await statusOf(() => RegisterAction.handle(request({ email: 'formpost@example.com', name: 'Form Person', terms_accepted: 'on' })))
    expect(outcome.status).toBe(200)
    expect(registered[0]!.termsVersion).toBe(TERMS.version)
  })
})
