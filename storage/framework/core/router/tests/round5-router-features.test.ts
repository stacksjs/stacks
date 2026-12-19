import { afterEach, describe, expect, it } from 'bun:test'
import { config, overrides } from '@stacksjs/config/runtime'
import { decryptCookie } from '@stacksjs/security'
import {
  buildCspHeader,
  CacheRateLimitStorage,
  clearMiddlewareCache,
  createApiVersionMiddleware,
  createCspReportHandler,
  createSecurityHeadersMiddleware,
  createStacksRouter,
  cspNonce,
  dashboardGroupMiddleware,
  getCspNonce,
  listRegisteredRoutes,
  provideMiddleware,
  resetRouterIdempotencyStore,
  resetSharedRateLimitStorage,
  resolveDashboardAccess,
  runWithCspNonce,
  sharedRateLimitStorage,
  stampHtmlCspNonces,
} from '../src/index'

const TEST_KEY = 'base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
const originalCacheOverride = (overrides as Record<string, unknown>).cache

afterEach(() => {
  clearMiddlewareCache()
  resetRouterIdempotencyStore()
  resetSharedRateLimitStorage()
  delete (globalThis as { Auth?: unknown }).Auth
  delete process.env.APP_ENV
  if (originalCacheOverride === undefined)
    delete (overrides as Record<string, unknown>).cache
  else
    (overrides as Record<string, unknown>).cache = originalCacheOverride
})

