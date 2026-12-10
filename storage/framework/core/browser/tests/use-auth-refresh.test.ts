/**
 * stacksjs/stacks#2235 — the framework issues an access/refresh pair on login
 * and ships `RefreshTokenAction` to exchange them, but the browser never used
 * it. `useAuth()` stored only the access token and cleared the session on any
 * non-ok response, so every app on the default composable had sessions that
 * ended when the access token expired — one hour, per `config.auth.tokenExpiry`.
 * `refresh_token` appeared exactly once in the whole client surface: as a field
 * on a TypeScript interface nothing read.
 *
 * `fetch` and `localStorage` are stubbed so this runs headless.
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'

// An instrumented Storage implementation to catch accidental writes.

const store = new Map<string, string>()
const REAL_GLOBALS = {
  document: (globalThis as any).document,
  location: (globalThis as any).location,
  localStorage: (globalThis as any).localStorage,
  sessionStorage: (globalThis as any).sessionStorage,
  window: (globalThis as any).window,
  __STACKS_CONFIG__: (globalThis as any).__STACKS_CONFIG__,
}
const sessionStore = new Map<string, string>()
function mockStorage(values: Map<string, string>) {
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, String(value)) },
    removeItem: (key: string) => { values.delete(key) },
    clear: () => values.clear(),
  }
}
;(globalThis as any).localStorage = mockStorage(store)
;(globalThis as any).sessionStorage = mockStorage(sessionStore)
;(globalThis as any).window = globalThis
;(globalThis as any).__STACKS_CONFIG__ = { API_URL: 'https://api.test', AUTH_BEARER: true }
;(globalThis as any).document = { cookie: 'X-CSRF-Token=csrf-proof' }
;(globalThis as any).location = { origin: 'https://api.test' }

/*
 * Put every global back.
 *
 * Avoid leaving browser shims behind for other suites (stacksjs/stacks#2413).
 */
afterAll(() => {
  for (const [key, value] of Object.entries(REAL_GLOBALS)) {
    if (value === undefined)
      delete (globalThis as any)[key]
    else
      (globalThis as any)[key] = value
  }
})

type Credential = 'token' | 'refresh_token'
const inputCredentials = new Map<Credential, string>()
let currentAuth: ReturnType<typeof import('../src/composables/useAuth').useAuth>

function seed(key: Credential, value: string): void {
  inputCredentials.set(key, value)
}

function credential(key: Credential): string {
  return (key === 'token' ? currentAuth.token.value : currentAuth.refreshToken.value) ?? ''
}

function requestHeader(call: Call, name: string): string | null {
  return new Headers(call.init.headers).get(name)
}

const realFetch = globalThis.fetch

interface Call { url: string, init: RequestInit }
let calls: Call[] = []
/** Queue of responders, consumed in order; the last one repeats. */
let responders: Array<(call: Call) => Response | Promise<Response>> = []

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

beforeEach(() => {
  store.clear()
  sessionStore.clear()
  inputCredentials.clear()
  ;(globalThis as any).__STACKS_CONFIG__ = { API_URL: 'https://api.test', AUTH_BEARER: true }
  calls = []
  responders = []
  ;(globalThis as any).fetch = async (url: string, init: RequestInit = {}) => {
    const call = { url: String(url), init }
    calls.push(call)
    const responder = responders.length > 1 ? responders.shift()! : responders[0]
    if (!responder) return json({}, 200)
    return await responder(call)
  }
})

afterEach(() => {
  ;(globalThis as any).fetch = realFetch
})

const load = async () => {
  // Fresh module per test: the composable holds singleton state at module
  // scope, which is the point of the single-flight guard.
  const mod = await import(`../src/composables/useAuth?t=${Math.random()}`)
  const loaded = mod as typeof import('../src/composables/useAuth')
  currentAuth = loaded.useAuth()
  currentAuth.token.value = inputCredentials.get('token') ?? ''
  currentAuth.refreshToken.value = inputCredentials.get('refresh_token') ?? ''
  return loaded
}

