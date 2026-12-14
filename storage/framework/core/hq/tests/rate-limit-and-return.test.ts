import { describe, expect, it } from 'bun:test'
import { connectCodesAddFailedAttemptsMigrationSql } from '../src/connect-codes'
import { safeReturnPath, withReturnPath } from '../src/connect-return'
import { createMemoryRateLimiter } from '../src/rate-limit'

describe('@stacksjs/hq upstream additions', () => {
  it('bounds memory under active-key floods by evicting oldest keys', () => {
    let now = 1_000
    const limiter = createMemoryRateLimiter({ maxKeys: 3, now: () => now })
    expect(limiter.check('k1', 5, 60_000).ok).toBe(true)
    expect(limiter.check('k2', 5, 60_000).ok).toBe(true)
    expect(limiter.check('k3', 5, 60_000).ok).toBe(true)
    expect(limiter.size()).toBe(3)
    expect(limiter.check('k4', 5, 60_000).ok).toBe(true)
    expect(limiter.size()).toBe(3)

    now += 120_000
    expect(limiter.check('k5', 1, 60_000).ok).toBe(true)
    expect(limiter.check('k5', 1, 60_000).ok).toBe(false)
  })

  it('validates allowlisted relative return paths without open redirects', () => {
    const allowed = [/^\/cli\/connect\?code=[\w-]{16,128}$/, /^\/invite\?token=[a-f0-9]{16,128}$/i]
    expect(safeReturnPath('/invite?token=0123456789abcdef0123456789abcdef', allowed))
      .toBe('/invite?token=0123456789abcdef0123456789abcdef')
    expect(safeReturnPath('//evil.example/invite?token=0123456789abcdef', allowed)).toBe('')
    expect(safeReturnPath('https://evil.example/invite?token=0123456789abcdef', allowed)).toBe('')
    expect(withReturnPath('/login', '/invite?token=0123456789abcdef0123456789abcdef', allowed))
      .toBe('/login?next=%2Finvite%3Ftoken%3D0123456789abcdef0123456789abcdef')
  })

  it('emits idempotent failed_attempts migration SQL', () => {
    expect(connectCodesAddFailedAttemptsMigrationSql())
      .toBe('ALTER TABLE hq_connect_codes ADD COLUMN IF NOT EXISTS failed_attempts INTEGER NOT NULL DEFAULT 0;')
  })
})