describe('Router post-response security middleware hooks', () => {
  it('consumes _encryptCookiesOptions and encrypts non-exempt Set-Cookie headers', async () => {
    provideMiddleware({
      'test.encrypt.cookies': async () => ({
        default: {
          handle: (req: any) => {
            req._encryptCookiesOptions = {
              mode: 'encrypt',
              key: TEST_KEY,
              except: ['X-CSRF-Token', 'public_pref'],
            }
          },
        },
      }),
    })

    const router = createStacksRouter({ csrf: false })
    router.get('/set-cookies', () => {
      const headers = new Headers({ 'Content-Type': 'application/json' })
      headers.append('Set-Cookie', 'session_id=secret-user-42; Path=/; HttpOnly')
      headers.append('Set-Cookie', 'public_pref=dark; Path=/')
      headers.append('Set-Cookie', 'old_cookie=; Path=/; Max-Age=0')
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers })
    }).middleware('test.encrypt.cookies' as any)

    const res = await router.handleRequest(new Request('http://localhost/set-cookies'))
    expect(res.status).toBe(200)

    const cookies = res.headers.getSetCookie()
    const sessionCookie = cookies.find(c => c.startsWith('session_id='))!
    const publicCookie = cookies.find(c => c.startsWith('public_pref='))!
    const deletedCookie = cookies.find(c => c.startsWith('old_cookie='))!

    expect(sessionCookie).toBeDefined()
    expect(sessionCookie).not.toContain('secret-user-42')
    const encryptedVal = sessionCookie.slice('session_id='.length, sessionCookie.indexOf(';'))
    const decrypted = await decryptCookie('session_id', encryptedVal, { key: TEST_KEY })
    expect(decrypted).toBe('secret-user-42')

    expect(publicCookie).toBe('public_pref=dark; Path=/')
    expect(deletedCookie).toBe('old_cookie=; Path=/; Max-Age=0')
  })

  it('consumes _cacheHeadersOptions and emits Cache-Control, ETag, Last-Modified, and 304', async () => {
    const lastMod = 'Wed, 21 Oct 2025 07:28:00 GMT'
    provideMiddleware({
      'test.cache.headers': async () => ({
        default: {
          handle: (req: any) => {
            req._cacheHeadersOptions = {
              public: true,
              maxAge: 300,
              etag: true,
              lastModified: lastMod,
            }
          },
        },
      }),
    })

    const router = createStacksRouter({ csrf: false })
    router.get('/feed', () => ({ items: [1, 2, 3] })).middleware('test.cache.headers' as any)

    const res1 = await router.handleRequest(new Request('http://localhost/feed'))
    expect(res1.status).toBe(200)
    expect(res1.headers.get('cache-control')).toBe('public, max-age=300')
    expect(res1.headers.get('last-modified')).toBe(lastMod)
    const etag = res1.headers.get('etag')
    expect(etag).toMatch(/^W\/".+"$/)

    // Conditional If-None-Match -> 304 Not Modified
    const res2 = await router.handleRequest(new Request('http://localhost/feed', {
      headers: { 'If-None-Match': etag! },
    }))
    expect(res2.status).toBe(304)

    // Conditional If-Modified-Since -> 304 Not Modified
    const res3 = await router.handleRequest(new Request('http://localhost/feed', {
      headers: { 'If-Modified-Since': lastMod },
    }))
    expect(res3.status).toBe(304)
  })

  it('consumes _idempotencyContext, caches/replays responses, and strips Set-Cookie headers', async () => {
    let handlerCalls = 0
    provideMiddleware({
      'test.idempotent': async () => ({
        default: {
          handle: async (req: any) => {
            const key = req.headers.get('Idempotency-Key')
            if (!key)
              return
            const body = await req.clone().text()
            req._idempotencyContext = {
              key,
              storageKey: `POST:/orders:${key}`,
              fingerprint: `fp:${body}`,
              ttlSeconds: 60,
            }
          },
        },
      }),
    })

    const router = createStacksRouter({ csrf: false })
    router.post('/orders', () => {
      handlerCalls++
      const headers = new Headers({ 'Content-Type': 'application/json' })
      headers.append('Set-Cookie', 'ephemeral_session=should_not_replay; Path=/; HttpOnly')
      return new Response(JSON.stringify({ orderId: handlerCalls }), { status: 201, headers })
    }).middleware('test.idempotent' as any)

    // First request runs handler
    const r1 = await router.handleRequest(new Request('http://localhost/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'ord-123', 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 50 }),
    }))
    expect(r1.status).toBe(201)
    expect(r1.headers.get('Idempotency-Key')).toBe('ord-123')
    expect(r1.headers.get('Idempotency-Replayed')).toBeNull()
    expect(r1.headers.getSetCookie().some(c => c.includes('ephemeral_session'))).toBe(true)
    expect(await r1.json()).toEqual({ orderId: 1 })
    expect(handlerCalls).toBe(1)

    // Second identical request replays cached response WITHOUT Set-Cookie and WITHOUT re-running handler
    const r2 = await router.handleRequest(new Request('http://localhost/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'ord-123', 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 50 }),
    }))
    expect(r2.status).toBe(201)
    expect(r2.headers.get('Idempotency-Key')).toBe('ord-123')
    expect(r2.headers.get('Idempotency-Replayed')).toBe('true')
    expect(r2.headers.getSetCookie()).toEqual([])
    expect(await r2.json()).toEqual({ orderId: 1 })
    expect(handlerCalls).toBe(1)

    // Third request with same key but different payload -> 422
    const r3 = await router.handleRequest(new Request('http://localhost/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'ord-123', 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 999 }),
    }))
    expect(r3.status).toBe(422)
    expect(handlerCalls).toBe(1)
  })

  it('consumes rotated remember cookie via consumeRotatedRememberCookie() on global Auth', async () => {
    let pending: string | undefined = 'stacks_remember=7|rotated-xyz; Path=/; HttpOnly'
    let consumeCalls = 0
    ;(globalThis as { Auth?: unknown }).Auth = {
      consumeRotatedRememberCookie: () => {
        consumeCalls++
        const val = pending
        pending = undefined
        return val
      },
    }

    const router = createStacksRouter({ csrf: false })
    router.get('/profile', () => ({ ok: true }))

    const r1 = await router.handleRequest(new Request('http://localhost/profile'))
    expect(r1.headers.getSetCookie()).toContain('stacks_remember=7|rotated-xyz; Path=/; HttpOnly')
    expect(consumeCalls).toBe(1)

    const r2 = await router.handleRequest(new Request('http://localhost/profile'))
    expect(r2.headers.getSetCookie()).toEqual([])
  })
})