describe('useAuth refresh cycle (#2235)', () => {
  test('first-party sign-in ignores and removes stored secrets and uses the cookie on subsequent calls', async () => {
    globalThis.__STACKS_CONFIG__ = { API_URL: 'https://api.test' }
    for (const storage of [store, sessionStore]) {
      storage.set('token', 'old-access')
      storage.set('refresh_token', 'old-refresh')
      storage.set('auth_token', 'old-builder-token')
    }
    const { useAuth } = await load()
    responders = [
      () => json({ token: 'access', refresh_token: 'refresh', user: { id: 1 } }),
      () => json({ id: 1, email: 'a@b.co' }),
      () => json({ ok: true }),
    ]

    const auth = useAuth()
    expect(await auth.login({ email: 'a@b.co', password: 'pw' })).toMatchObject({ token: 'access' })
    expect(auth.getToken()).toBe('')
    expect(auth.user.value?.id).toBe(1)
    expect((await auth.authFetch('/api/sites', { method: 'POST' })).ok).toBe(true)
    expect(requestHeader(calls[1]!, 'Authorization')).toBeNull()
    expect(requestHeader(calls[2]!, 'Authorization')).toBeNull()
    expect(requestHeader(calls[2]!, 'X-CSRF-Token')).toBe('csrf-proof')
    expect(calls[2]!.init.credentials).toBe('same-origin')
    expect([...store.keys()]).toEqual([])
    expect([...sessionStore.keys()]).toEqual([])
  })

  test('successful cross-tab logout invalidates a pending cookie identity result', async () => {
    globalThis.__STACKS_CONFIG__ = { API_URL: 'https://api.test' }
    const previousWindow = globalThis.window
    const target = Object.assign(new EventTarget(), { location: globalThis.location })
    ;(globalThis as any).window = target
    try {
      const { useAuth } = await load()
      const auth = useAuth()
      let resolveMe!: (answer: Response) => void
      responders = [() => new Promise(resolve => { resolveMe = resolve })]
      const pending = auth.fetchAuthUser()
      const event = Object.assign(new Event('storage'), { key: 'stacks:browser-logout', newValue: 'event' })
      target.dispatchEvent(event)
      resolveMe(json({ id: 1, email: 'a@b.co' }))
      expect(await pending).toBeNull()
      expect(auth.isAuthenticated.value).toBe(false)
    }
    finally {
      globalThis.window = previousWindow
    }
  })

  test('login forwards remember and leaves a 2FA challenge unauthenticated', async () => {
    const { useAuth } = await load()
    responders = [() => json({ requires_two_factor: true, challenge_token: 'challenge-1' })]

    const auth = useAuth()
    const result = await auth.login({ email: 'a@b.co', password: 'pw', remember: true })

    expect(result).toEqual({ requires_two_factor: true, challenge_token: 'challenge-1' })
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ remember: true })
    expect(calls).toHaveLength(1)
    expect(auth.isAuthenticated.value).toBe(false)
    expect(credential('token')).toBe('')
  })

  test('completes a 2FA challenge before storing the issued session', async () => {
    const { useAuth } = await load()
    responders = [
      () => json({
        access_token: 'access-2fa',
        refresh_token: 'refresh-2fa',
        token_type: 'Bearer',
        expires_in: 3600,
        token: 'access-2fa',
        user: { id: 1, email: 'a@b.co' },
      }),
      () => json({ id: 1, email: 'a@b.co' }),
    ]

    const result = await useAuth().verifyTwoFactorLogin('challenge-1', '123456')

    expect(result && 'token' in result && result.token).toBe('access-2fa')
    expect(calls[0]!.url).toBe('https://api.test/verify-two-factor-login')
    expect(calls[0]!.init.credentials).toBe('same-origin')
    expect(requestHeader(calls[0]!, 'X-CSRF-Token')).toBe('csrf-proof')
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ challenge_token: 'challenge-1', code: '123456' })
    expect(credential('token')).toBe('access-2fa')
    expect(credential('refresh_token')).toBe('refresh-2fa')
  })

  test('a malformed successful 2FA response cannot overwrite an existing session', async () => {
    seed('token', 'existing-access')
    seed('refresh_token', 'existing-refresh')
    const { useAuth } = await load()
    responders = [() => json({ token: 'poisoned-access', user: { id: 2 }, refresh_token: {} })]

    const result = await useAuth().verifyTwoFactorLogin('challenge-1', '123456')

    expect(result).toBeInstanceOf(Error)
    expect(credential('token')).toBe('existing-access')
    expect(credential('refresh_token')).toBe('existing-refresh')
  })

  test('the scaffold auth helper rejects malformed 2FA sessions without changing state', async () => {
    const { useAuth } = await import(`../../../defaults/functions/auth?t=${Math.random()}`)
    responders = [() => json({ token: null, user: null })]

    const auth = useAuth()
    auth.token.value = 'existing-access'
    const result = await auth.verifyTwoFactorLogin('challenge-1', '123456')

    expect(result).toEqual({ token: null, user: null })
    expect(auth.token.value).toBe('existing-access')
    expect(auth.isAuthenticated.value).toBe(false)
  })

  test('the scaffold auth flow rejects malformed sessions and unsafe redirects', async () => {
    const { isLoginResponse, isTwoFactorChallenge, safeAuthRedirect } = await import(`../../../defaults/functions/auth?t=${Math.random()}`)

    expect(isLoginResponse({ token: null, user: null })).toBe(false)
    expect(isLoginResponse({ token: 'access', user: { id: 1 } })).toBe(true)
    expect(isTwoFactorChallenge({ requires_two_factor: true, challenge_token: '' })).toBe(false)
    expect(isTwoFactorChallenge({ requires_two_factor: true, challenge_token: 'challenge-1' })).toBe(true)
    expect(safeAuthRedirect('/dashboard?tab=security#sessions')).toBe('/dashboard?tab=security#sessions')
    expect(safeAuthRedirect('/\\evil.example/login')).toBe('/')
    expect(safeAuthRedirect('//evil.example/login')).toBe('/')
    expect(safeAuthRedirect('https://evil.example/login')).toBe('/')
  })

  test('keeps the refresh token in memory only after login', async () => {
    const { useAuth } = await load()
    responders = [() => json({ token: 'access-1', refresh_token: 'refresh-1', user: { id: 1 } })]

    await useAuth().login({ email: 'a@b.co', password: 'pw' } as any)

    // The field the client used to receive and drop on the floor.
    expect(credential('refresh_token')).toBe('refresh-1')
    expect(store.has('refresh_token')).toBe(false)
  })

  test('a fixed-lifetime login clears a refresh token from an older session', async () => {
    seed('refresh_token', 'stale-refresh')
    const { useAuth } = await load()
    responders = [
      () => json({ token: 'fixed-access', user: { id: 1 } }),
      () => json({ id: 1, email: 'a@b.co' }),
    ]

    await useAuth().login({ email: 'a@b.co', password: 'pw' })

    expect(credential('refresh_token')).toBe('')
  })

  test('a fixed-lifetime social handoff clears a refresh token from an older session', async () => {
    seed('refresh_token', 'stale-refresh')
    const { useAuth } = await load()
    responders = [() => json({ id: 1, email: 'social@b.co' })]

    await useAuth().completeSocialLogin({
      token: 'fixed-social-access',
      expiresIn: 120,
      user: { id: 1, email: 'social@b.co' },
    })

    expect(credential('token')).toBe('fixed-social-access')
    expect(credential('refresh_token')).toBe('')
  })

  test('a 401 refreshes and retries instead of ending the session', async () => {
    seed('token', 'expired')
    seed('refresh_token', 'refresh-1')
    const { authFetch } = await load()

    responders = [
      () => json({ error: 'Unauthorized' }, 401), // the expired access token
      () => json({ access_token: 'access-2', refresh_token: 'refresh-2' }), // the exchange
      () => json({ ok: true }), // the retry
    ]

    const res = await authFetch('/api/sites')

    expect(res.status).toBe(200)
    expect(calls.map(c => c.url)).toEqual([
      'https://api.test/api/sites',
      'https://api.test/auth/refresh',
      'https://api.test/api/sites',
    ])
    // The retry carries the NEW token, not the expired one.
    expect(requestHeader(calls[2]!, 'Authorization')).toBe('Bearer access-2')
    // Rotation is stored, so the next expiry can refresh again.
    expect(credential('refresh_token')).toBe('refresh-2')
  })

  test('concurrent 401s share ONE exchange', async () => {
    // Single-use rotation makes this correctness, not performance: a second
    // exchange presenting an already-consumed token kills the session.
    seed('token', 'expired')
    seed('refresh_token', 'refresh-1')
    const { authFetch } = await load()

    let refreshCount = 0
    responders = [(call) => {
      if (call.url.endsWith('/auth/refresh')) {
        refreshCount++
        return json({ access_token: 'access-2', refresh_token: 'refresh-2' })
      }
      // Every protected call 401s until the token is replaced.
      const auth = requestHeader(call, 'Authorization')
      return auth === 'Bearer access-2' ? json({ ok: true }) : json({}, 401)
    }]

    const results = await Promise.all([
      authFetch('/api/a'),
      authFetch('/api/b'),
      authFetch('/api/c'),
    ])

    expect(results.every(r => r.status === 200)).toBe(true)
    expect(refreshCount).toBe(1)
  })

  test('a REFUSED refresh ends the session', async () => {
    seed('token', 'expired')
    seed('refresh_token', 'revoked')
    const { authFetch } = await load()

    responders = [(call) => json({ error: 'nope' }, 401 + (call.url.endsWith('/auth/refresh') ? 0 : 0))]

    const res = await authFetch('/api/sites')

    expect(res.status).toBe(401)
    // Refusal is authoritative — the tokens are gone.
    expect(credential('token')).toBe('')
    expect(credential('refresh_token')).toBe('')
  })

  test('a refusal from automatic logoff says why the session ended (#3602)', async () => {
    seed('token', 'expired')
    seed('refresh_token', 'idle')
    const { authFetch, onSessionExpired } = await load()
    const events: unknown[] = []
    onSessionExpired(event => events.push(event))
    const message = 'You were signed out after 15 minutes without activity. Sign in again to continue.'
    responders = [call => call.url.endsWith('/auth/refresh')
      ? json({ error: 'HttpError', message, status: 401, details: { sessionEnded: 'idle' } }, 401)
      : json({ error: 'Unauthorized' }, 401)]

    expect((await authFetch('/api/sites')).status).toBe(401)
    expect(events).toEqual([expect.objectContaining({ reason: 'refresh-refused', status: 401, ended: 'idle', message })])
  })

  test('a refusal that gives no reason adds none', async () => {
    seed('token', 'expired')
    seed('refresh_token', 'revoked')
    const { authFetch, onSessionExpired } = await load()
    const events: Array<Record<string, unknown>> = []
    onSessionExpired(event => events.push({ ...event }))
    responders = [() => new Response('Unauthorized', { status: 401 })]

    await authFetch('/api/sites')

    expect(events).toHaveLength(1)
    expect(events[0]).not.toHaveProperty('ended')
    expect(events[0]).not.toHaveProperty('message')
  })

  test('an UNREACHABLE server keeps the session', async () => {
    // The distinction the issue is really about: signing users out on a
    // network blip loses a session that was perfectly valid.
    seed('token', 'expired')
    seed('refresh_token', 'refresh-1')
    const { refreshSession } = await load()

    responders = [() => { throw new TypeError('Failed to fetch') }]

    expect(await refreshSession()).toBe(false)
    expect(credential('token')).toBe('expired')
    expect(credential('refresh_token')).toBe('refresh-1')
  })

  test('does not try to refresh a 403', async () => {
    // 403 is an authorization decision, not an expiry; refreshing cannot
    // change it and would burn a rotation for nothing.
    seed('token', 'valid')
    seed('refresh_token', 'refresh-1')
    const { authFetch } = await load()

    responders = [() => json({ error: 'Forbidden' }, 403)]

    const res = await authFetch('/api/sites')

    expect(res.status).toBe(403)
    expect(calls).toHaveLength(1)
  })

  test('does not try to refresh without a refresh token, and confirms with /me instead', async () => {
    seed('token', 'expired')
    const { authFetch } = await load()

    responders = [() => json({}, 401)]

    await authFetch('/api/sites')

    // No exchange to attempt; the 401 is checked against the identity
    // endpoint, whose own 401 is what ends the session.
    expect(calls.map(c => c.url)).toEqual(['https://api.test/api/sites', 'https://api.test/api/me'])
    expect(credential('token')).toBe('')
  })

  test('defaults the identity endpoint to /api/me, reachable through the views proxy', async () => {
    seed('token', 'valid')
    const { useAuth } = await load()
    responders = [() => json({ id: 1, email: 'a@b.co' })]

    await useAuth().fetchAuthUser()

    // A bare `GET /me` is swallowed by page routing in the split topology.
    expect(calls[0]!.url).toBe('https://api.test/api/me')
  })

  test('a cookie-only session can hydrate the authenticated user', async () => {
    const { useAuth } = await load()
    responders = [() => json({ id: 1, email: 'cookie@b.co' })]

    const resolved = await useAuth().fetchAuthUser()

    expect(resolved).toEqual({ id: 1, email: 'cookie@b.co' })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.init.credentials).toBe('same-origin')
    expect(requestHeader(calls[0]!, 'Authorization')).toBeNull()
  })

  test('a cookie-only session can log out with the seeded CSRF token', async () => {
    const { useAuth } = await load()
    responders = [() => json({ message: 'Successfully logged out' })]

    await useAuth().logout()

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://api.test/logout')
    expect(calls[0]!.init.credentials).toBe('same-origin')
    expect(requestHeader(calls[0]!, 'X-CSRF-Token')).toBe('csrf-proof')
    expect(requestHeader(calls[0]!, 'Authorization')).toBeNull()
  })

  test('a cookie-only mutation through authFetch echoes the seeded CSRF token', async () => {
    const { authFetch } = await load()
    responders = [() => json({ updated: true })]

    const res = await authFetch('/api/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Cookie User' }),
    })

    expect(res.status).toBe(200)
    expect(calls[0]!.init.credentials).toBe('same-origin')
    expect(requestHeader(calls[0]!, 'X-CSRF-Token')).toBe('csrf-proof')
    expect(requestHeader(calls[0]!, 'Authorization')).toBeNull()
  })

  test('authFetch never forwards the page CSRF token to another origin', async () => {
    const { authFetch } = await load()
    responders = [() => json({ updated: true })]

    await authFetch('https://external.example/profile', { method: 'PATCH' })

    expect(requestHeader(calls[0]!, 'X-CSRF-Token')).toBeNull()
  })

  test('authFetch preserves a caller-supplied CSRF header case-insensitively', async () => {
    const { authFetch } = await load()
    responders = [() => json({ updated: true })]

    await authFetch('/api/profile', {
      method: 'PATCH',
      headers: { 'x-csrf-token': 'caller-proof' },
    })

    const headers = new Headers(calls[0]!.init.headers)
    expect(headers.get('X-CSRF-Token')).toBe('caller-proof')
    expect([...headers.keys()].filter(name => name === 'x-csrf-token')).toHaveLength(1)
  })

  test('logout clears the refresh token too', async () => {
    seed('token', 'valid')
    seed('refresh_token', 'refresh-1')
    const { useAuth } = await load()
    responders = [() => json({ ok: true })]

    await useAuth().logout()

    // Leaving it behind would let a later refresh resurrect a session the
    // user just ended.
    expect(credential('refresh_token')).toBe('')
  })

  test('a refused logout preserves local credentials and reports failure', async () => {
    seed('token', 'still-valid')
    seed('refresh_token', 'still-refreshable')
    const { useAuth } = await load()
    responders = [() => json({ message: 'CSRF token mismatch' }, 403)]

    await expect(useAuth().logout()).rejects.toThrow('Logout failed with status 403')

    expect(credential('token')).toBe('still-valid')
    expect(credential('refresh_token')).toBe('still-refreshable')
  })

  test('an unreachable logout preserves local credentials and reports failure', async () => {
    seed('token', 'still-valid')
    seed('refresh_token', 'still-refreshable')
    const { useAuth } = await load()
    responders = [() => { throw new TypeError('Failed to fetch') }]

    await expect(useAuth().logout()).rejects.toThrow('Failed to fetch')

    expect(credential('token')).toBe('still-valid')
    expect(credential('refresh_token')).toBe('still-refreshable')
  })
})

