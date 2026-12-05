import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { configureOrm, releaseOrm } from 'bun-query-builder'
import { config } from '@stacksjs/config'
import { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig, sqlDateTime } from '@stacksjs/database'
import { runWithRequest } from '@stacksjs/router'
import { makeHash } from '@stacksjs/security'
import { createTwoFactorChallenge, enableTwoFactor, generateTwoFactorRecoveryCodes, generateTwoFactorSetup, generateTwoFactorToken } from '../src/index'
import { ensureFrameworkAuthTables } from './helpers/auth-schema'

const DB_PATH = join(tmpdir(), `stacks-auth-csrf-rotation-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'testing'

const LoginAction = (await import('../../../defaults/app/Actions/Auth/LoginAction')).default
const RegisterAction = (await import('../../../defaults/app/Actions/Auth/RegisterAction')).default
const VerifyTwoFactorLoginAction = (await import('../../../defaults/app/Actions/Auth/VerifyTwoFactorLoginAction')).default
const MagicLinkConsumeAction = (await import('../../../defaults/app/Actions/Auth/MagicLinkConsumeAction')).default
const LogoutAction = (await import('../../../defaults/app/Actions/Auth/LogoutAction')).default

let releaseDbLock: () => void
let seededUserId = 0
const savedAppKey = config.app.key

async function pinDb(): Promise<void> {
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

function getSetCookies(res: Response): string[] {
  return typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')!] : [])
}

function makeActionRequest(url: string, fields: Record<string, unknown>): any {
  const req = new Request(url, { method: 'POST' }) as any
  req.get = (key: string) => fields[key]
  req.all = () => ({ ...fields })
  return req
}

beforeAll(async () => {
  config.app.key = 'base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
  releaseDbLock = await acquireDbConfigLock()
  await pinDb()

  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name VARCHAR(255),
      email VARCHAR(255) NOT NULL,
      password VARCHAR(255) NOT NULL,
      password_changed_at TIMESTAMP,
      last_login_at TIMESTAMP,
      two_factor_secret TEXT,
      two_factor_enabled INTEGER DEFAULT 0,
      two_factor_last_used_step INTEGER,
      two_factor_recovery_codes TEXT,
      two_factor_confirmed_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()
  await ensureFrameworkAuthTables()
  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS magic_link_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email VARCHAR(255) NOT NULL,
      user_id INTEGER,
      token VARCHAR(64) NOT NULL UNIQUE,
      expires_at TIMESTAMP NOT NULL,
      consumed_at TIMESTAMP,
      redirect_to VARCHAR(2048),
      site_id INTEGER,
      created_at TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()

  const hashed = await makeHash('super-secret-password-123', { algorithm: 'bcrypt' })
  await db.unsafe(
    `INSERT INTO users (name, email, password, created_at, updated_at) VALUES (?, ?, ?, datetime('now'), datetime('now'))`,
    ['Alice Tester', 'alice@example.com', hashed],
  ).execute()

  const row = await db.unsafe(`SELECT id FROM users WHERE email = ?`, ['alice@example.com']).execute()
  seededUserId = Number((row as Array<{ id: number }>)[0]!.id)
})

beforeEach(async () => {
  await pinDb()
})

afterAll(() => {
  config.app.key = savedAppKey
  try { releaseOrm() }
  catch {}
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${DB_PATH}${suffix}`))
      unlinkSync(`${DB_PATH}${suffix}`)
  }
  releaseDbLock?.()
})

describe('Auth actions rotate X-CSRF-Token cookie & set no-store headers', () => {
  test('LoginAction rotates X-CSRF-Token cookie (with Secure over HTTPS)', async () => {
    const req = makeActionRequest('https://app.example.com/login', {
      email: 'alice@example.com',
      password: 'super-secret-password-123',
    })
    const res = await LoginAction.handle(req)
    expect(res.status).toBe(200)
    const csrf = getSetCookies(res).find(c => c.startsWith('X-CSRF-Token='))
    expect(csrf).toBeDefined()
    expect(csrf).toContain('; Secure')
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('pragma')).toBe('no-cache')
  })

  test('RegisterAction rotates X-CSRF-Token cookie on registration', async () => {
    const req = makeActionRequest('https://app.example.com/register', {
      email: 'new-user-csrf@example.com',
      password: 'BrandNewPassword!123',
      name: 'New User',
    })
    const res = await RegisterAction.handle(req)
    expect(res.status).toBe(200)
    const csrf = getSetCookies(res).find(c => c.startsWith('X-CSRF-Token='))
    expect(csrf).toBeDefined()
    expect(csrf).toContain('; Secure')
  })

  test('MagicLinkConsumeAction rotates X-CSRF-Token and sets Cache-Control: private, no-store and Pragma: no-cache', async () => {
    const prevEnabled = config.auth.magicLink?.enabled
    config.auth.magicLink = { ...(config.auth.magicLink ?? {}), enabled: true } as any
    try {
      const rawToken = 'magic-link-csrf-rotation-token-0123456789abcdef'
      const tokenHash = createHash('sha256').update(rawToken).digest('hex')
      await db.insertInto('magic_link_tokens').values({
        email: 'alice@example.com',
        user_id: seededUserId,
        token: tokenHash,
        expires_at: sqlDateTime(new Date(Date.now() + 15 * 60_000)),
        redirect_to: '/dashboard',
        created_at: sqlDateTime(new Date()),
        updated_at: sqlDateTime(new Date()),
      }).execute()

      const req = makeActionRequest('https://app.example.com/auth/magic-link/consume', {
        token: rawToken,
      })
      const res = await MagicLinkConsumeAction.handle(req)
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('private, no-store')
      expect(res.headers.get('pragma')).toBe('no-cache')
      const csrf = getSetCookies(res).find(c => c.startsWith('X-CSRF-Token='))
      expect(csrf).toBeDefined()
      expect(csrf).toContain('; Secure')
    }
    finally {
      if (config.auth.magicLink)
        config.auth.magicLink.enabled = Boolean(prevEnabled)
    }
  })

  test('VerifyTwoFactorLoginAction rotates X-CSRF-Token cookie on 2FA verification', async () => {
    const setup = generateTwoFactorSetup('alice@example.com')
    const totpCode = await generateTwoFactorToken(setup.secret)
    expect(await enableTwoFactor(seededUserId, setup.secret, totpCode)).toBe(true)
    const recoveryCodes = await generateTwoFactorRecoveryCodes(seededUserId)
    const challengeToken = await createTwoFactorChallenge(seededUserId, { remembered: false })

    const req = makeActionRequest('https://app.example.com/auth/two-factor/verify', {
      challenge_token: challengeToken,
      code: recoveryCodes[0],
    })
    const res = await VerifyTwoFactorLoginAction.handle(req)
    expect(res.status).toBe(200)
    const csrf = getSetCookies(res).find(c => c.startsWith('X-CSRF-Token='))
    expect(csrf).toBeDefined()
    expect(csrf).toContain('; Secure')
  })

  test('LogoutAction rotates X-CSRF-Token cookie and sets no-store headers', async () => {
    const req = new Request('https://app.example.com/logout', {
      method: 'POST',
      headers: { accept: 'application/json' },
    }) as any
    const res = await runWithRequest(req, () => LogoutAction.handle(req))
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('pragma')).toBe('no-cache')
    const csrf = getSetCookies(res).find(c => c.startsWith('X-CSRF-Token='))
    expect(csrf).toBeDefined()
    expect(csrf).toContain('; Secure')
  })
})
