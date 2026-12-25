import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { EnhancedRequest } from '@stacksjs/bun-router'
import csrf, { createCsrfCookie, validateCsrfRequest } from '../../../defaults/app/Middleware/Csrf'
import { isValidCsrfRequest } from '../src/csrf'
import { clearMiddlewareCache, createStacksRouter } from '../src/stacks-router'

const token = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

beforeEach(() => {
  clearMiddlewareCache()
})

describe('native CSRF request enforcement', () => {
  test.each([
    { label: 'matching header', headers: { cookie: `X-CSRF-Token=${token}`, 'x-csrf-token': token }, body: {}, status: 200 },
    { label: 'matching Unicode token', headers: { cookie: `X-CSRF-Token=${'é'.repeat(32)}` }, body: { _token: 'é'.repeat(32) }, status: 200 },
    { label: 'different Unicode token', headers: { cookie: `X-CSRF-Token=${'é'.repeat(32)}` }, body: { _token: 'è'.repeat(32) }, status: 403 },
    { label: 'equal character counts with different byte counts', headers: { cookie: `X-CSRF-Token=${'é'.repeat(32)}` }, body: { _token: 'x'.repeat(32) }, status: 403 },
    { label: 'form token', headers: { cookie: `X-CSRF-Token=${token}` }, body: { _token: token }, status: 200 },
    { label: 'legacy token', headers: { cookie: `csrf-token=${token}` }, body: { csrf_token: token }, status: 200 },
    { label: 'bearer exemption', headers: { authorization: 'Bearer test-credential' }, body: {}, status: 200 },
    { label: 'bearer beside the CSRF cookie the framework planted', headers: { authorization: 'Bearer test-credential', cookie: `X-CSRF-Token=${token}` }, body: {}, status: 200 },
    { label: 'bearer beside cookies that sign nobody in', headers: { authorization: 'Bearer test-credential', cookie: `theme=dark; X-CSRF-Token=${token}; locale=de` }, body: {}, status: 200 },
    { label: 'bearer beside an auth cookie', headers: { authorization: 'Bearer test-credential', cookie: 'auth-token=stolen' }, body: {}, status: 403 },
    { label: 'bearer beside a session', headers: { authorization: 'Bearer test-credential', cookie: 'theme=dark; session_id=abc' }, body: {}, status: 403 },
    { label: 'bearer beside a prefixed session', headers: { authorization: 'Bearer test-credential', cookie: '__Host-session_id=abc' }, body: {}, status: 403 },
    { label: 'bearer beside a remember-me cookie', headers: { authorization: 'Bearer test-credential', cookie: 'stacks_remember=abc' }, body: {}, status: 403 },
    { label: 'bearer beside a session with the matching token', headers: { 'authorization': 'Bearer test-credential', 'cookie': `session_id=abc; X-CSRF-Token=${token}`, 'x-csrf-token': token }, body: {}, status: 200 },
    { label: 'malformed bearer beside the CSRF cookie', headers: { authorization: 'Bearer ', cookie: `X-CSRF-Token=${token}` }, body: {}, status: 403 },
    { label: 'missing pair', headers: {}, body: {}, status: 403 },
    { label: 'missing cookie', headers: { 'x-csrf-token': token }, body: {}, status: 403 },
    { label: 'missing submission', headers: { cookie: `X-CSRF-Token=${token}` }, body: {}, status: 403 },
    { label: 'mismatched header', headers: { cookie: `X-CSRF-Token=${token}`, 'x-csrf-token': 'bad-token' }, body: { _token: token }, status: 403 },
    { label: 'non-string body token', headers: { cookie: `X-CSRF-Token=${token}` }, body: { _token: [token] }, status: 403 },
    { label: 'last duplicate wins', headers: { cookie: `X-CSRF-Token=wrong; X-CSRF-Token=${token}`, 'x-csrf-token': token }, body: {}, status: 200 },
    { label: 'last duplicate rejects', headers: { cookie: `X-CSRF-Token=${token}; X-CSRF-Token=wrong`, 'x-csrf-token': token }, body: {}, status: 403 },
    { label: 'canonical beats legacy', headers: { cookie: `X-CSRF-Token=wrong; csrf-token=${token}`, 'x-csrf-token': token }, body: {}, status: 403 },
    { label: 'empty canonical uses legacy', headers: { cookie: `csrf-token=${token}; X-CSRF-Token=`, 'x-csrf-token': token }, body: {}, status: 200 },
    { label: 'legacy duplicate rejects', headers: { cookie: `csrf-token=${token}; csrf-token=wrong`, 'x-csrf-token': token }, body: {}, status: 403 },
    { label: 'exact cookie name required', headers: { cookie: `prefixX-CSRF-Token=${token}; X-CSRF-Token-suffix=${token}`, 'x-csrf-token': token }, body: {}, status: 403 },
    { label: 'whitespace and malformed pairs', headers: { cookie: `other=a=b; malformed; ; X-CSRF-Token = ${token} ; theme=dark`, 'x-csrf-token': token }, body: {}, status: 200 },
  ])('$label', async ({ headers, body, status }) => {
    const router = createStacksRouter()
    let handlerRuns = 0
    router.post('/native-csrf', () => {
      handlerRuns++
      return { ok: true }
    })

    // Exercise both the first module load and the cached middleware path.
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await router.handleRequest(new Request('http://localhost/native-csrf', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }))
      expect(response.status).toBe(status)
      expect(handlerRuns).toBe(status === 200 ? attempt + 1 : 0)
      const payload = await response.json()
      if (status === 200)
        expect(payload).toEqual({ ok: true })
      else
        expect(payload.message).toBe('CSRF token mismatch')
    }
  })
})

