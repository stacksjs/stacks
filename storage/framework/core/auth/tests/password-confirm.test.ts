import { afterEach, describe, expect, test } from 'bun:test'
import { makeHash } from '@stacksjs/security'
import {
  clearPasswordConfirmation,
  confirmPassword,
  createPasswordConfirmMiddleware,
  DEFAULT_PASSWORD_CONFIRM_TIMEOUT_SECONDS,
  getPasswordConfirmedAt,
  hasConfirmedPassword,
  resetPasswordConfirmationStore,
} from '../src/password-confirm'

afterEach(() => {
  resetPasswordConfirmationStore()
})

describe('password confirmation', () => {
  test('confirmPassword verifies password, records timestamp, and returns true', async () => {
    const hash = await makeHash('super-secret-123')
    const user = { id: 42, password: hash }
    const now = 1_700_000_000_000

    expect(await hasConfirmedPassword(42, undefined, { now: () => now })).toBe(false)
    expect(await confirmPassword(user, 'wrong-password', { now: () => now })).toBe(false)
    expect(await hasConfirmedPassword(42, undefined, { now: () => now })).toBe(false)

    expect(await confirmPassword(user, 'super-secret-123', { now: () => now })).toBe(true)
    expect(await getPasswordConfirmedAt(42)).toBe(now)
    expect(await hasConfirmedPassword(42, undefined, { now: () => now + 1000 })).toBe(true)
  })

  test('hasConfirmedPassword expires after timeoutSeconds (default 10800s / 3 hours)', async () => {
    const hash = await makeHash('pass-1234')
    const start = 1_700_000_000_000

    await confirmPassword({ id: 'sess-abc', password: hash }, 'pass-1234', { now: () => start })

    // Just before 3h window ends -> valid
    expect(
      await hasConfirmedPassword('sess-abc', DEFAULT_PASSWORD_CONFIRM_TIMEOUT_SECONDS, {
        now: () => start + (DEFAULT_PASSWORD_CONFIRM_TIMEOUT_SECONDS - 1) * 1000,
      }),
    ).toBe(true)

    // After 3h window -> expired
    expect(
      await hasConfirmedPassword('sess-abc', DEFAULT_PASSWORD_CONFIRM_TIMEOUT_SECONDS, {
        now: () => start + (DEFAULT_PASSWORD_CONFIRM_TIMEOUT_SECONDS + 1) * 1000,
      }),
    ).toBe(false)
  })

  test('clearPasswordConfirmation removes stored confirmation', async () => {
    const hash = await makeHash('my-password')
    await confirmPassword({ id: 7, password: hash }, 'my-password')
    expect(await hasConfirmedPassword(7)).toBe(true)

    await clearPasswordConfirmation(7)
    expect(await hasConfirmedPassword(7)).toBe(false)
    expect(await getPasswordConfirmedAt(7)).toBeNull()
  })

  test('confirmPassword supports explicit session key and custom store', async () => {
    const backing = new Map<string, number>()
    const customStore = {
      get: (k: string) => backing.get(k) ?? null,
      set: (k: string, ts: number) => { backing.set(k, ts) },
      delete: (k: string) => { backing.delete(k) },
    }
    const hash = await makeHash('custom-pass')
    const ok = await confirmPassword({ id: 1, password: hash }, 'custom-pass', {
      key: 'session-xyz',
      store: customStore,
    })

    expect(ok).toBe(true)
    expect(backing.has('session-xyz')).toBe(true)
    expect(await hasConfirmedPassword('session-xyz', 60, { store: customStore })).toBe(true)
    expect(await hasConfirmedPassword(1, 60, { store: customStore })).toBe(false)
  })

  test('confirmPassword returns false cleanly for null user or missing password hash', async () => {
    expect(await confirmPassword(null, 'anything')).toBe(false)
    expect(await confirmPassword({ id: 5, password: null }, 'anything')).toBe(false)
  })
})

describe('createPasswordConfirmMiddleware', () => {
  test('returns 423 Locked JSON for API/JSON requests when not confirmed', async () => {
    const middleware = createPasswordConfirmMiddleware({
      resolveKey: () => 'user-10',
    })

    const apiReq = new Request('https://app.example.com/settings/billing', {
      headers: { Accept: 'application/json' },
    })

    const res = await middleware(apiReq, () => new Response('secret'))
    expect(res.status).toBe(423)
    expect(await res.json()).toEqual({ message: 'Password confirmation required.' })

    // Also treats /api/* pathnames as API requests even without Accept header
    const apiPathReq = new Request('https://app.example.com/api/account/delete', { method: 'POST' })
    const apiPathRes = await middleware(apiPathReq, () => new Response('deleted'))
    expect(apiPathRes.status).toBe(423)
  })

  test('redirects HTML requests to redirectTo (default /confirm-password) when not confirmed', async () => {
    const defaultMw = createPasswordConfirmMiddleware({
      resolveKey: () => 'user-11',
    })

    const htmlReq = new Request('https://app.example.com/billing/cancel', {
      headers: { Accept: 'text/html,application/xhtml+xml' },
    })

    const res = await defaultMw(htmlReq, () => new Response('billing'))
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/confirm-password?redirect=%2Fbilling%2Fcancel')

    const customMw = createPasswordConfirmMiddleware({
      redirectTo: '/auth/verify-password',
      resolveKey: () => 'user-11',
    })
    const res2 = await customMw(htmlReq, () => new Response('billing'))
    expect(res2.status).toBe(302)
    expect(res2.headers.get('location')).toBe('/auth/verify-password?redirect=%2Fbilling%2Fcancel')
  })

  test('allows request through when password was confirmed within timeout, then blocks after expiry', async () => {
    let clock = 1_700_000_000_000
    const hash = await makeHash('verified-pass')
    await confirmPassword({ id: 99, password: hash }, 'verified-pass', { now: () => clock })

    const middleware = createPasswordConfirmMiddleware({
      timeoutSeconds: 300,
      resolveKey: () => 99,
      now: () => clock,
    })

    const req = new Request('https://app.example.com/api/security/keys', {
      headers: { Accept: 'application/json' },
    })

    const allowed = await middleware(req, () => Response.json({ ok: true }))
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toEqual({ ok: true })

    // Advance past 300s window
    clock += 301_000
    const blocked = await middleware(req, () => Response.json({ ok: true }))
    expect(blocked.status).toBe(423)
  })
})
