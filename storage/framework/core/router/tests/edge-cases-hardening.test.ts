import { afterEach, describe, expect, it } from 'bun:test'
import { randomBytes } from 'node:crypto'
import {
  applyCachePolicy,
  canonicalQueryRedirect,
  cdnCacheControlValue,
  createStacksRouter,
  dashboardGroupMiddleware,
  describeUnknownDashboardGroups,
  EncryptedSessionStore,
  ifNoneMatchMatches,
  provideMiddleware,
  rateLimit,
  resetRateLimiters,
  resolveDashboardAccess,
  signUrl,
  verifySignedUrl,
} from '../src'
import { __resetSecurityHeadersCache, applySecurityHeaders } from '../src/security-headers'
import { scaledLimit } from '../src/security-settings'
import { clearMiddlewareCache } from '../src/stacks-router'

const prevAppKey = process.env.APP_KEY
const prevAppUrl = process.env.APP_URL
const prevAppEnv = process.env.APP_ENV
const prevCsp = process.env.STACKS_CSP
const prevCspRo = process.env.STACKS_CSP_REPORT_ONLY
const prevScale = process.env.STACKS_RATE_LIMIT_SCALE

afterEach(() => {
  __resetSecurityHeadersCache()
  resetRateLimiters()
  clearMiddlewareCache()
  if (prevAppKey === undefined) delete process.env.APP_KEY
  else process.env.APP_KEY = prevAppKey
  if (prevAppUrl === undefined) delete process.env.APP_URL
  else process.env.APP_URL = prevAppUrl
  if (prevAppEnv === undefined) delete process.env.APP_ENV
  else process.env.APP_ENV = prevAppEnv
  if (prevCsp === undefined) delete process.env.STACKS_CSP
  else process.env.STACKS_CSP = prevCsp
  if (prevCspRo === undefined) delete process.env.STACKS_CSP_REPORT_ONLY
  else process.env.STACKS_CSP_REPORT_ONLY = prevCspRo
  if (prevScale === undefined) delete process.env.STACKS_RATE_LIMIT_SCALE
  else process.env.STACKS_RATE_LIMIT_SCALE = prevScale
})

