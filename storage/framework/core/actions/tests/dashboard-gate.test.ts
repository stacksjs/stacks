// The gate that decides who sees a staff dashboard page in production.
//
// The dev dashboard runs `auth: false` because it serves one developer on
// localhost. Deploying that unchanged publishes every staff page — for the app
// this was built for, that is student and family records. So these tests are
// written as the questions an attacker would ask, and the default answer to
// every one of them has to be "no".

import { describe, expect, test } from 'bun:test'
import { decideDashboardAccess, isAssetPath, isDelegatedRequest } from '../src/serve/dashboard-gate'

/** A validator that accepts exactly one token and nothing else. */
const onlyValid = async (token: string) => (token === 'valid-token' ? { id: 1 } : undefined)

function get(pathname: string, token?: string) {
  return { method: 'GET', pathname, token }
}

describe('deny by default', () => {
  test('refuses a dashboard page with no session', async () => {
    const decision = await decideDashboardAccess(get('/messages'), onlyValid)
    expect(decision).toEqual({ allow: false, reason: 'no-session' })
  })

  test('refuses a page a developer forgot to declare auth on', async () => {
    // The real failure mode: stx page middleware is opt-in, and zero of the
    // eleven pages in the app declared it. An unknown path must still be shut.
    for (const page of ['/events', '/gala', '/reports', '/families/2031/records', '/some-page-added-tomorrow'])
      expect((await decideDashboardAccess(get(page), onlyValid)).allow).toBe(false)
  })

  test('refuses a forged token', async () => {
    const decision = await decideDashboardAccess(get('/messages', 'forged'), onlyValid)
    expect(decision).toEqual({ allow: false, reason: 'invalid-session' })
  })

  test('refuses when the validator throws, without calling the session invalid', async () => {
    // Failing open here would turn a crash into an access grant. But a lookup
    // that throws has not found the token invalid: the database was locked or
    // restarting, and the visitor may well be signed in. So the server answers
    // 503 for this one, not the sign-in page.
    const failure = new Error('database is locked')
    const explodes = async () => { throw failure }
    const decision = await decideDashboardAccess(get('/messages', 'valid-token'), explodes)
    expect(decision).toEqual({ allow: false, reason: 'unchecked', error: failure })
  })

  test('a role check that cannot be read refuses as unchecked, not forbidden', async () => {
    const failure = new Error('database is locked')
    const decision = await decideDashboardAccess(get('/messages', 'valid-token'), onlyValid, { authorize: async () => { throw failure } })
    expect(decision).toEqual({ allow: false, reason: 'unchecked', error: failure })
  })

  test('refuses an empty token', async () => {
    expect((await decideDashboardAccess(get('/messages', ''), onlyValid)).allow).toBe(false)
  })

  test('admits a valid session', async () => {
    const decision = await decideDashboardAccess(get('/messages', 'valid-token'), onlyValid)
    expect(decision).toEqual({ allow: true, reason: 'authenticated' })
  })
})

describe('the allowlist', () => {
  test('lets a signed-out visitor reach the sign-in page', async () => {
    expect((await decideDashboardAccess(get('/login'), onlyValid)).reason).toBe('public-page')
  })

  test('lets a signed-out visitor request a reset and open the mailed dashboard route', async () => {
    for (const path of ['/forgot-password', '/password/reset/a-reset-token', '/password/reset/a-reset-token/'])
      expect(await decideDashboardAccess(get(path), onlyValid)).toEqual({ allow: true, reason: 'public-page' })

    for (const path of ['/', '/password/reset', '/password/reset/token/staff', '/password/reset/%2e%2e/reports'])
      expect((await decideDashboardAccess(get(path), onlyValid)).allow).toBe(false)
  })

  test('lets signed-out operators open the setup form without exposing adjacent pages', async () => {
    const validate = async () => null
    const decision = (pathname: string) => decideDashboardAccess({ method: 'GET', pathname, token: undefined }, validate)
    expect(await decision('/setup')).toEqual({ allow: true, reason: 'public-page' })
    expect(await decision('/setup/')).toEqual({ allow: true, reason: 'public-page' })
    expect(await decision('/setup/settings')).toEqual({ allow: false, reason: 'no-session' })
  })

  test('only makes the registration page public with self-registration enabled', async () => {
    for (const options of [{}, { selfRegistration: false }])
      expect(await decideDashboardAccess(get('/register'), onlyValid, options)).toEqual({ allow: false, reason: 'no-session' })

    const options = { selfRegistration: true }
    expect(await decideDashboardAccess(get('/register'), onlyValid, options)).toEqual({ allow: true, reason: 'public-page' })
    expect(await decideDashboardAccess(get('/'), onlyValid, options)).toEqual({ allow: false, reason: 'no-session' })
  })

  test('is not widened by a trailing slash', async () => {
    expect((await decideDashboardAccess(get('/login/'), onlyValid)).allow).toBe(true)
  })

  test('cannot be reached by dressing a gated path up as a public one', async () => {
    // Prefix and suffix tricks against the allowlist.
    for (const path of ['/login/../messages', '/messages/login', '/loginx', '/login-secrets'])
      expect((await decideDashboardAccess(get(path), onlyValid)).allow).toBe(false)
  })

  test('is replaceable, and replacing it does not add anything', async () => {
    const options = { publicPaths: ['/signin'] }
    expect((await decideDashboardAccess(get('/signin'), onlyValid, options)).allow).toBe(true)
    expect((await decideDashboardAccess(get('/login'), onlyValid, options)).allow).toBe(false)
  })
})