/**
 * `/api/me` failures that are not a 401 used to clear the session too: a
 * network blip set `isAuthenticated` false and `user` null, and `authGuard`
 * then sent a signed-in user to /login. Only a 401 is the server saying the
 * credential is no good.
 */
describe('useAuth session resilience', () => {
  const ME = 'https://api.test/api/me'

  /** A responder that answers /me with `me` and everything else with `other`. */
  function route(me: (call: Call) => Response | Promise<Response>, other: (call: Call) => Response | Promise<Response> = () => json({ ok: true })) {
    return (call: Call) => call.url === ME ? me(call) : other(call)
  }

  async function signedIn() {
    seed('token', 'access-1')
    const mod = await load()
    responders = [() => json({ id: 1, email: 'a@b.co', roles: ['coach'] })]
    const auth = mod.useAuth()
    await auth.fetchAuthUser()
    expect(auth.isAuthenticated.value).toBe(true)
    calls = []
    return { mod, auth }
  }

  test('a network failure on /me keeps the token and the user', async () => {
    const { auth } = await signedIn()
    const before = auth.user.value
    responders = [() => { throw new TypeError('Failed to fetch') }]

    const result = await auth.fetchAuthUser()

    expect(result).toBe(before)
    expect(auth.user.value).toBe(before)
    expect(auth.isAuthenticated.value).toBe(true)
    expect(credential('token')).toBe('access-1')
  })

  test.each([500, 502, 503, 403, 404])('a %d on /me keeps the session', async (status) => {
    const { auth } = await signedIn()
    const before = auth.user.value
    responders = [() => json({ error: 'nope' }, status)]

    expect(await auth.fetchAuthUser()).toBe(before)
    expect(auth.isAuthenticated.value).toBe(true)
    expect(credential('token')).toBe('access-1')
  })

  test('a 401 on /me ends the session and tells listeners once', async () => {
    const { auth } = await signedIn()
    const events: unknown[] = []
    auth.onSessionExpired(event => events.push(event))
    responders = [() => json({ error: 'Unauthorized' }, 401)]

    expect(await auth.fetchAuthUser()).toBeNull()
    expect(auth.user.value).toBeNull()
    expect(auth.isAuthenticated.value).toBe(false)
    expect(credential('token')).toBe('')
    expect(events).toEqual([{ reason: 'unauthorized', status: 401, url: ME }])
  })

  test('a 401 on /me that says why passes the reason on (#3602)', async () => {
    const { auth } = await signedIn()
    const events: unknown[] = []
    auth.onSessionExpired(event => events.push(event))
    const message = 'Your session ended 12 hours after you signed in. Sign in again to continue.'
    responders = [() => json({ error: 'HttpError', message, status: 401, details: { sessionEnded: 'lifetime' } }, 401)]

    expect(await auth.fetchAuthUser()).toBeNull()
    expect(events).toEqual([{ reason: 'unauthorized', status: 401, url: ME, ended: 'lifetime', message }])
  })

  test('concurrent callers share one /me request', async () => {
    seed('token', 'access-1')
    const { useAuth } = await load()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    responders = [async () => {
      await gate
      return json({ id: 1, email: 'a@b.co' })
    }]

    const auth = useAuth()
    const pending = [auth.fetchAuthUser(), auth.fetchAuthUser(), useAuth().checkAuthentication()]
    release()
    const [first, second, checked] = await Promise.all(pending)

    expect(calls.filter(c => c.url === ME)).toHaveLength(1)
    expect(first).toBe(second as any)
    expect(checked).toBe(true)

    // Settled requests are not cached: the next call asks again.
    await auth.fetchAuthUser()
    expect(calls.filter(c => c.url === ME)).toHaveLength(2)
  })

  test('an unchanged /me answer keeps the same user object', async () => {
    const { auth } = await signedIn()
    const before = auth.user.value
    responders = [() => json({ id: 1, email: 'a@b.co', roles: ['coach'] })]

    await auth.fetchAuthUser()
    expect(auth.user.value).toBe(before)

    responders = [() => json({ id: 1, email: 'a@b.co', roles: ['coach', 'admin'] })]
    await auth.fetchAuthUser()
    expect(auth.user.value).not.toBe(before)
    expect(auth.user.value).toEqual({ id: 1, email: 'a@b.co', roles: ['coach', 'admin'] } as any)
  })

  test('a burst of 401s checks /me once and ends the session once', async () => {
    const { mod, auth } = await signedIn()
    let expired = 0
    auth.onSessionExpired(() => { expired++ })
    responders = [() => json({ error: 'Unauthorized' }, 401)]

    const results = await Promise.all(['/api/a', '/api/b', '/api/c', '/api/d'].map(path => mod.authFetch(path)))

    expect(results.every(r => r.status === 401)).toBe(true)
    expect(calls.filter(c => c.url === ME)).toHaveLength(1)
    expect(expired).toBe(1)
    expect(credential('token')).toBe('')

    // Requests after the session ended have nothing to end.
    await mod.authFetch('/api/e')
    expect(expired).toBe(1)
  })

  test('a 401 the identity check contradicts keeps the session', async () => {
    // A tampered signed URL or a step-up check answers 401 about the request,
    // not the session.
    const { mod, auth } = await signedIn()
    const before = auth.user.value
    responders = [route(() => json({ id: 1, email: 'a@b.co', roles: ['coach'] }), () => json({ error: 'Invalid signature' }, 401))]

    const res = await mod.authFetch('/api/signed/download')

    expect(res.status).toBe(401)
    expect(auth.isAuthenticated.value).toBe(true)
    expect(auth.user.value).toBe(before)
    expect(credential('token')).toBe('access-1')
  })

  test('a 401 from another origin is not taken as a sign-out', async () => {
    const { mod, auth } = await signedIn()
    responders = [() => json({}, 401)]

    await mod.authFetch('https://elsewhere.example/api/thing')

    expect(calls.map(c => c.url)).toEqual(['https://elsewhere.example/api/thing'])
    expect(auth.isAuthenticated.value).toBe(true)
  })

  test('a 5xx from the refresh endpoint keeps the session', async () => {
    seed('token', 'expired')
    seed('refresh_token', 'refresh-1')
    const { refreshSession } = await load()
    responders = [() => json({ error: 'Bad Gateway' }, 502)]

    expect(await refreshSession()).toBe(false)
    expect(credential('token')).toBe('expired')
    expect(credential('refresh_token')).toBe('refresh-1')
  })

  test('an unreachable refresh during /me keeps the session', async () => {
    seed('token', 'expired')
    seed('refresh_token', 'refresh-1')
    const { useAuth } = await load()
    responders = [call => call.url.endsWith('/auth/refresh') ? json({}, 503) : json({}, 401)]

    await useAuth().fetchAuthUser()

    expect(credential('token')).toBe('expired')
    expect(credential('refresh_token')).toBe('refresh-1')
  })

  test('a refused refresh across a burst ends the session once', async () => {
    seed('token', 'expired')
    seed('refresh_token', 'revoked')
    const { authFetch, onSessionExpired } = await load()
    const events: Array<{ reason: string }> = []
    onSessionExpired(event => events.push(event))
    responders = [() => json({ error: 'Unauthorized' }, 401)]

    await Promise.all([authFetch('/api/a'), authFetch('/api/b'), authFetch('/api/c')])

    expect(calls.filter(c => c.url.endsWith('/auth/refresh'))).toHaveLength(1)
    expect(events.map(e => e.reason)).toEqual(['refresh-refused'])
    expect(credential('refresh_token')).toBe('')
  })

  test('a 401 for a request sent before a new sign-in does not end the new session', async () => {
    seed('token', 'old-access')
    const { useAuth, authFetch } = await load()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    responders = [async (call) => {
      if (call.url.endsWith('/api/slow')) {
        await gate
        return json({}, 401)
      }
      if (call.url.endsWith('/login'))
        return json({ token: 'new-access', user: { id: 2 } })
      return json({ id: 2, email: 'new@b.co' })
    }]

    const slow = authFetch('/api/slow')
    await useAuth().login({ email: 'new@b.co', password: 'pw' })
    release()
    await slow

    expect(credential('token')).toBe('new-access')
    expect(useAuth().isAuthenticated.value).toBe(true)
  })

  describe('authGuard', () => {
    let replaced: string[] = []
    let savedLocation: unknown

    beforeEach(() => {
      replaced = []
      savedLocation = (globalThis as any).location
      ;(globalThis as any).location = {
        origin: 'https://api.test',
        pathname: '/dashboard',
        hash: '',
        replace: (to: string) => { replaced.push(to) },
      }
    })

    afterEach(() => {
      ;(globalThis as any).location = savedLocation
    })

    test('an explicit bearer credential survives a network failure on page load', async () => {
      seed('token', 'access-1')
      const { authGuard, useAuth } = await load()
      responders = [() => { throw new TypeError('Failed to fetch') }]

      authGuard()
      await useAuth().fetchAuthUser()

      expect(replaced).toEqual([])
      expect(credential('token')).toBe('access-1')
    })

    test('an explicit bearer credential the server refuses redirects once', async () => {
      seed('token', 'revoked')
      const { authGuard, authFetch, useAuth } = await load()
      responders = [() => json({}, 401)]

      authGuard()
      authGuard()
      await useAuth().fetchAuthUser()
      await Promise.all([authFetch('/api/a'), authFetch('/api/b')])

      expect(replaced).toEqual(['/login'])
    })

    test('a session the server ended on its own redirects saying why (#3602)', async () => {
      seed('token', 'access-1')
      seed('refresh_token', 'refresh-1')
      const { authGuard, useAuth } = await load()
      responders = [call => call.url.endsWith('/auth/refresh')
        ? json({ message: 'You were signed out after 15 minutes without activity. Sign in again to continue.', details: { sessionEnded: 'idle' } }, 401)
        : json({}, 401)]

      authGuard()
      await useAuth().fetchAuthUser()

      expect(replaced).toEqual(['/login?signed_out=idle'])
    })

    test('checks the unseen cookie before redirecting a signed-out visitor', async () => {
      const { authGuard, useAuth } = await load()
      responders = [() => json({}, 401)]

      authGuard()
      await useAuth().fetchAuthUser()

      expect(replaced).toEqual(['/login'])
      expect(calls.map(call => call.url)).toEqual(['https://api.test/api/me'])
    })
  })
})

