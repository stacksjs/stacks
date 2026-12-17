import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { acquireDbConfigLock, closeDatabaseConnection, db, ensureDatabaseConfigLoaded, initializeDbConfig } from '@stacksjs/database/runtime'
import { pruneExpiredAuthArtifacts } from '../src/auth-pruning'
import { twoFactorQrDataUri } from '../src/authenticator'
import { createBqbRbacStore } from '../src/rbac-store-bqb'
import { generateTwoFactorSetup } from '../src/two-factor'

// Pruning deletes every expired record. Give this suite its own database,
// independent of any connection or file left by an earlier auth fixture.
let releaseConfig: (() => void) | undefined
beforeAll(async () => {
  releaseConfig = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
  initializeDbConfig({
    app: { env: 'test' },
    database: { default: 'sqlite', connections: { sqlite: { database: ':memory:' } } },
  })
})

afterAll(async () => {
  try {
    await closeDatabaseConnection()
  }
  finally {
    releaseConfig?.()
  }
})

describe('twoFactorQrDataUri & generateTwoFactorSetup', () => {
  test('returns a valid base64 SVG data URI alongside raw SVG', () => {
    const setup = generateTwoFactorSetup('alice@example.com', 'StacksApp')
    expect(setup.qr).toStartWith('<svg')
    expect(setup.qrDataUri).toStartWith('data:image/svg+xml;base64,')

    const decoded = Buffer.from(setup.qrDataUri.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8')
    expect(decoded).toBe(setup.qr)
    expect(decoded).toStartWith('<svg')
    expect(decoded).toEndWith('</svg>')

    // Also accepts a raw otpauth:// URI directly
    const fromUri = twoFactorQrDataUri(setup.uri)
    expect(fromUri).toStartWith('data:image/svg+xml;base64,')
  })
})

describe('pruneExpiredAuthArtifacts', () => {
  const now = new Date('2026-06-15T12:00:00.000Z')
  const stamp = Date.now()
  const resetExpiredIso = `prune-iso-${stamp}@example.test`
  const resetExpiredSpace = `prune-space-${stamp}@example.test`
  const resetActive = `prune-active-${stamp}@example.test`
  const challengeExpired = `chal-exp-${stamp}`
  const challengeActive = `chal-act-${stamp}`
  const connectExpired = `hq-exp-${stamp}`
  const connectActive = `hq-act-${stamp}`

  beforeAll(async () => {
    await db.unsafe(`CREATE TABLE IF NOT EXISTS password_resets (email TEXT, token TEXT, created_at TEXT)`)
    await db.unsafe(`CREATE TABLE IF NOT EXISTS two_factor_challenges (id TEXT PRIMARY KEY, user_id INTEGER, expires_at TEXT)`)
    await db.unsafe(`CREATE TABLE IF NOT EXISTS hq_connect_codes (code_hash TEXT PRIMARY KEY, app TEXT, status TEXT, sealed_grant TEXT, expires_at BIGINT)`)

    // Insert both ISO 'T' format and space-separated SQLite timestamps to verify
    // SQLite datetime() normalization handles both formats without ASCII drift.
    await db.unsafe(
      `INSERT INTO password_resets (email, token, created_at) VALUES (?, ?, ?), (?, ?, ?), (?, ?, ?)`,
      [
        resetExpiredIso,
        'tok1',
        '2026-06-15T10:00:00.000',
        resetExpiredSpace,
        'tok2',
        '2026-06-15 10:30:00',
        resetActive,
        'tok3',
        '2026-06-15T11:45:00.000',
      ],
    )
    await db.unsafe(
      `INSERT INTO two_factor_challenges (id, user_id, expires_at) VALUES (?, 1, ?), (?, 1, ?)`,
      [
        challengeExpired,
        '2026-06-15T11:55:00.000',
        challengeActive,
        '2026-06-15T12:05:00.000',
      ],
    )
    await db.unsafe(
      `INSERT INTO hq_connect_codes (code_hash, app, status, sealed_grant, expires_at) VALUES (?, 'a', 'pending', NULL, ?), (?, 'b', 'pending', NULL, ?)`,
      [
        connectExpired,
        now.getTime() - 10_000,
        connectActive,
        now.getTime() + 60_000,
      ],
    )
  })

  test('prunes expired rows in both T and space timestamp formats while keeping active rows', async () => {
    const result = await pruneExpiredAuthArtifacts({ now, passwordResetTtlMinutes: 60 })
    expect(result.passwordResets).toBe(2)
    expect(result.twoFactorChallenges).toBe(1)
    expect(result.hqConnectCodes).toBe(1)

    const remainingResets = await db.unsafe(
      `SELECT email FROM password_resets WHERE email IN (?, ?, ?)`,
      [resetExpiredIso, resetExpiredSpace, resetActive],
    ) as Array<{ email: string }>
    expect(remainingResets.map(r => r.email)).toEqual([resetActive])

    const remainingChallenges = await db.unsafe(
      `SELECT id FROM two_factor_challenges WHERE id IN (?, ?)`,
      [challengeExpired, challengeActive],
    ) as Array<{ id: string }>
    expect(remainingChallenges.map(r => r.id)).toEqual([challengeActive])

    const remainingCodes = await db.unsafe(
      `SELECT code_hash FROM hq_connect_codes WHERE code_hash IN (?, ?)`,
      [connectExpired, connectActive],
    ) as Array<{ code_hash: string }>
    expect(remainingCodes.map(r => r.code_hash)).toEqual([connectActive])
  })
})

describe('createBqbRbacStore missing-table resilience', () => {
  test('returns empty roles and permissions instead of throwing when tables are absent', async () => {
    const store = createBqbRbacStore()
    const roles = await store.getUserRoles(999_999_991)
    expect(roles).toEqual([])
    const perms = await store.getUserPermissions!(999_999_991)
    expect(perms).toEqual([])
  })
})