describe('@stacksjs/router — security & protocol hardening', () => {
  it('blocks protocol-relative open redirects in canonicalQueryRedirect and hardens ETag/CDN cache validation', async () => {
    const evilReq = new Request('https://app.example.com//evil.com?b=2&a=1')
    const redir = canonicalQueryRedirect(evilReq, {})
    expect(redir?.status).toBe(308)
    const loc = redir?.headers.get('location') ?? ''
    expect(loc).toBe('/evil.com?a=1&b=2')
    expect(loc.startsWith('//')).toBe(false)

    // Non-GET/HEAD requests are never redirected
    expect(canonicalQueryRedirect(new Request('https://app.example.com/search?b=2&a=1', { method: 'POST' }), {})).toBeUndefined()

    // Quoted ETags containing commas must match per RFC 9110; empty ETag never matches
    expect(ifNoneMatchMatches('"v1,2", "v3"', '"v1,2"')).toBe(true)
    expect(ifNoneMatchMatches('W/"a,b"', '"a,b"')).toBe(true)
    expect(ifNoneMatchMatches('""', '')).toBe(false)
    expect(ifNoneMatchMatches('   ', '')).toBe(false)

    // cdnCacheControlValue rejects negative / NaN staleWhileRevalidate and staleIfError
    expect(() => cdnCacheControlValue({ sMaxAge: 60, staleWhileRevalidate: -1 })).toThrow(RangeError)
    expect(() => cdnCacheControlValue({ sMaxAge: 60, staleWhileRevalidate: Number.NaN })).toThrow(RangeError)
    expect(() => cdnCacheControlValue({ sMaxAge: 60, staleIfError: -5 })).toThrow(RangeError)

    // applyCachePolicy downgrades shared policy to private on auth cookies and emits Vary: Cookie
    const authCookieRes = await applyCachePolicy(
      new Request('https://app.example.com/feed', { headers: { Cookie: 'stacks_session=abc' } }),
      new Response('private-feed', { status: 200 }),
      { public: true, sMaxAge: 300, tags: ['feed'] },
    )
    expect(authCookieRes.headers.get('cache-control')).toContain('private')
    expect(authCookieRes.headers.get('cdn-cache-control')).toBeNull()
    expect(authCookieRes.headers.get('cache-tag')).toBeNull()
    expect(authCookieRes.headers.get('vary')).toContain('Cookie')
  })

  it('rejects protocol-relative URLs in verifySignedUrl and enforces relative vs absolute signature modes', () => {
    process.env.APP_KEY = '0123456789abcdef0123456789abcdef'
    process.env.APP_URL = 'https://app.example.com'

    const relSigned = signUrl('/unsubscribe/42?topic=news', { ttl: 300, absolute: false })
    expect(relSigned.startsWith('/unsubscribe/42?')).toBe(true)
    expect(verifySignedUrl(relSigned)).toEqual({ valid: true })
    expect(verifySignedUrl(relSigned, { absolute: false })).toEqual({ valid: true })
    // Requiring absolute must reject a relative-only signature
    expect(verifySignedUrl(relSigned, { absolute: true })).toEqual({ valid: false, reason: 'invalid-signature' })

    // Protocol-relative URL reusing a relative signature's query MUST be rejected
    const qs = relSigned.slice(relSigned.indexOf('?'))
    expect(verifySignedUrl(`//evil.example.com/unsubscribe/42${qs}`)).toEqual({ valid: false, reason: 'invalid-signature' })
    expect(verifySignedUrl(`/\\evil.example.com/unsubscribe/42${qs}`)).toEqual({ valid: false, reason: 'invalid-signature' })
  })

  it('prevents cross-SID ciphertext transplant attacks in EncryptedSessionStore', async () => {
    const backing = new Map<string, unknown>()
    const inner = {
      get: async (sid: string) => (backing.get(sid) as any) ?? null,
      set: async (sid: string, val: unknown) => { backing.set(sid, val) },
      destroy: async (sid: string) => { backing.delete(sid) },
      all: async () => Object.fromEntries(backing.entries()),
    }
    const key = `base64:${randomBytes(32).toString('base64')}`
    const store = new EncryptedSessionStore(inner as any, { appKey: key })

    await store.set('victim-sid', { id: 'victim-sid', userId: 1, role: 'admin' } as any)
    const victimEnvelope = backing.get('victim-sid') as Record<string, unknown>

    // Attacker transplants victim's ciphertext into attacker's SID slot
    backing.set('attacker-sid', { ...victimEnvelope, id: 'attacker-sid' })

    // Victim's own SID decrypts cleanly (without exposing internal __stacks_sid)
    const victimRecovered = await store.get('victim-sid')
    expect(victimRecovered).toEqual({ id: 'victim-sid', userId: 1, role: 'admin' } as any)
    expect('__stacks_sid' in (victimRecovered as any)).toBe(false)

    // Transplanted ciphertext under attacker-sid MUST fail and return null
    expect(await store.get('attacker-sid')).toBeNull()
  })

  it('guards scaledLimit against NaN/negative/Infinity and enforces isolated rateLimit buckets with Retry-After', async () => {
    expect(scaledLimit(Number.NaN)).toBe(1)
    expect(scaledLimit(-10)).toBe(1)
    expect(scaledLimit(0)).toBe(1)
    expect(scaledLimit(Number.POSITIVE_INFINITY)).toBe(1)

    process.env.STACKS_RATE_LIMIT_SCALE = 'not-a-number'
    expect(scaledLimit(5)).toBe(5)

    // Invalid period and non-positive TTL throw
    await expect(rateLimit('bad-period', 5).per('century' as any)).rejects.toThrow(/unknown period/i)
    await expect(rateLimit('bad-ttl', 5).over(0)).rejects.toThrow(/positive number/i)
    await expect(rateLimit('bad-ttl', 5).over(Number.NaN)).rejects.toThrow(/positive number/i)

    // Key isolation + 429 HttpError with Retry-After header
    const key = `hardening-rl-${Date.now()}`
    await rateLimit(key, 2, { identity: 'user-a' }).over(30)
    await rateLimit(key, 2, { identity: 'user-a' }).over(30)
    // Different identity has an independent quota
    await rateLimit(key, 2, { identity: 'user-b' }).over(30)

    let caught: unknown
    try {
      await rateLimit(key, 2, { identity: 'user-a' }).over(30)
    }
    catch (err) {
      caught = err
    }
    expect(caught).toBeTruthy()
    expect((caught as { status?: number }).status).toBe(429)
    expect((caught as { headers?: Record<string, string> }).headers).toBeTruthy()
  })

  it('enforces route precedence (static vs param vs wildcard), middleware short-circuit, error propagation, and HEAD handling', async () => {
    const router = createStacksRouter({ csrf: false })
    provideMiddleware({
      Block403Hardening: async () => ({
        default: {
          name: 'block-403-hardening',
          handle: () => {
            throw new Response('blocked', { status: 403 })
          },
        },
      }),
    })
    router.get('/items/special', () => 'static-wins')
    router.get('/items/{id}', (req: any) => `param:${req.params.id}`)
    router.get('/files/*', () => 'wildcard')
    router.get('/short-circuit', () => 'handler-should-not-run').middleware('Block403Hardening' as any)
    router.get('/throws', () => { throw new Error('boom-secret') })

    const rStatic = await router.handleRequest(new Request('http://localhost/items/special'))
    expect(await rStatic.json()).toBe('static-wins')

    const rParam = await router.handleRequest(new Request('http://localhost/items/42'))
    expect(await rParam.json()).toBe('param:42')

    const rWild = await router.handleRequest(new Request('http://localhost/files/a/b/c.txt'))
    expect(await rWild.json()).toBe('wildcard')

    const rShort = await router.handleRequest(new Request('http://localhost/short-circuit'))
    expect(rShort.status).toBe(403)
    expect(await rShort.text()).toBe('blocked')

    const rErr = await router.handleRequest(new Request('http://localhost/throws'))
    expect(rErr.status).toBe(500)

    // Verify HEAD returns 200 with empty body over HTTP transport
    const server = await router.serve({ port: 0, hostname: '127.0.0.1' })
    try {
      const rHead = await fetch(`http://127.0.0.1:${server.port}/items/special`, { method: 'HEAD' })
      expect(rHead.status).toBe(200)
      expect(await rHead.text()).toBe('')
    }
    finally {
      await server.stop(true)
    }
  })

  it('validates dashboard access groups, unknown prefixes, and router security header precedence', () => {
    const access = resolveDashboardAccess({
      '/api/commerce': ['admin', '  ', 'ops'],
      '/cms': [], // empty list does not lock out
      '/typo-group': ['admin'],
    })
    expect(access.roles.get('/api/commerce')).toEqual(['admin', 'ops'])
    expect(access.roles.has('/cms')).toBe(false)
    expect(access.unknown).toEqual(['/typo-group'])
    expect(dashboardGroupMiddleware('/api/commerce', access)).toEqual(['auth', 'role:admin,ops'])
    expect(dashboardGroupMiddleware('/cms', access)).toEqual(['auth'])
    expect(describeUnknownDashboardGroups(access.unknown)).toContain('/typo-group')
    expect(describeUnknownDashboardGroups([])).toBeNull()

    // Non-object / array input returns empty safely
    expect(resolveDashboardAccess(['bad']).roles.size).toBe(0)
    expect(resolveDashboardAccess(null).roles.size).toBe(0)

    // Security headers: STACKS_CSP wins over STACKS_CSP_REPORT_ONLY; HSTS only in production; existing headers preserved
    process.env.APP_ENV = 'production'
    process.env.STACKS_CSP = "default-src 'self'"
    process.env.STACKS_CSP_REPORT_ONLY = "default-src 'none'"
    __resetSecurityHeadersCache()
    const headers = new Headers({ 'X-Frame-Options': 'DENY' })
    applySecurityHeaders(headers)
    expect(headers.get('x-frame-options')).toBe('DENY')
    expect(headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains')
    expect(headers.get('content-security-policy')).toBe("default-src 'self'")
    expect(headers.get('content-security-policy-report-only')).toBeNull()
  })
})