describe('assets', () => {
  test('render for a signed-out visitor, so the sign-in page works', async () => {
    for (const asset of ['/_stx/router.js', '/favicon.ico', '/assets/app.css', '/img/logo.svg'])
      expect((await decideDashboardAccess(get(asset), onlyValid)).reason).toBe('asset')
  })

  test('a page is not an asset just because a segment above it has a dot', async () => {
    // Only the LAST segment decides, or `/v1.2/families` would read as a file
    // and skip the gate entirely.
    expect(isAssetPath('/v1.2/families')).toBe(false)
    expect((await decideDashboardAccess(get('/v1.2/families'), onlyValid)).allow).toBe(false)
  })

  test('an extensionless path is never an asset', () => {
    expect(isAssetPath('/messages')).toBe(false)
    expect(isAssetPath('/')).toBe(false)
  })

  test('dotted dynamic routes, data files (.json/.xml/.txt), page templates, and encoded traversal paths are NOT public assets', async () => {
    for (const path of [
      '/users/jane.doe',
      '/releases/v1.2',
      '/messages/report.stx',
      '/secret.html',
      '/export.json',
      '/sitemap.xml',
      '/notes.txt',
      '/_stx/../messages',
      '/_stx/%2e%2e/messages',
      '/assets/../secret.css',
      '/assets/%2e%2e/secret.css',
      '/login/%2e%2e/messages',
      '/assets\\..\\secret.css',
    ]) {
      expect(isAssetPath(path)).toBe(false)
      expect((await decideDashboardAccess(get(path), onlyValid)).allow).toBe(false)
    }
  })

  test('enforces authorize callback and rejects non-admin signed-in users with forbidden', async () => {
    const denied = await decideDashboardAccess(get('/messages', 'valid-token'), onlyValid, {
      authorize: async () => false,
    })
    expect(denied).toEqual({ allow: false, reason: 'forbidden' })

    const allowed = await decideDashboardAccess(get('/messages', 'valid-token'), onlyValid, {
      authorize: async () => true,
    })
    expect(allowed).toEqual({ allow: true, reason: 'authenticated' })
  })
})

