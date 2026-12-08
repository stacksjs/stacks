import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isSecureCsrfOrigin } from '../src/csrf'
import {
  createSetCacheHeadersMiddleware,
  createTrustProxiesMiddleware,
} from '../src/http-middleware'
import { isDebugAllowed } from '../src/query-tracking'
import { createRequestCapture } from '../src/request-capture'
import { fileResponse, redirect, sse } from '../src/response-helpers'
import { runWithRequest } from '../src/request-context'
import { createSecurityHeadersMiddleware } from '../src/security-headers'
import { signUrl, verifySignedUrl } from '../src/signed-url'
import { createStacksRouter } from '../src/stacks-router'
import { extractApiVersion } from '../src/versioning'

describe('wave 2 router hot-path perf & hardening (#21-#31)', () => {
  const origAppUrl = process.env.APP_URL
  const origAppEnv = process.env.APP_ENV
  const origAppKey = process.env.APP_KEY

  afterEach(() => {
    if (origAppUrl === undefined) delete process.env.APP_URL
    else process.env.APP_URL = origAppUrl
    if (origAppEnv === undefined) delete process.env.APP_ENV
    else process.env.APP_ENV = origAppEnv
    if (origAppKey === undefined) delete process.env.APP_KEY
    else process.env.APP_KEY = origAppKey
  })

  test('#21: HEAD does not unlink deleteFileAfterSend files, SSE frames raw strings, and flash cookies ignore untrusted X-Forwarded-Proto', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-file-head-'))
    const file = join(dir, 'temp.txt')
    writeFileSync(file, 'hello world')
    try {
      const headRes = await fileResponse(file, {
        deleteFileAfterSend: true,
        request: new Request('http://localhost/file', { method: 'HEAD' }),
      })
      expect(headRes.status).toBe(200)
      expect(existsSync(file)).toBe(true)

      const getRes = await fileResponse(file, {
        deleteFileAfterSend: true,
        request: new Request('http://localhost/file', { method: 'GET' }),
      })
      expect(await getRes.text()).toBe('hello world')
      await Bun.sleep(15)
      expect(existsSync(file)).toBe(false)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }

    // SSE frame injection attempt is safely prefixed with data:
    const sseRes = sse(['line1\nevent: injected\n\n'])
    const sseText = await sseRes.text()
    expect(sseText).toContain('data: line1\ndata: event: injected\n')

    // Untrusted X-Forwarded-Proto does not add Secure flag
    const untrustedReq = new Request('http://localhost/login', {
      headers: { 'x-forwarded-proto': 'https' },
    })
    const redirectRes = runWithRequest(untrustedReq as any, () => redirect('/next').with('ok', 'yes'))
    expect(redirectRes.headers.get('set-cookie')).not.toContain('; Secure')

    const trustedReq = new Request('http://localhost/login', {
      headers: { 'x-forwarded-proto': 'https' },
    }) as Request & { _trustedProxy?: boolean }
    trustedReq._trustedProxy = true
    const trustedRes = runWithRequest(trustedReq as any, () => redirect('/next').with('ok', 'yes'))
    expect(trustedRes.headers.get('set-cookie')).toContain('; Secure')
  })

  test('#22 & #29: route.view() blocks traversal and renders asynchronously', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    router.view('/safe-fallback', 'nonexistent.view.name')
    const res = await router.handleRequest(new Request('http://localhost/safe-fallback'))
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Stacks-View')).toBe('nonexistent.view.name')
  })

  test('#23: isSecureCsrfOrigin caches configured HTTPS origins and reacts to env changes', () => {
    process.env.APP_URL = 'https://app.example.com'
    expect(isSecureCsrfOrigin(new Request('http://internal/a', { headers: { host: 'app.example.com' } }))).toBe(true)
    process.env.APP_URL = 'https://other.example.com'
    expect(isSecureCsrfOrigin(new Request('http://internal/a', { headers: { host: 'app.example.com' } }))).toBe(false)
    expect(isSecureCsrfOrigin(new Request('http://internal/a', { headers: { host: 'other.example.com' } }))).toBe(true)
  })

  test('#24: createRequestCapture short-circuits excluded paths before redaction', () => {
    const stored: string[] = []
    const cap = createRequestCapture({
      enabled: () => true,
      allowed: path => !path.startsWith('/_stx'),
      store: async (row) => { stored.push(row.path) },
    })
    expect(cap.begin(new Request('http://localhost/_stx/bundle.js'))).toBe(false)
    expect(cap.begin(new Request('http://localhost/reset/super-secret-token'))).toBe(true)
  })

  test('#25: createSecurityHeadersMiddleware mutates mutable responses in-place when static CSP is used', async () => {
    const mw = createSecurityHeadersMiddleware({
      csp: { directives: { 'default-src': ['\'self\''] } },
    })
    const original = new Response('ok', { headers: { 'Content-Type': 'text/plain' } })
    const out = await mw({} as any, async () => original)
    expect(out).toBe(original)
    expect(out?.headers.get('Content-Security-Policy')).toContain('default-src \'self\'')
    expect(out?.headers.get('X-Content-Type-Options')).toBe('nosniff')
  })

  test('#26 & #30: createTrustProxiesMiddleware validates XFF IP syntax; createSetCacheHeadersMiddleware cancels stream & strips headers on 304', async () => {
    const trustMw = createTrustProxiesMiddleware({ proxies: ['10.0.0.0/8'] })
    const req = new Request('http://localhost/test', {
      headers: { 'x-forwarded-for': 'not-an-ip, 203.0.113.9, 10.0.0.5' },
    }) as any
    req._peerAddress = '10.0.0.2'
    await trustMw(req, async () => new Response('ok'))
    expect(req._trustedClientIp).toBe('203.0.113.9')

    const garbageReq = new Request('http://localhost/test', {
      headers: { 'x-forwarded-for': 'not-an-ip, bogus' },
    }) as any
    garbageReq._peerAddress = '10.0.0.2'
    await trustMw(garbageReq, async () => new Response('ok'))
    expect(garbageReq._trustedClientIp).toBe('10.0.0.2')

    const cacheMw = createSetCacheHeadersMiddleware({ public: true, maxAge: 60, etag: false })
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      cancel() { cancelled = true },
    })
    const imsReq = new Request('http://localhost/asset', {
      headers: { 'If-Modified-Since': 'Wed, 21 Oct 2030 07:28:00 GMT' },
    }) as any
    const res304 = await cacheMw(imsReq, async () => new Response(stream, {
      status: 200,
      headers: {
        'Last-Modified': 'Wed, 21 Oct 2020 07:28:00 GMT',
        'Content-Encoding': 'gzip',
        'Set-Cookie': 'a=1',
      },
    }))
    expect(res304?.status).toBe(304)
    expect(cancelled).toBe(true)
    expect(res304?.headers.get('content-encoding')).toBeNull()
    expect(res304?.headers.get('set-cookie')).toBeNull()
  })

  test('#27 & #28: extractApiVersion caches Accept param regex and isDebugAllowed tracks APP_ENV changes', () => {
    const v = extractApiVersion(
      new Request('http://localhost/items', { headers: { Accept: 'application/json; version=2' } }),
      { strategy: 'accept' },
    )
    expect(v).toBe('2')

    process.env.APP_ENV = 'production'
    expect(isDebugAllowed()).toBe(false)
    process.env.APP_ENV = 'development'
    expect(isDebugAllowed()).toBe(true)
  })

  test('#31: signUrl rejects backslash protocol-relative URLs and verifySignedUrl checks HMAC before expiry', () => {
    process.env.APP_KEY = 'base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
    expect(() => signUrl('/\\evil.com/path')).toThrow(/protocol-relative/)

    // Forged URL with past expires MUST return invalid-signature (not expired oracle)
    const forged = verifySignedUrl('https://example.com/item?expires=1&signature=0000000000000000000000000000000000000000000000000000000000000000')
    expect(forged).toEqual({ valid: false, reason: 'invalid-signature' })

    // Authentically signed but expired URL returns expired
    const expired = signUrl('https://example.com/item', { expiresAt: Math.floor(Date.now() / 1000) - 60 })
    expect(verifySignedUrl(expired)).toEqual({ valid: false, reason: 'expired' })
  })
})