describe('API Versioning & RFC 9745 / RFC 8594 Deprecation', () => {
  it('supports route.version() and .deprecate() with RFC 9745/8594 headers and OpenAPI metadata', async () => {
    const router = createStacksRouter({ csrf: false })
    router.version('v1', {
      deprecate: {
        since: '2026-01-01T00:00:00.000Z',
        sunset: '2027-06-01T00:00:00.000Z',
        successor: '/v2/widgets',
        docsUrl: 'https://docs.example.com/migration/v2',
      },
    }, () => {
      router.get('/widgets', req => ({ version: req.apiVersion }))
    })

    const res = await router.handleRequest(new Request('http://localhost/v1/widgets'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ version: 'v1' })
    expect(res.headers.get('Deprecation')).toBe(`@${Math.floor(Date.parse('2026-01-01T00:00:00.000Z') / 1000)}`)
    expect(res.headers.get('Sunset')).toBe(new Date('2027-06-01T00:00:00.000Z').toUTCString())
    expect(res.headers.get('Link')).toContain('</v2/widgets>; rel="successor-version"')
    expect(res.headers.get('Link')).toContain('<https://docs.example.com/migration/v2>; rel="deprecation"')

    const registered = listRegisteredRoutes().find(r => r.path === '/v1/widgets')
    expect(registered?.version).toBe('v1')
    expect(registered?.deprecation?.deprecated).toBe(true)
    expect(registered?.deprecation?.sunsetHttpDate).toBe(new Date('2027-06-01T00:00:00.000Z').toUTCString())
  })

  it('extracts API version via uri, header, and accept strategies and rejects unsupported versions', async () => {
    const headerMw = createApiVersionMiddleware({
      strategy: 'header',
      header: 'X-API-Version',
      defaultVersion: 'v2',
      supported: ['v1', 'v2'],
      deprecated: { v1: { sunset: '2027-01-01T00:00:00Z', successor: '/v2' } },
    })

    const req1 = new Request('http://localhost/items', { headers: { 'X-API-Version': 'v1' } }) as any
    const res1 = await headerMw(req1, async () => new Response('ok'))
    expect(req1.apiVersion).toBe('v1')
    expect(res1?.headers.get('Deprecation')).toBe('true')
    expect(res1?.headers.get('Sunset')).toBe(new Date('2027-01-01T00:00:00Z').toUTCString())

    const reqBad = new Request('http://localhost/items', { headers: { 'X-API-Version': 'v99' } }) as any
    const resBad = await headerMw(reqBad, async () => new Response('ok'))
    expect(resBad?.status).toBe(400)

    const acceptMw = createApiVersionMiddleware({
      strategy: 'accept',
      supported: ['v1', 'v2'],
    })
    const reqAccept = new Request('http://localhost/items', {
      headers: { Accept: 'application/vnd.stacks.v2+json' },
    }) as any
    const resAccept = await acceptMw(reqAccept, async () => new Response('ok'))
    expect(reqAccept.apiVersion).toBe('v2')
    expect(resAccept?.status).toBe(200)

    const uriMw = createApiVersionMiddleware({ strategy: 'uri', supported: ['v1', 'v2'] })
    const reqUri = new Request('http://localhost/api/v2/users') as any
    await uriMw(reqUri, async () => new Response('ok'))
    expect(reqUri.apiVersion).toBe('v2')
  })
})