describe('standalone CSRF validator promise contract', () => {
  test('successful validation returns a promise callers can chain', async () => {
    const request = new Request('http://localhost/native-csrf', {
      method: 'POST',
      headers: { cookie: `X-CSRF-Token=${token}`, 'x-csrf-token': token },
    })
    expect(await validateCsrfRequest(request).then(() => 'accepted')).toBe('accepted')
  })

  test('invalid requests reject the promise instead of throwing at invocation', async () => {
    const request = new Request('http://localhost/native-csrf', { method: 'POST' })
    const validation = validateCsrfRequest(request)
    await expect(validation).rejects.toThrow('CSRF token mismatch')
  })
})

for (const nativeRoutes of [false, true]) {
  test(`mixed-cookie CSRF decisions reach HTTP clients (nativeRoutes=${nativeRoutes})`, async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false })
    let handlerRuns = 0
    router.post('/mixed-csrf', () => {
      handlerRuns++
      return { ok: true }
    })
    const cases = [
      [`session=opaque; X-CSRF-Token=${token}; theme=dark`, 200],
      [`${'malformed; '.repeat(50)}X-CSRF-Token=${token}`, 200],
      [`csrf-token=${token}; X-CSRF-Token=wrong; X-CSRF-Token=`, 200],
      [`X-CSRF-Token=${token}; X-CSRF-Token=wrong; csrf-token=${token}`, 403],
      [`prefixX-CSRF-Token=${token}; X-CSRF-Token-extra=${token}`, 403],
      [`X-CSRF-Token=${token}=extra; theme=dark`, 403],
    ] as const
    const server = await router.serve({ port: 0, nativeRoutes })
    try {
      await Promise.all(cases.map(async ([cookie, status], id) => {
        const response = await fetch(`http://localhost:${server.port}/mixed-csrf`, {
          method: 'POST',
          headers: { cookie, 'x-csrf-token': token, 'x-request-id': `mixed-csrf-${id}` },
        })
        expect(response.status).toBe(status)
        expect(response.headers.get('x-request-id')).toBe(`mixed-csrf-${id}`)
        expect(response.headers.get('x-content-type-options')).toBe('nosniff')
        const payload = await response.json()
        if (status === 200)
          expect(payload).toEqual({ ok: true })
        else
          expect(payload.message).toBe('CSRF token mismatch')
      }))
      expect(handlerRuns).toBe(3)
    }
    finally {
      await server.stop(true)
    }
  })
}

describe('built-in CSRF middleware hot path', () => {
  test('valid requests complete synchronously', () => {
    const request = new Request('http://localhost/native-csrf', {
      method: 'POST',
      headers: { cookie: `X-CSRF-Token=${token}`, 'x-csrf-token': token },
    })

    expect(csrf.handle(request as EnhancedRequest)).toBeUndefined()
  })
})

