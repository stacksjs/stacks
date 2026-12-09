import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import MeAction from '../../storage/framework/defaults/app/Actions/Dashboard/Auth/MeAction'
import {
  createIdempotencyMiddleware,
  MemoryIdempotencyStore,
  resetIdempotencyStore,
} from '../../storage/framework/defaults/app/Middleware/IdempotencyKey'
import { normalizeTrustedProxyHeaders } from '../../storage/framework/defaults/app/Middleware/TrustProxies'
import { socialSignInHref } from '../../storage/framework/defaults/functions/auth-return'

const ROOT = resolve(import.meta.dir, '../..')

describe('wave 2 dashboard, auth views, and middleware hardening (#173-#177, #194)', () => {
  const origAppEnv = process.env.APP_ENV
  const origAppUrl = process.env.APP_URL

  afterEach(() => {
    process.env.APP_ENV = origAppEnv
    process.env.APP_URL = origAppUrl
    resetIdempotencyStore()
  })

  test('#173: dashboard-api.ts awaits app config/dashboard.ts before resolving access', () => {
    const src = readFileSync(resolve(ROOT, 'storage/framework/defaults/routes/dashboard-api.ts'), 'utf8')
    expect(src).toContain('projectPath(\'config/dashboard.ts\')')
    expect(src).toContain('resolveDashboardAccess(configured ?? config.dashboard?.access)')
  })

  test('#174: login.stx and register.stx link to /auth/<provider> without /redirect', () => {
    const loginSrc = readFileSync(resolve(ROOT, 'storage/framework/defaults/resources/views/login.stx'), 'utf8')
    const registerSrc = readFileSync(resolve(ROOT, 'storage/framework/defaults/resources/views/register.stx'), 'utf8')
    // Both pages build the link through one helper, which also carries where
    // the sign-in was asked to return to (05950b83af).
    expect(loginSrc).toContain('socialSignInHref(provider.name')
    expect(registerSrc).toContain('socialSignInHref(provider.name')
    expect(loginSrc).not.toContain('/redirect`')
    expect(registerSrc).not.toContain('/redirect`')
    expect(socialSignInHref('github', '')).toBe('/auth/github')
    expect(socialSignInHref('github', '/dashboard')).toBe('/auth/github?redirect_to=%2Fdashboard')
  })

  test('#175: MeAction emits localDev flag and auth store gates unauthenticated admin/dev on localDev', async () => {
    process.env.APP_ENV = 'production'
    process.env.APP_URL = 'https://prod.example.com'
    const prodRes = await MeAction.handle({
      user: async () => null,
      headers: new Headers(),
    } as never) as { unauthenticated?: boolean, localDev?: boolean }
    expect(prodRes.unauthenticated).toBe(true)
    expect(prodRes.localDev).toBe(false)

    process.env.APP_ENV = 'local'
    process.env.APP_URL = 'http://localhost:3000'
    const localRes = await MeAction.handle({
      user: async () => null,
      headers: new Headers(),
    } as never) as { unauthenticated?: boolean, localDev?: boolean }
    expect(localRes.unauthenticated).toBe(true)
    expect(localRes.localDev).toBe(true)

    const authStoreSrc = readFileSync(resolve(ROOT, 'storage/framework/defaults/views/dashboard/stores/auth.ts'), 'utf8')
    expect(authStoreSrc).toContain('\'superadmin\'')
    expect(authStoreSrc).toContain('\'owner\'')
    expect(authStoreSrc).toContain('if (unauthenticated()) return localDev()')
  })

  test('#176: IdempotencyKey hashes pre-parsed body, fails closed on unreadable body, and never caches 5xx/429', async () => {
    const store = new MemoryIdempotencyStore()
    const mw = createIdempotencyMiddleware({ store })

    // 1. Pre-parsed _rawBody differs -> 422
    const req1 = new Request('https://api.example.com/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'order-1' },
    }) as Request & { _rawBody?: string }
    req1._rawBody = JSON.stringify({ amount: 100 })
    const res1 = await mw(req1, () => Response.json({ ok: true, amount: 100 }, { status: 201 }))
    expect(res1.status).toBe(201)

    const req2 = new Request('https://api.example.com/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'order-1' },
    }) as Request & { _rawBody?: string }
    req2._rawBody = JSON.stringify({ amount: 999 })
    const res2 = await mw(req2, () => Response.json({ ok: true, amount: 999 }, { status: 201 }))
    expect(res2.status).toBe(422)

    // 2. Consumed/unreadable body stream with no pre-parsed body -> throws 400
    const consumedReq = new Request('https://api.example.com/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'order-consumed' },
      body: JSON.stringify({ amount: 50 }),
    })
    await consumedReq.text()
    await expect(mw(consumedReq, () => Response.json({ ok: true }))).rejects.toThrow(/Unable to read request body/)

    // 3. 5xx and 429 are NOT cached and allow retry
    let attempts = 0
    const makeRetryReq = () => new Request('https://api.example.com/charges', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'charge-retry' },
      body: JSON.stringify({ cents: 500 }),
    })
    const fail503 = await mw(makeRetryReq(), () => {
      attempts++
      return Response.json({ error: 'unavailable' }, { status: 503 })
    })
    expect(fail503.status).toBe(503)

    const fail429 = await mw(makeRetryReq(), () => {
      attempts++
      return Response.json({ error: 'rate limited' }, { status: 429 })
    })
    expect(fail429.status).toBe(429)

    const ok200 = await mw(makeRetryReq(), () => {
      attempts++
      return Response.json({ ok: true }, { status: 200 })
    })
    expect(ok200.status).toBe(200)
    expect(attempts).toBe(3)

    // Subsequent call replays the 200 without invoking handler
    const replayed = await mw(makeRetryReq(), () => {
      attempts++
      return Response.json({ ok: false }, { status: 200 })
    })
    expect(replayed.status).toBe(200)
    expect(replayed.headers.get('Idempotency-Replayed')).toBe('true')
    expect(attempts).toBe(3)
  })

  test('#177: TrustProxies strips all spoofed forwarding headers when untrusted and uses rightmost hops when trusted', () => {
    const untrustedReq = new Request('http://example.com/test', {
      headers: {
        'x-forwarded-for': '1.2.3.4',
        'x-forwarded-host': 'evil.com',
        'x-forwarded-proto': 'https',
        'x-forwarded-port': '443',
        'forwarded': 'for=1.2.3.4;proto=https',
        'x-real-ip': '1.2.3.4',
        'cf-connecting-ip': '1.2.3.4',
        'true-client-ip': '1.2.3.4',
        'x-client-ip': '1.2.3.4',
      },
    })
    const untrustedInfo = normalizeTrustedProxyHeaders(untrustedReq, {
      proxies: ['10.0.0.0/8'],
      peerIp: '198.51.100.7',
    })
    expect(untrustedInfo.trusted).toBe(false)
    expect(untrustedInfo.clientIp).toBe('198.51.100.7')
    for (const h of [
      'x-forwarded-for',
      'x-forwarded-host',
      'x-forwarded-proto',
      'x-forwarded-port',
      'forwarded',
      'x-real-ip',
      'cf-connecting-ip',
      'true-client-ip',
      'x-client-ip',
    ]) {
      expect(untrustedReq.headers.get(h)).toBeNull()
    }

    const trustedReq = new Request('http://internal.local/test', {
      headers: {
        'x-forwarded-for': '203.0.113.1, 198.51.100.42, 10.0.0.5',
        'x-forwarded-host': 'spoofed.evil.com, app.example.com',
        'x-forwarded-proto': 'http, https',
        'x-forwarded-port': '80, 443',
      },
    })
    const trustedInfo = normalizeTrustedProxyHeaders(trustedReq, {
      proxies: ['10.0.0.0/8'],
      peerIp: '10.0.0.2',
    })
    expect(trustedInfo.trusted).toBe(true)
    expect(trustedInfo.clientIp).toBe('198.51.100.42')
    expect(trustedInfo.host).toBe('app.example.com')
    expect(trustedInfo.proto).toBe('https')
    expect(trustedInfo.port).toBe('443')
  })

  test('#194: SessionHandoffAction rotates CSRF cookie and LoginDashboard maps social_error via closed allowlist', () => {
    const handoffSrc = readFileSync(resolve(ROOT, 'storage/framework/defaults/app/Actions/Auth/SessionHandoffAction.ts'), 'utf8')
    expect(handoffSrc).toContain('createCsrfCookie(')

    const loginDashSrc = readFileSync(resolve(ROOT, 'storage/framework/defaults/resources/components/Dashboard/Auth/LoginDashboard.stx'), 'utf8')
    expect(loginDashSrc).toContain('SOCIAL_ERROR_MESSAGES')
    expect(loginDashSrc).toContain('socialErrorMessage(')
    expect(loginDashSrc).toMatch(/route\.query\.social_error/)
  })
})