describe('Per-request CSP Nonce Builder, Security Headers Middleware & Report Handler', () => {
  it('generates 128-bit base64url nonces, composes presets, and stamps HTML tags', () => {
    expect(getCspNonce()).toBeUndefined()
    expect(cspNonce()).toBe('')

    runWithCspNonce(() => {
      const nonce = getCspNonce()!
      expect(nonce).toMatch(/^[A-Za-z0-9_-]{22}$/)
      expect(cspNonce()).toBe(nonce)

      const header = buildCspHeader({
        presets: ['stx', 'stripe', 'turnstile', 'analytics'],
        reportUri: '/_csp-report',
      })
      expect(header).toContain(`'nonce-${nonce}'`)
      expect(header).toContain('https://js.stripe.com')
      expect(header).toContain('https://challenges.cloudflare.com')
      expect(header).toContain('https://plausible.io')
      expect(header).toContain('report-uri /_csp-report')

      const html = '<html><head><style>.a{}</style></head><body><script>alert(1)</script><script nonce="existing">ok()</script></body></html>'
      const stamped = stampHtmlCspNonces(html)
      expect(stamped).toContain(`<style nonce="${nonce}">.a{}</style>`)
      expect(stamped).toContain(`<script nonce="${nonce}">alert(1)</script>`)
      expect(stamped).toContain('<script nonce="existing">ok()</script>')
    })
  })

  it('applies full security headers middleware including CSP nonce stamping, Permissions-Policy, COOP/CORP/COEP, HSTS, and Reporting-Endpoints', async () => {
    const mw = createSecurityHeadersMiddleware({
      csp: { presets: ['stx', 'stripe'], reportTo: 'csp', stampHtmlNonces: true },
      permissionsPolicy: { camera: [], microphone: [], geolocation: ['self'] },
      coop: 'same-origin',
      corp: 'same-origin',
      coep: 'credentialless',
      hsts: { maxAge: 63072000, includeSubDomains: true, preload: true },
      reportingEndpoints: { csp: '/_csp-report' },
    })

    let innerNonce: string | undefined
    const res = await mw(new Request('https://app.test/') as any, async () => {
      innerNonce = getCspNonce()
      return new Response('<script>boot()</script>', {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      })
    })

    expect(innerNonce).toBeDefined()
    expect(res?.headers.get('Content-Security-Policy')).toContain(`'nonce-${innerNonce}'`)
    expect(res?.headers.get('Permissions-Policy')).toBe('camera=(), microphone=(), geolocation=(self)')
    expect(res?.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin')
    expect(res?.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin')
    expect(res?.headers.get('Cross-Origin-Embedder-Policy')).toBe('credentialless')
    expect(res?.headers.get('Strict-Transport-Security')).toBe('max-age=63072000; includeSubDomains; preload')
    expect(res?.headers.get('Reporting-Endpoints')).toBe('csp="/_csp-report"')
    expect(await res?.text()).toBe(`<script nonce="${innerNonce}">boot()</script>`)
  })

  it('handles legacy and Reporting API CSP violation reports safely with size bounds', async () => {
    const received: any[] = []
    const handler = createCspReportHandler({
      maxBytes: 512,
      onReport: r => received.push(r),
    })

    const legacyRes = await handler(new Request('http://localhost/_csp-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/csp-report' },
      body: JSON.stringify({
        'csp-report': {
          'document-uri': 'https://app.test/',
          'blocked-uri': 'https://evil.example/x.js',
          'violated-directive': 'script-src',
        },
      }),
    }))
    expect(legacyRes.status).toBe(204)
    expect(received).toHaveLength(1)
    expect(received[0].blockedUri).toBe('https://evil.example/x.js')

    const tooLarge = await handler(new Request('http://localhost/_csp-report', {
      method: 'POST',
      body: 'x'.repeat(1024),
    }))
    expect(tooLarge.status).toBe(413)

    const badJson = await handler(new Request('http://localhost/_csp-report', {
      method: 'POST',
      body: '{not-valid-json',
    }))
    expect(badJson.status).toBe(400)
  })
})

