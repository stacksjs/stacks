/**
 * The pieces a security settings page needs (stacksjs/stacks, mapshq#72):
 * whether two-factor is on and how many recovery codes remain, new recovery
 * codes behind a fresh second factor, and an event for every change to how an
 * account signs in, so the application can tell its owner by email.
 *
 * The actions run against a real SQLite database with the framework's own auth
 * tables, as in registration-terms.test.ts.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DB_PATH = join(tmpdir(), `stacks-two-factor-management-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'testing'

const { config } = await import('@stacksjs/config')
const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const { ensureFrameworkAuthTables } = await import('./helpers/auth-schema')
const { listen, off } = await import('@stacksjs/events')
const { resetRateLimiters } = await import('@stacksjs/router')
const { generateTwoFactorSetup, stashPendingTwoFactorSecret } = await import('../src/two-factor')
const { generateTwoFactorToken } = await import('../src/authenticator')

const EnableTwoFactorAction = (await import('../../../defaults/app/Actions/Auth/EnableTwoFactorAction')).default
const TwoFactorStatusAction = (await import('../../../defaults/app/Actions/Auth/TwoFactorStatusAction')).default
const RegenerateAction = (await import('../../../defaults/app/Actions/Auth/RegenerateTwoFactorRecoveryCodesAction')).default

const savedAppKey = config.app.key
let releaseDbConfigLock: () => void
const events: Array<{ name: string, payload: Record<string, unknown> }> = []
const NAMES = ['user:two-factor-enabled', 'user:recovery-codes-regenerated'] as const
const handlers = NAMES.map(name => [name, (payload: unknown) => events.push({ name, payload: payload as Record<string, unknown> })] as const)

let seq = 0
async function seedUser(): Promise<{ id: number, email: string }> {
  seq += 1
  const email = `security${seq}@example.com`
  await db.unsafe(`INSERT INTO users (name, email, password, created_at, updated_at) VALUES (?, ?, 'hash', datetime('now'), datetime('now'))`, ['Security Person', email]).execute()
  const rows = await db.unsafe(`SELECT id FROM users WHERE email = ? LIMIT 1`, [email]).execute() as Array<{ id: number }>
  return { id: Number(rows[0]!.id), email }
}

function request(user: { id: number, email: string } | null, fields: Record<string, unknown> = {}): any {
  return { user: async () => user, get: (key: string) => fields[key], all: () => ({ ...fields }), _currentAccessToken: null }
}

async function body(res: Response): Promise<any> {
  return await res.json()
}

/** A code for the next 30-second step: enabling consumes the current one. */
async function nextStepCode(secret: string): Promise<string> {
  setSystemTime(new Date(Date.now() + 30_000))
  try {
    return await generateTwoFactorToken(secret)
  }
  finally {
    setSystemTime()
  }
}

/** Turn two-factor on the way the settings page does, and return the secret and first codes. */
async function enrol(user: { id: number, email: string }): Promise<{ secret: string, recoveryCodes: string[] }> {
  const { secret } = generateTwoFactorSetup(user.email, 'Stacks')
  await stashPendingTwoFactorSecret(user.id, secret)
  const res = await EnableTwoFactorAction.handle(request(user, { code: await generateTwoFactorToken(secret) })) as Response
  expect(res.status).toBe(200)
  return { secret, recoveryCodes: (await body(res)).recoveryCodes }
}

beforeAll(async () => {
  config.app.key = 'base64:c3RhY2tzLTM1OTgtdHdvLWZhY3Rvci1zZWFsLWtleSE='
  releaseDbConfigLock = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
  initializeDbConfig({ app: { env: 'testing' }, database: { default: 'sqlite', connections: { sqlite: { database: DB_PATH, prefix: '' } } } })
  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name VARCHAR(255),
      email VARCHAR(255) NOT NULL,
      password VARCHAR(255) NOT NULL,
      two_factor_secret VARCHAR(255),
      two_factor_enabled BOOLEAN NOT NULL DEFAULT 0,
      two_factor_last_used_step BIGINT,
      password_changed_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()
  await ensureFrameworkAuthTables()
  for (const [name, handler] of handlers)
    listen(name as never, handler as never)
})

beforeEach(() => {
  resetRateLimiters()
  events.length = 0
})

afterAll(() => {
  for (const [name, handler] of handlers)
    off(name as never, handler as never)
  config.app.key = savedAppKey
  releaseDbConfigLock?.()
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${DB_PATH}${suffix}`))
      unlinkSync(`${DB_PATH}${suffix}`)
  }
})

describe('two-factor status', () => {
  test('reports off with no codes, then on with the ten codes enrolment made', async () => {
    const user = await seedUser()
    expect(await body(await TwoFactorStatusAction.handle(request(user)) as Response)).toEqual({ enabled: false, recovery_codes_remaining: 0 })
    const { recoveryCodes } = await enrol(user)
    expect(recoveryCodes).toHaveLength(10)
    const status = await body(await TwoFactorStatusAction.handle(request(user)) as Response)
    expect(status).toEqual({ enabled: true, recovery_codes_remaining: 10 })
    expect(JSON.stringify(status)).not.toContain(recoveryCodes[0]!)
  })

  test('needs a signed-in account', async () => {
    expect((await TwoFactorStatusAction.handle(request(null)) as Response).status).toBe(401)
  })

  test('enabling tells listeners', async () => {
    const user = await seedUser()
    await enrol(user)
    expect(events).toContainEqual({ name: 'user:two-factor-enabled', payload: { id: user.id, email: user.email } })
  })
})

describe('regenerating recovery codes', () => {
  test('takes a current authenticator code, replaces every old code, and tells listeners', async () => {
    const user = await seedUser()
    const { secret, recoveryCodes: first } = await enrol(user)
    events.length = 0
    const res = await RegenerateAction.handle(request(user, { code: await nextStepCode(secret) })) as Response
    expect(res.status).toBe(200)
    const { recoveryCodes } = await body(res)
    expect(recoveryCodes).toHaveLength(10)
    expect(recoveryCodes).not.toContain(first[0])
    expect(events).toEqual([{ name: 'user:recovery-codes-regenerated', payload: { id: user.id, email: user.email } }])

    // An old code no longer proves the factor; a new one does, once.
    expect((await RegenerateAction.handle(request(user, { code: first[1] })) as Response).status).toBe(422)
    expect((await RegenerateAction.handle(request(user, { code: recoveryCodes[0] })) as Response).status).toBe(200)
  })

  test('refuses a wrong code and an account without two-factor, changing nothing', async () => {
    const user = await seedUser()
    await enrol(user)
    expect((await RegenerateAction.handle(request(user, { code: '000000' })) as Response).status).toBe(422)
    expect((await body(await TwoFactorStatusAction.handle(request(user)) as Response)).recovery_codes_remaining).toBe(10)
    const plain = await seedUser()
    expect((await RegenerateAction.handle(request(plain, { code: '123456' })) as Response).status).toBe(422)
  })
})