describe('CSRF Secure cookie flag behind TLS-terminating gateway (#3527)', () => {
  test('preserves Secure for configured HTTPS APP_URL host/origin while keeping localhost HTTP working and ignoring spoofed X-Forwarded-Proto', () => {
    const prevAppUrl = process.env.APP_URL
    const prevFrontendUrl = process.env.FRONTEND_APP_URL
    const marker = Symbol.for('@stacksjs/router:csrf-secure-transport')
    try {
      process.env.APP_URL = 'https://store.example.com'
      delete process.env.FRONTEND_APP_URL

      // HTTP listener behind TLS gateway serving configured HTTPS Host
      const behindGateway = new Request('http://127.0.0.1:3000/api/cart', {
        headers: { host: 'store.example.com' },
      })
      ;(behindGateway as unknown as Record<symbol, unknown>)[marker] = false
      expect(createCsrfCookie(behindGateway, token)).toContain('; Secure')

      // HTTP listener behind TLS gateway with matching HTTPS Origin
      const matchingOrigin = new Request('http://127.0.0.1:3000/api/cart', {
        headers: { origin: 'https://store.example.com' },
      })
      ;(matchingOrigin as unknown as Record<symbol, unknown>)[marker] = false
      expect(createCsrfCookie(matchingOrigin, token)).toContain('; Secure')

      // Localhost HTTP dev request stays non-Secure
      const localDev = new Request('http://localhost:3000/api/cart', {
        headers: { host: 'localhost:3000' },
      })
      ;(localDev as unknown as Record<symbol, unknown>)[marker] = false
      expect(createCsrfCookie(localDev, token)).not.toContain('; Secure')

      // Untrusted X-Forwarded-Proto on an unknown host is NOT trusted
      const spoofed = new Request('http://127.0.0.1:3000/api/cart', {
        headers: { host: 'evil.example.net', 'x-forwarded-proto': 'https' },
      })
      ;(spoofed as unknown as Record<symbol, unknown>)[marker] = false
      expect(createCsrfCookie(spoofed, token)).not.toContain('; Secure')
    }
    finally {
      if (prevAppUrl === undefined)
        delete process.env.APP_URL
      else
        process.env.APP_URL = prevAppUrl
      if (prevFrontendUrl === undefined)
        delete process.env.FRONTEND_APP_URL
      else
        process.env.FRONTEND_APP_URL = prevFrontendUrl
    }
  })

  test('router HTTP JSON response seeds Secure CSRF cookie when Host matches configured HTTPS APP_URL (#3527)', async () => {
    const prevAppUrl = process.env.APP_URL
    const prevFrontendUrl = process.env.FRONTEND_APP_URL
    const router = createStacksRouter({ csrf: { enabled: true } } as any)
    router.get('/gateway-json', () => ({ ok: true }))
    const server = await router.serve({ hostname: '127.0.0.1', port: 0 })

    try {
      process.env.APP_URL = 'https://store.example.com'
      delete process.env.FRONTEND_APP_URL

      const behindGateway = await fetch(`${server.url}gateway-json`, {
        headers: { host: 'store.example.com' },
      })
      expect(behindGateway.status).toBe(200)
      const gatewayCookie = behindGateway.headers.get('set-cookie') ?? ''
      expect(gatewayCookie).toContain('X-CSRF-Token=')
      expect(gatewayCookie).toContain('SameSite=Lax')
      expect(gatewayCookie).toContain('; Secure')

      const localDev = await fetch(`${server.url}gateway-json`, {
        headers: { host: 'localhost:3000' },
      })
      expect(localDev.status).toBe(200)
      const localCookie = localDev.headers.get('set-cookie') ?? ''
      expect(localCookie).toContain('X-CSRF-Token=')
      expect(localCookie).not.toContain('; Secure')

      const spoofed = await fetch(`${server.url}gateway-json`, {
        headers: { host: 'evil.example.net', 'x-forwarded-proto': 'https' },
      })
      expect(spoofed.status).toBe(200)
      const spoofedCookie = spoofed.headers.get('set-cookie') ?? ''
      expect(spoofedCookie).toContain('X-CSRF-Token=')
      expect(spoofedCookie).not.toContain('; Secure')
    }
    finally {
      await server.stop(true)
      if (prevAppUrl === undefined)
        delete process.env.APP_URL
      else
        process.env.APP_URL = prevAppUrl
      if (prevFrontendUrl === undefined)
        delete process.env.FRONTEND_APP_URL
      else
        process.env.FRONTEND_APP_URL = prevFrontendUrl
    }
  })
})