/**
 * The default social callback redirects with a one-use code
 * (`#stx_handoff=<64 hex>`) instead of tokens in the fragment.
 * `completeSocialLogin()` strips it, redeems it at /auth/handoff and stores the
 * session the server returns.
 */
describe('completeSocialLogin with a one-use code', () => {
  const CODE = 'a'.repeat(64)
  let savedLocation: unknown
  let savedHistory: unknown
  let replacedUrls: string[] = []

  beforeEach(() => {
    replacedUrls = []
    savedLocation = (globalThis as any).location
    savedHistory = (globalThis as any).history
    ;(globalThis as any).location = {
      origin: 'https://api.test',
      pathname: '/welcome',
      search: '?from=github',
      hash: `#stx_handoff=${CODE}&tab=profile`,
      replace: () => {},
    }
    ;(globalThis as any).history = {
      replaceState: (_state: unknown, _title: string, url: string) => {
        replacedUrls.push(url)
        ;(globalThis as any).location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : ''
      },
    }
  })

  afterEach(() => {
    ;(globalThis as any).location = savedLocation
    ;(globalThis as any).history = savedHistory
  })

  test('redeems the code and stores the returned session', async () => {
    const { useAuth } = await load()
    responders = [
      (call) => {
        // The code is out of the address bar before it is sent anywhere.
        expect(replacedUrls).toEqual(['/welcome?from=github#tab=profile'])
        expect(call.url).toBe('https://api.test/auth/handoff')
        return json({
          access_token: 'social-access',
          refresh_token: 'social-refresh',
          token_type: 'Bearer',
          expires_in: 3600,
          token: 'social-access',
          user: { id: 7, email: 'gh@b.co', name: 'GH' },
        })
      },
      () => json({ id: 7, email: 'gh@b.co', name: 'GH' }),
    ]

    const auth = useAuth()
    const user = await auth.completeSocialLogin()

    expect(calls[0]!.init.method).toBe('POST')
    expect(calls[0]!.init.credentials).toBe('include')
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ code: CODE })
    expect(requestHeader(calls[0]!, 'Content-Type')).toBe('application/json')
    expect(requestHeader(calls[0]!, 'Accept')).toBe('application/json')
    expect(calls[1]!.url).toBe('https://api.test/api/me')
    expect(requestHeader(calls[1]!, 'Authorization')).toBe('Bearer social-access')
    expect(user).toEqual({ id: 7, email: 'gh@b.co', name: 'GH' })
    expect(credential('token')).toBe('social-access')
    expect(credential('refresh_token')).toBe('social-refresh')
    expect(auth.isAuthenticated.value).toBe(true)
  })

  test.each([
    ['a refused code', () => json({ message: 'Invalid or expired code' }, 400)],
    ['a malformed answer', () => json({ token: '', user: null })],
    ['a network failure', () => { throw new TypeError('Failed to fetch') }],
  ])('%s leaves the existing session alone', async (_label, responder) => {
    seed('token', 'existing-access')
    seed('refresh_token', 'existing-refresh')
    const { useAuth } = await load()
    responders = [responder as (call: Call) => Response]

    const result = await useAuth().completeSocialLogin()

    expect(result).toBeNull()
    expect(calls).toHaveLength(1)
    expect(replacedUrls).toEqual(['/welcome?from=github#tab=profile'])
    expect(credential('token')).toBe('existing-access')
    expect(credential('refresh_token')).toBe('existing-refresh')
  })

  test('an account with 2FA on gets the challenge back, and nothing is stored until a code is verified', async () => {
    seed('token', 'existing-access')
    seed('refresh_token', 'existing-refresh')
    const { useAuth } = await load()
    responders = [
      () => json({ requires_two_factor: true, challenge_token: 'challenge-3596' }),
      (call) => {
        expect(call.url).toBe('https://api.test/verify-two-factor-login')
        expect(JSON.parse(String(call.init.body))).toEqual({ challenge_token: 'challenge-3596', code: '123456' })
        return json({
          access_token: 'social-access',
          refresh_token: 'social-refresh',
          token_type: 'Bearer',
          expires_in: 3600,
          token: 'social-access',
          user: { id: 7, email: 'gh@b.co', name: 'GH' },
        })
      },
      () => json({ id: 7, email: 'gh@b.co', name: 'GH' }),
    ]

    const auth = useAuth()
    const result = await auth.completeSocialLogin()

    // The page asks for the code; no session was stored and none was confirmed.
    expect(result).toEqual({ requires_two_factor: true, challenge_token: 'challenge-3596' })
    expect(calls).toHaveLength(1)
    expect(replacedUrls).toEqual(['/welcome?from=github#tab=profile'])
    expect(credential('token')).toBe('existing-access')
    expect(credential('refresh_token')).toBe('existing-refresh')

    const verified = await auth.verifyTwoFactorLogin('challenge-3596', '123456')
    expect(verified).toMatchObject({ access_token: 'social-access' })
    expect(credential('token')).toBe('social-access')
    expect(credential('refresh_token')).toBe('social-refresh')
  })

  test('a stx_auth pack from a custom callback still works', async () => {
    const { encodeSessionHandoff } = await import('@stacksjs/composables')
    ;(globalThis as any).location.hash = `#stx_auth=${encodeSessionHandoff({ token: 'pack-access', user: { id: 3 } })}`
    const { useAuth } = await load()
    responders = [() => json({ id: 3, email: 'p@b.co' })]

    const user = await useAuth().completeSocialLogin()

    expect(calls.map(c => c.url)).toEqual(['https://api.test/api/me'])
    expect(user).toEqual({ id: 3, email: 'p@b.co' } as any)
    expect(credential('token')).toBe('pack-access')
    expect(replacedUrls).toEqual(['/welcome?from=github'])
  })
})

test('native integrations clear the old identity before replacing or dropping authentication', async () => {
  seed('token', 'previous-user')
  const { useAuth } = await load(), auth = useAuth()
  const previous = globalThis.dispatchEvent
  const changes: { name: string, token: string | null }[] = []
  globalThis.dispatchEvent = (event) => { changes.push({ name: event.type, token: auth.getToken() }); return true }
  try {
    responders = [() => json({ token: 'next-user', user: { id: 2, email: 'next@example.test' } })]
    await auth.login({ email: 'next@example.test', password: 'test' })
    expect(changes[0]).toEqual({ name: 'stacks:auth-changing', token: 'previous-user' })
    expect(changes.some(change => change.name === 'stacks:auth-changed' && change.token === 'next-user')).toBe(true)
    responders = [() => json({ success: true })]
    await auth.logout()
    expect(changes.some(change => change.name === 'stacks:auth-changing' && change.token === 'next-user')).toBe(true)
    expect(changes.at(-1)?.name).toBe('stacks:auth-changed')
    expect(changes.at(-1)?.token).toBeFalsy()
  }
  finally {
    if (previous) globalThis.dispatchEvent = previous
    else delete (globalThis as Partial<typeof globalThis>).dispatchEvent
  }
})