describe('a second factor to enroll (stacksjs/stacks#3601)', () => {
  /** User 1 must enroll a second factor; anyone else has one or need not. */
  const pending = async (user: unknown) => (user as { id: number }).id === 1
  const otherValid = async (token: string) => (token === 'other-token' ? { id: 2 } : undefined)

  test('sends a signed-in user who must enroll to enrollment, from every other page', async () => {
    for (const path of ['/', '/messages', '/models/users', '/login-history'])
      expect(await decideDashboardAccess(get(path, 'valid-token'), onlyValid, { enrollmentPending: pending })).toEqual({ allow: false, reason: 'mfa-enrollment' })
  })

  test('lets that user see the enrollment page, with or without a trailing slash', async () => {
    for (const path of ['/two-factor/setup', '/two-factor/setup/'])
      expect(await decideDashboardAccess(get(path, 'valid-token'), onlyValid, { enrollmentPending: pending })).toEqual({ allow: true, reason: 'authenticated' })
    expect(await decideDashboardAccess(get('/enroll', 'valid-token'), onlyValid, { enrollmentPending: pending, enrollPath: '/enroll' })).toEqual({ allow: true, reason: 'authenticated' })
  })

  test('changes nothing for anyone else', async () => {
    expect(await decideDashboardAccess(get('/messages', 'other-token'), otherValid, { enrollmentPending: pending })).toEqual({ allow: true, reason: 'authenticated' })
    // Signed out is still signed out, on the enrollment page too.
    expect(await decideDashboardAccess(get('/two-factor/setup'), onlyValid, { enrollmentPending: pending })).toEqual({ allow: false, reason: 'no-session' })
    expect(await decideDashboardAccess(get('/two-factor/setup', 'forged'), onlyValid, { enrollmentPending: pending })).toEqual({ allow: false, reason: 'invalid-session' })
  })

  test('asks after the staff role, so a user who is not staff is refused either way', async () => {
    expect(await decideDashboardAccess(get('/messages', 'valid-token'), onlyValid, { authorize: async () => false, enrollmentPending: pending })).toEqual({ allow: false, reason: 'forbidden' })
  })

  test('a requirement that cannot be read fails the request, not the session', async () => {
    const broken = async () => { throw new Error('auth.mfa.required must be true, false or { roles: [...] }') }
    await expect(decideDashboardAccess(get('/messages', 'valid-token'), onlyValid, { enrollmentPending: broken })).rejects.toThrow(/auth\.mfa\.required/)
  })
})

describe('a password to change', () => {
  const pending = async () => true

  test('sends the user to the change page from every other page, and lets them see that one', async () => {
    for (const path of ['/', '/messages', '/two-factor/setup'])
      expect(await decideDashboardAccess(get(path, 'valid-token'), onlyValid, { passwordChangePending: pending })).toEqual({ allow: false, reason: 'password-change' })
    for (const path of ['/password/change', '/password/change/'])
      expect(await decideDashboardAccess(get(path, 'valid-token'), onlyValid, { passwordChangePending: pending, enrollmentPending: pending })).toEqual({ allow: true, reason: 'authenticated' })
  })

  test('comes before a second factor, and changes nothing for anyone else', async () => {
    expect(await decideDashboardAccess(get('/', 'valid-token'), onlyValid, { passwordChangePending: pending, enrollmentPending: pending })).toEqual({ allow: false, reason: 'password-change' })
    expect(await decideDashboardAccess(get('/', 'valid-token'), onlyValid, { passwordChangePending: async () => false, enrollmentPending: pending })).toEqual({ allow: false, reason: 'mfa-enrollment' })
    expect(await decideDashboardAccess(get('/', 'valid-token'), onlyValid, { passwordChangePending: async () => false })).toEqual({ allow: true, reason: 'authenticated' })
    expect(await decideDashboardAccess(get('/password/change'), onlyValid, { passwordChangePending: pending })).toEqual({ allow: false, reason: 'no-session' })
  })
})

describe('what the router owns', () => {
  test('API paths pass through to be authenticated there', async () => {
    // These return 401 on their own terms; gating them here would either
    // double-gate or, worse, redirect a JSON call to an HTML login page.
    expect((await decideDashboardAccess(get('/api/campushq/messages'), onlyValid)).reason).toBe('delegated')
  })

  test('a path merely starting with the letters api is NOT delegated', async () => {
    expect((await decideDashboardAccess(get('/apiary'), onlyValid)).allow).toBe(false)
  })

  test('only forwards dashboard registration submissions when self-registration is enabled', async () => {
    const request = { method: 'POST', pathname: '/register/', token: undefined }
    expect(await decideDashboardAccess(request, onlyValid)).toEqual({ allow: false, reason: 'registration-disabled' })
    expect(await decideDashboardAccess(request, onlyValid, { selfRegistration: true })).toEqual({ allow: true, reason: 'delegated' })
  })

  test('sign-in can be posted while signed out', async () => {
    expect(isDelegatedRequest('POST', '/login')).toBe(true)
  })

  test('a mutating verb never renders a page, so it belongs to the router', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
      expect(isDelegatedRequest(method, '/messages')).toBe(true)
  })

  test('HEAD is gated exactly like GET', async () => {
    // HEAD leaks existence and headers if it skips the gate.
    expect(isDelegatedRequest('HEAD', '/messages')).toBe(false)
    expect((await decideDashboardAccess({ method: 'HEAD', pathname: '/messages', token: undefined }, onlyValid)).allow).toBe(false)
  })
})
