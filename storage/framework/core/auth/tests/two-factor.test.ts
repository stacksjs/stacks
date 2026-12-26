/**
 * stacksjs/status#1 Phase 9 — TOTP 2FA primitives (two-factor.ts).
 *
 * Setup flow: generateTwoFactorSetup() hands back an unpersisted
 * secret; enableTwoFactor() only persists it once the caller proves
 * they saved it to an authenticator app by echoing back a valid code.
 * Login flow: createTwoFactorChallenge()/consumeTwoFactorChallenge()
 * bridge LoginAction (password verified, 2FA pending) and
 * VerifyTwoFactorLoginAction (code verified, tokens minted) — same
 * delete-on-read, single-use shape as passkey.ts's WebAuthn
 * challenges (stacksjs/stacks#1866).
 *
 * Boot pattern mirrors logout-all.test.ts: hand-rolled sqlite schema,
 * no cross-package import of the defaults/app/Actions files.
 */

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DB_PATH = join(tmpdir(), `stacks-status1-two-factor-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'test'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig, sqlDateTime } = await import('@stacksjs/database')
const {
  consumePendingTwoFactorSecret,
  consumeTwoFactorChallenge,
  createTwoFactorChallenge,
  disableTwoFactor,
  enableTwoFactor,
  generateTwoFactorSetup,
  getTwoFactorState,
  stashPendingTwoFactorSecret,
  verifyTwoFactorLoginCode,
  withTwoFactorChallenge,
} = await import('../src/two-factor')
const { generateTwoFactorToken, twoFactorQrCode } = await import('../src/authenticator')
const { config } = await import('@stacksjs/config')

// 2FA secrets are sealed with the app key (stacksjs/stacks#3598). A checkout's
// .env supplies one and CI has none, so the test brings its own.
const savedAppKey = config.app.key

async function seedUser(email: string): Promise<number> {
  await db.unsafe(`
    INSERT INTO users (name, email, password, created_at, updated_at)
    VALUES (?, ?, 'hash', datetime('now'), datetime('now'))
  `, ['Test User', email]).execute()
  const rows = await db.unsafe(`SELECT id FROM users WHERE email = ? LIMIT 1`, [email]).execute()
  return Number((rows as any[])[0].id)
}

// Holds `initializeDbConfig`'s process-wide config mutex for this file's
// entire lifetime (stacksjs/stacks#1862) — acquired first thing below in
// `beforeAll`, released last thing in `afterAll` so a sibling test file's
// own `initializeDbConfig` call can't repoint our connection mid-run.
let releaseDbConfigLock: () => void

beforeAll(async () => {
  config.app.key = 'base64:c3RhY2tzLTM1OTgtdHdvLWZhY3Rvci1zZWFsLWtleSE='
  releaseDbConfigLock = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
  initializeDbConfig({
    app: { env: 'test' },
    database: {
      default: 'sqlite',
      connections: { sqlite: { database: DB_PATH, prefix: '' } },
    },
  })

  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name VARCHAR(255),
      email VARCHAR(255) NOT NULL,
      password VARCHAR(255) NOT NULL,
      two_factor_secret VARCHAR(255),
      two_factor_enabled BOOLEAN NOT NULL DEFAULT 0,
      two_factor_last_used_step BIGINT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()

  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS two_factor_challenges (
      id VARCHAR(255) PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at TIMESTAMP NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `).execute()

  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS two_factor_pending_secrets (
      user_id INTEGER PRIMARY KEY,
      secret VARCHAR(255) NOT NULL,
      expires_at TIMESTAMP NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `).execute()
})

afterAll(() => {
  config.app.key = savedAppKey
  if (existsSync(DB_PATH))
    unlinkSync(DB_PATH)
  releaseDbConfigLock?.()
})


/**
 * A code for the next 30-second step. Enabling 2FA consumes the step its
 * setup code was in, so a login straight afterwards needs the next one -
 * which verification's one-step window accepts right away.
 */
async function nextStepCode(secret: string): Promise<string> {
  setSystemTime(new Date(Date.now() + 30_000))
  try {
    return await generateTwoFactorToken(secret)
  }
  finally {
    setSystemTime()
  }
}

describe('TOTP setup + enable/disable', () => {
  test('generateTwoFactorSetup returns a secret and an otpauth:// URI, unpersisted', async () => {
    const userId = await seedUser('setup-unpersisted@example.com')
    const { secret, uri } = generateTwoFactorSetup('setup-unpersisted@example.com', 'Status')

    expect(secret.length).toBeGreaterThan(0)
    expect(uri).toStartWith('otpauth://totp/')

    const state = await getTwoFactorState(userId)
    expect(state.enabled).toBe(false)
    expect(state.secret).toBeNull()
  })

  // stacksjs/stacks#2385: the setup step returns the URI already rendered, so
  // no caller has to find its own encoder to show a scannable code.
  test('generateTwoFactorSetup returns the URI as a scannable SVG QR code', async () => {
    const { uri, qr } = generateTwoFactorSetup('setup-qr@example.com', 'Status')

    expect(qr).toStartWith('<svg')
    expect(qr).toEndWith('</svg>')
    expect(qr).toContain('viewBox')
    expect(qr).toContain('Two-factor authentication setup')

    // Rendering is a pure function of the URI, so the same URI encodes the
    // same code - which is what makes the response safe to cache or re-render.
    expect(twoFactorQrCode(uri)).toBe(qr)

    // The secret must not leak into the markup: only the otpauth URI is
    // encoded, and it is encoded as modules, never as text in the document.
    expect(qr).not.toContain('otpauth://')
  })

  test('enableTwoFactor rejects an invalid code and does not persist', async () => {
    const userId = await seedUser('enable-invalid@example.com')
    const { secret } = generateTwoFactorSetup('enable-invalid@example.com', 'Status')

    const enabled = await enableTwoFactor(userId, secret, '000000')
    expect(enabled).toBe(false)

    const state = await getTwoFactorState(userId)
    expect(state.enabled).toBe(false)
  })

  test('enableTwoFactor persists the secret and flips two_factor_enabled given a valid code', async () => {
    const userId = await seedUser('enable-valid@example.com')
    const { secret } = generateTwoFactorSetup('enable-valid@example.com', 'Status')
    const code = await generateTwoFactorToken(secret)

    const enabled = await enableTwoFactor(userId, secret, code)
    expect(enabled).toBe(true)

    const state = await getTwoFactorState(userId)
    expect(state.enabled).toBe(true)
    expect(state.secret).toBe(secret)
  })

  test('verifyTwoFactorLoginCode succeeds against the persisted secret, fails for a wrong code', async () => {
    const userId = await seedUser('verify-login-code@example.com')
    const { secret } = generateTwoFactorSetup('verify-login-code@example.com', 'Status')
    const code = await generateTwoFactorToken(secret)
    await enableTwoFactor(userId, secret, code)

    // The next step's code: the setup code itself is consumed by enabling.
    const freshCode = await nextStepCode(secret)
    expect(await verifyTwoFactorLoginCode(userId, freshCode)).toBe(true)
    expect(await verifyTwoFactorLoginCode(userId, '000000')).toBe(false)
  })

  test('the code that enabled 2FA cannot be used again to log in', async () => {
    const userId = await seedUser('setup-replay@example.com')
    const { secret } = generateTwoFactorSetup('setup-replay@example.com', 'Status')
    const code = await generateTwoFactorToken(secret)

    expect(await enableTwoFactor(userId, secret, code)).toBe(true)
    expect(await verifyTwoFactorLoginCode(userId, code)).toBe(false)
  })

  test('a valid TOTP code cannot be replayed within its step (#1985)', async () => {
    const userId = await seedUser('replay-guard@example.com')
    const { secret } = generateTwoFactorSetup('replay-guard@example.com', 'Status')
    await enableTwoFactor(userId, secret, await generateTwoFactorToken(secret))

    const code = await nextStepCode(secret)
    // first use accepted; the consumed step is recorded
    expect(await verifyTwoFactorLoginCode(userId, code)).toBe(true)
    // same code, same ~30s step -> replay rejected (not a wrong-code lockout)
    expect(await verifyTwoFactorLoginCode(userId, code)).toBe(false)
  })

  test('codes sent at the same time count against one limit, the right one included', async () => {
    const { RateLimiter } = await import('../src/rate-limiter')
    RateLimiter.useMemoryStore()
    const userId = await seedUser('2fa-burst@example.com')
    const { secret } = await generateTwoFactorSetup('2fa-burst@example.com')
    await enableTwoFactor(userId, secret, await generateTwoFactorToken(secret))
    await db.updateTable('users').set({ two_factor_last_used_step: null } as never).where('id', '=', userId).execute()

    const right = await generateTwoFactorToken(secret)
    const wrong = Array.from({ length: 30 }, (_, i) => String(100_000 + i)).filter(code => code !== right)
    const answer = (code: string) => verifyTwoFactorLoginCode(userId, code).catch((error: { status?: number }) => error.status)
    const guesses = wrong.map(answer)
    // The attempts are counted before any of them is answered, so the right
    // code is refused as soon as the limit is taken, whoever finishes first.
    while (!await RateLimiter.isRateLimited(`2fa:${userId}`))
      await Bun.sleep(0)
    expect(await answer(right)).toBe(429)
    const answers = await Promise.all(guesses)
    expect(answers.filter(result => result === false)).toHaveLength(5)
    expect(answers.filter(result => result === 429)).toHaveLength(wrong.length - 5)
    RateLimiter.useMemoryStore()
  })

  test('a check the database could not finish does not count toward the lockout', async () => {
    const { RateLimiter } = await import('../src/rate-limiter')
    RateLimiter.useMemoryStore()
    const userId = await seedUser('2fa-outage@example.com')
    const { secret } = await generateTwoFactorSetup('2fa-outage@example.com')
    await enableTwoFactor(userId, secret, await generateTwoFactorToken(secret))
    const code = await nextStepCode(secret)

    await db.unsafe('ALTER TABLE users RENAME COLUMN two_factor_last_used_step TO hidden_step').execute()
    try {
      for (let attempt = 0; attempt < 6; attempt++)
        await expect(verifyTwoFactorLoginCode(userId, code)).rejects.toThrow(/two_factor_last_used_step/)
    }
    finally {
      await db.unsafe('ALTER TABLE users RENAME COLUMN hidden_step TO two_factor_last_used_step').execute()
    }
    expect(await verifyTwoFactorLoginCode(userId, code)).toBe(true)
  })

  test('a replayed valid code does not count toward the lockout', async () => {
    const { RateLimiter } = await import('../src/rate-limiter')
    RateLimiter.useMemoryStore()
    const userId = await seedUser('2fa-replays@example.com')
    const { secret } = await generateTwoFactorSetup('2fa-replays@example.com')
    const code = await generateTwoFactorToken(secret)
    await enableTwoFactor(userId, secret, code)
    for (let i = 0; i < 7; i++)
      expect(await verifyTwoFactorLoginCode(userId, code)).toBe(false)
    expect(await RateLimiter.isRateLimited(`2fa:${userId}`)).toBe(false)
  })

  test('verifyTwoFactorLoginCode is false when 2FA was never enabled', async () => {
    const userId = await seedUser('never-enabled@example.com')
    expect(await verifyTwoFactorLoginCode(userId, '123456')).toBe(false)
  })

  test('disableTwoFactor clears the secret and flag', async () => {
    const userId = await seedUser('disable@example.com')
    const { secret } = generateTwoFactorSetup('disable@example.com', 'Status')
    const code = await generateTwoFactorToken(secret)
    await enableTwoFactor(userId, secret, code)
    expect((await getTwoFactorState(userId)).enabled).toBe(true)

    await disableTwoFactor(userId)
    const state = await getTwoFactorState(userId)
    expect(state.enabled).toBe(false)
    expect(state.secret).toBeNull()
  })
})

describe('pending secret stash (bridges GenerateTwoFactorSecretAction -> EnableTwoFactorAction)', () => {
  test('a stashed secret consumes exactly once', async () => {
    const userId = await seedUser('pending-once@example.com')
    await stashPendingTwoFactorSecret(userId, 'SECRETVALUE1234')

    expect(await consumePendingTwoFactorSecret(userId)).toBe('SECRETVALUE1234')
    expect(await consumePendingTwoFactorSecret(userId)).toBeNull()
  })

  test('an expired pending secret is rejected', async () => {
    const userId = await seedUser('pending-expired@example.com')
    await stashPendingTwoFactorSecret(userId, 'SECRETVALUE1234', -1)

    expect(await consumePendingTwoFactorSecret(userId)).toBeNull()
  })

  test('stashing a new secret for the same user replaces the previous pending one', async () => {
    const userId = await seedUser('pending-replace@example.com')
    await stashPendingTwoFactorSecret(userId, 'FIRSTSECRET1234')
    await stashPendingTwoFactorSecret(userId, 'SECONDSECRET1234')

    expect(await consumePendingTwoFactorSecret(userId)).toBe('SECONDSECRET1234')
  })

  test('a user with no pending secret gets null', async () => {
    const userId = await seedUser('pending-none@example.com')
    expect(await consumePendingTwoFactorSecret(userId)).toBeNull()
  })
})

describe('login challenge (bridges LoginAction -> VerifyTwoFactorLoginAction)', () => {
  test('a fresh challenge consumes exactly once and returns the owning user id', async () => {
    const userId = await seedUser('challenge-once@example.com')
    const token = await createTwoFactorChallenge(userId)

    expect(await consumeTwoFactorChallenge(token)).toBe(userId)
    // Second consume of the same token: already deleted.
    expect(await consumeTwoFactorChallenge(token)).toBeNull()
  })

  test('an expired challenge is rejected even before being explicitly consumed', async () => {
    const userId = await seedUser('challenge-expired@example.com')
    const token = await createTwoFactorChallenge(userId, -1) // already-expired TTL

    expect(await consumeTwoFactorChallenge(token)).toBeNull()
  })

  test('creating a new challenge for the same user invalidates the previous one', async () => {
    const userId = await seedUser('challenge-replace@example.com')
    const first = await createTwoFactorChallenge(userId)
    const second = await createTwoFactorChallenge(userId)

    expect(await consumeTwoFactorChallenge(first)).toBeNull()
    expect(await consumeTwoFactorChallenge(second)).toBe(userId)
  })

  test('consuming an unknown token returns null', async () => {
    expect(await consumeTwoFactorChallenge('not-a-real-token')).toBeNull()
  })

  test('persists the remembered tier through the single-use challenge', async () => {
    const userId = await seedUser('challenge-remembered@example.com')
    const token = await createTwoFactorChallenge(userId, { remembered: true })

    const result = await withTwoFactorChallenge(token, async (claimedUserId, context) => ({
      userId: claimedUserId,
      remembered: context.remembered,
    }))

    expect(result).toEqual({ userId, remembered: true })
    expect(await withTwoFactorChallenge(token, async () => true)).toBeNull()
  })

  test('rejects tier tampering without consuming the original challenge', async () => {
    const userId = await seedUser('challenge-tier-tamper@example.com')
    const token = await createTwoFactorChallenge(userId, { remembered: true })
    const tampered = token.replace('remembered.', 'baseline.')

    expect(await withTwoFactorChallenge(tampered, async () => true)).toBeNull()
    expect(await withTwoFactorChallenge(token, async (_claimedUserId, context) => context.remembered)).toBe(true)
  })

  test('treats pre-policy challenge tokens as baseline sessions during rolling upgrades', async () => {
    const userId = await seedUser('challenge-legacy-tier@example.com')
    const token = 'a'.repeat(64)
    await db.insertInto('two_factor_challenges').values({
      id: token,
      user_id: userId,
      expires_at: sqlDateTime(new Date(Date.now() + 60_000)),
    }).execute()

    expect(await withTwoFactorChallenge(token, async (_claimedUserId, context) => context.remembered)).toBe(false)
  })
})
