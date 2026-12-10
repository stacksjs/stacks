/**
 * stacksjs/status#1 — LoginAction/RegisterAction/AuthUserAction respond via
 * `response.json({...})`, which serializes flat (no `{ data: ... }`
 * envelope). useAuth() previously read `data.data.token` /
 * `data.user` for the /me response, which meant every successful login or
 * register through the default dashboard silently stored `token.value =
 * undefined`. These tests pin the composable to the actual flat wire shape.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { useAuth } from '../src/composables/useAuth'

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('useAuth response envelope', () => {
  let originalFetch: typeof fetch

  beforeEach(() => {
    originalFetch = globalThis.fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('login() accepts the flat LoginAction payload and relies on the cookie', async () => {
    globalThis.fetch = (async () => jsonResponse({
      access_token: 'access-abc',
      refresh_token: 'refresh-abc',
      token_type: 'Bearer',
      expires_in: 3600,
      token: 'access-abc',
      user: { id: 1, email: 'a@example.com', name: 'A' },
    })) as typeof fetch

    const { login, token } = useAuth()
    const result = await login({ email: 'a@example.com', password: 'secretpw' })

    expect(result && 'errors' in result).toBe(false)
    expect(result).toMatchObject({ token: 'access-abc' })
    expect(token.value).toBe('')
  })

  it('register() accepts the flat RegisterAction payload and relies on the cookie', async () => {
    globalThis.fetch = (async () => jsonResponse({
      token: 'register-token',
      user: { id: 2, email: 'c@example.com', name: 'C' },
    })) as typeof fetch

    const { register, token } = useAuth()
    const result = await register({ email: 'c@example.com', password: 'secretpw', name: 'C' } as any)

    expect(result && 'errors' in result).toBe(false)
    expect(result).toMatchObject({ token: 'register-token' })
    expect(token.value).toBe('')
  })

  it('fetchAuthUser() reads the flat user object AuthUserAction actually returns', async () => {
    globalThis.fetch = (async () => jsonResponse({ id: 3, email: 'e@example.com', name: 'E' })) as typeof fetch

    const { fetchAuthUser, user } = useAuth()
    const result = await fetchAuthUser()

    expect(result).toEqual({ id: 3, email: 'e@example.com', name: 'E' })
    expect(user.value).toEqual({ id: 3, email: 'e@example.com', name: 'E' })
  })

  it('fetchAuthUser() verifies changed permissions instead of accepting a saved admin identity', async () => {
    const fresh = { id: 3, email: 'e@example.com', name: 'E', role: 'coach' }
    globalThis.fetch = (async (input, init) => {
      expect(input.toString()).toContain('/me')
      return jsonResponse(init?.cache === 'no-store' ? fresh : { ...fresh, role: 'admin' })
    }) as typeof fetch

    const { fetchAuthUser, user } = useAuth()
    expect(await fetchAuthUser()).toEqual(fresh)
    expect(user.value).toEqual(fresh)
  })

  it('the default identity action prevents offline storage of roles', async () => {
    const action = (await import('../../../defaults/app/Actions/Auth/AuthUserAction')).default
    const result = await action.handle({ user: async () => ({ id: 3, role: 'coach' }) } as any)
    expect(result.headers.get('Cache-Control')).toBe('private, no-store')
    expect(await result.json()).toEqual({ id: 3, role: 'coach' })
  })
})

// `storage/framework/defaults/functions/auth.ts` is userland-copied into
// every generated app (same reasoning as
// core/auth/tests/two-factor-login-wiring.test.ts), so it's checked as a
// source pattern here rather than live-imported.
describe('defaults/functions/auth.ts stays off the `.data.` envelope', () => {
  const DEFAULTS_ROOT = resolve(__dirname, '../../../defaults')

  it('reads token/user fields flat, not through a `.data` wrapper', () => {
    const source = readFileSync(resolve(DEFAULTS_ROOT, 'functions/auth.ts'), 'utf-8')

    expect(source).not.toMatch(/\.data\.token/)
    expect(source).toMatch(/usesBrowserBearer\(authBaseUrl\(\)\) \? data\.token : ''/)

    // `/me` answers with the user itself. A guard that drops a stale answer may
    // sit between the read and the store, so check what is stored rather than
    // which line stores it: the first write after the read is the whole body.
    const afterRead = source.split('const data = await response.json() as MeResponse')[1]
    expect(afterRead).toBeDefined()
    expect(afterRead!.match(/user\.value = .*/)?.[0]).toBe('user.value = data')
  })

  it('does not require JavaScript token storage for cookie-backed identity or logout', () => {
    const source = readFileSync(resolve(DEFAULTS_ROOT, 'functions/auth.ts'), 'utf-8')

    expect(source).not.toMatch(/if \(!token\.value\) \{\s*isAuthenticated\.value = false/)
    expect(source).not.toMatch(/if \(token\.value\) \{\s*await fetch\(`\$\{baseUrl\}\/logout`/)
  })

  it('dashboard.ts types declare the flat shape LoginAction/RegisterAction/AuthUserAction return', () => {
    const source = readFileSync(resolve(DEFAULTS_ROOT, 'types/dashboard.ts'), 'utf-8')

    expect(source).not.toMatch(/export type MeResponse = \{[^}]*data/)
    expect(source).toMatch(/export type MeResponse = UserData/)
    expect(source).not.toMatch(/export interface RegisterResponse \{\s*data:/)
  })
})