describe('CSRF Secure cookie flag when the gateway replaces Host', () => {
  const marker = Symbol.for('@stacksjs/router:csrf-secure-transport')
  const saved = { app: process.env.APP_URL, frontend: process.env.FRONTEND_APP_URL }

  beforeEach(() => {
    process.env.APP_URL = 'https://store.example.com'
    delete process.env.FRONTEND_APP_URL
  })

  afterEach(() => {
    if (saved.app === undefined)
      delete process.env.APP_URL
    else
      process.env.APP_URL = saved.app
    if (saved.frontend === undefined)
      delete process.env.FRONTEND_APP_URL
    else
      process.env.FRONTEND_APP_URL = saved.frontend
  })

  function cookieFor(headers: Record<string, string>): string {
    const request = new Request('http://127.0.0.1:3008/api/health', { headers })
    ;(request as unknown as Record<symbol, unknown>)[marker] = false
    return createCsrfCookie(request, token)
  }

  test.each([
    ['the app host, forwarded to a loopback upstream', { 'host': '127.0.0.1:3008', 'x-forwarded-host': 'store.example.com', 'x-forwarded-proto': 'https' }],
    ['a forwarded host with its port', { 'host': '127.0.0.1:3008', 'x-forwarded-host': 'Store.Example.com:443', 'x-forwarded-proto': 'HTTPS' }],
    ['a subdomain kept in Host', { 'host': 'api.store.example.com', 'x-forwarded-proto': 'https' }],
    ['a subdomain, forwarded', { 'host': '127.0.0.1:3008', 'x-forwarded-host': 'api.store.example.com', 'x-forwarded-proto': 'https' }],
    ['the nearest of several proxies', { 'host': '127.0.0.1:3008', 'x-forwarded-host': 'other.example.net, store.example.com', 'x-forwarded-proto': 'http, https' }],
  ])('is Secure for %s', (_name, headers) => {
    expect(cookieFor(headers)).toContain('; Secure')
  })

  test.each([
    ['a subdomain served over plain http', { 'host': 'api.store.example.com', 'x-forwarded-proto': 'http' }],
    ['a subdomain nobody says is https', { host: 'api.store.example.com' }],
    ['the app host forwarded as plain http', { 'host': '127.0.0.1:3008', 'x-forwarded-host': 'store.example.com', 'x-forwarded-proto': 'http' }],
    ['a forwarded host that is not the app', { 'host': '127.0.0.1:3008', 'x-forwarded-host': 'evil.example.net', 'x-forwarded-proto': 'https' }],
    ['a host that only ends like the app', { 'host': 'evilstore.example.com', 'x-forwarded-proto': 'https' }],
    ['a sibling of the app host', { 'host': 'other.example.com', 'x-forwarded-proto': 'https' }],
    ['localhost', { 'host': 'localhost:3008', 'x-forwarded-proto': 'https' }],
  ])('is not Secure for %s', (_name, headers) => {
    expect(cookieFor(headers)).not.toContain('; Secure')
  })

  test('is Secure when TrustProxies vouched for https, whatever the host', () => {
    const request = new Request('http://127.0.0.1:3008/api/health', { headers: { host: 'other.example.net' } })
    Object.assign(request, { [marker]: false, _forwardedProto: 'https' })
    expect(createCsrfCookie(request, token)).toContain('; Secure')
  })

  test('reaches the response of a served route', async () => {
    const router = createStacksRouter({ csrf: { enabled: true } } as any)
    router.get('/forwarded-json', () => ({ ok: true }))
    const server = await router.serve({ hostname: '127.0.0.1', port: 0 })
    try {
      const response = await fetch(`${server.url}forwarded-json`, {
        headers: { 'x-forwarded-host': 'store.example.com', 'x-forwarded-proto': 'https' },
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('set-cookie') ?? '').toMatch(/^X-CSRF-Token=.*; Secure$/)
    }
    finally {
      await server.stop(true)
    }
  })
})

describe('the cookie names CSRF treats as credentials', () => {
  test('are the ones the auth package reads', async () => {
    const { authCookieName } = await import('../../auth/src/cookie')
    const { REMEMBER_COOKIE_NAME } = await import('../../auth/src/remember-me')
    for (const name of [authCookieName(), REMEMBER_COOKIE_NAME]) {
      const headers = { authorization: 'Bearer test-credential', cookie: `${name}=abc` }
      expect(isValidCsrfRequest(new Request('http://localhost/x', { method: 'POST', headers }))).toBe(false)
    }
  })

  test('include the name an app gave its auth cookie', async () => {
    const { config } = await import('@stacksjs/config/runtime') as unknown as { config: { auth: { cookie?: { name?: string } } } }
    const before = config.auth.cookie
    const headers = { authorization: 'Bearer test-credential', cookie: 'my_app_login=abc' }
    const request = () => new Request('http://localhost/x', { method: 'POST', headers })
    expect(isValidCsrfRequest(request())).toBe(true)
    try {
      config.auth.cookie = { ...before, name: 'my_app_login' }
      expect(isValidCsrfRequest(request())).toBe(false)
    }
    finally {
      config.auth.cookie = before
    }
  })
})