describe('Non-Redis CacheRateLimitStorage & Dashboard Access Default Hardening', () => {
  it('counts and resets across workers via CacheRateLimitStorage', async () => {
    const backing = new Map<string, unknown>()
    const fakeCache = {
      get: async <T>(k: string) => backing.get(k) as T | undefined,
      set: async (k: string, v: unknown) => { backing.set(k, v) },
      del: async (k: string) => { backing.delete(k) },
    }

    const worker1 = new CacheRateLimitStorage(fakeCache, { keyPrefix: 'test:rl:' })
    const worker2 = new CacheRateLimitStorage(fakeCache, { keyPrefix: 'test:rl:' })

    const r1 = await worker1.increment('ip:1.2.3.4', 60_000)
    const r2 = await worker2.increment('ip:1.2.3.4', 60_000)
    expect(r1.count).toBe(1)
    expect(r2.count).toBe(2)
    expect(await worker1.getCount('ip:1.2.3.4')).toBe(2)

    await worker2.reset('ip:1.2.3.4')
    expect(await worker1.getCount('ip:1.2.3.4')).toBe(0)
  })

  it('resolves sharedRateLimitStorage for database/sqlite cache drivers', async () => {
    ;(config as Record<string, unknown>).cache = { driver: 'sqlite', prefix: 'app' }
    resetSharedRateLimitStorage()
    const storage = await sharedRateLimitStorage()
    expect(storage).not.toBeNull()
  })

  it('defaults dashboardGroupMiddleware to admin roles in production/staging while keeping local dev & explicit overrides', () => {
    const emptyAccess = resolveDashboardAccess(undefined)
    const expected = ['auth', 'role:admin,superadmin,super-admin,owner']
    expect(dashboardGroupMiddleware('/api/commerce', emptyAccess, ['auth'], { env: 'production' })).toEqual(expected)
    expect(dashboardGroupMiddleware('/api/commerce', emptyAccess, ['auth'], { env: 'staging' })).toEqual(expected)
    expect(dashboardGroupMiddleware('/api/commerce', emptyAccess, ['auth'], { env: 'local' })).toEqual(['auth'])

    const customAccess = resolveDashboardAccess({ '/cms': ['editor'], '/ai': ['*'] })
    expect(dashboardGroupMiddleware('/cms', customAccess, ['auth'], { env: 'production' })).toEqual(['auth', 'role:editor'])
    expect(dashboardGroupMiddleware('/ai', customAccess, ['auth'], { env: 'production' })).toEqual(['auth'])
  })
})

describe('Request-level W3C traceparent propagation in StacksRouter', () => {
  it('propagates incoming traceparent to child span and emits response traceparent header', async () => {
    const router = createStacksRouter({ csrf: false })
    router.get('/traced', () => ({ ok: true }))

    const incomingTraceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    const incomingSpanId = '00f067aa0ba902b7'
    const res = await router.handleRequest(new Request('http://localhost/traced', {
      headers: { traceparent: `00-${incomingTraceId}-${incomingSpanId}-01` },
    }))

    expect(res.status).toBe(200)
    const outTp = res.headers.get('traceparent')
    expect(outTp).toMatch(new RegExp(`^00-${incomingTraceId}-[0-9a-f]{16}-01$`))
    expect(outTp).not.toBe(`00-${incomingTraceId}-${incomingSpanId}-01`)
  })

  it('does not emit traceparent when tracing is unconfigured and header is absent', async () => {
    const router = createStacksRouter({ csrf: false })
    router.get('/plain', () => ({ ok: true }))

    const res = await router.handleRequest(new Request('http://localhost/plain'))
    expect(res.status).toBe(200)
    expect(res.headers.get('traceparent')).toBeNull()
  })
})

it('Discovery varies cacheable responses by version header, including defaults and errors', async () => {
  const middleware = createApiVersionMiddleware({ strategy: 'header', header: 'X-Release', defaultVersion: 'v1', supported: ['v1'] })
  const request = new Request('http://localhost/items') as Parameters<typeof middleware>[0]
  const result = await middleware(request, async () => new Response('items', { headers: { Vary: 'Origin' } }))
  expect(result?.headers.get('Vary')).toBe('Origin, X-Release')
  request.headers.set('X-Release', 'v3')
  const error = await middleware(request, async () => new Response('unexpected'))
  expect(error?.headers.get('Vary')).toBe('X-Release')

  const accept = createApiVersionMiddleware({ strategy: 'accept' })
  for (const vary of ['*', 'Origin, accept']) {
    const unchanged = await accept(request, async () => new Response(null, { headers: { Vary: vary } }))
    expect(unchanged?.headers.get('Vary')).toBe(vary)
  }
  const redirect = await accept(request, async () => Response.redirect('http://localhost/latest'))
  expect(redirect?.headers.get('Vary')).toBe('Accept')
})
