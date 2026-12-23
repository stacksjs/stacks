import { afterEach, describe, expect, it } from 'bun:test'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { confirmPassword, resetPasswordConfirmationStore } from '@stacksjs/auth'
import { FORM_FLASH_COOKIE, sealFormFlash } from '@stacksjs/config'
import { Health } from '@stacksjs/health'
import { encryptCookie, signWebhook } from '@stacksjs/security'
import { Context } from '@stacksjs/utils'
import { installProcessLifecycle, resolveServerTimeouts } from '../src/lifecycle'
import { primitiveAutoImportEntries, primitiveModules } from '../src/primitive-imports'
import { proxyToBackend } from '../src/proxy'
import { buildStxRequestContext, runWithViewRequestScopes } from '../src/view-context'

const DEFAULTS_DIR = join(import.meta.dir, '../../../defaults')

afterEach(() => {
  Health.clear()
  resetPasswordConfirmationStore()
})

describe('global auto-imports primitiveModules wiring', () => {
  it('registers all Wave A/B helpers without duplicates or built-in collisions', () => {
    const entries = primitiveAutoImportEntries()
    const names = entries.map(e => e.as)

    // No duplicate global names
    expect(new Set(names).size).toBe(names.length)

    // Zero collisions with core JS built-ins
    const builtIns = new Set(['Error', 'Request', 'Response', 'URL', 'Map', 'Set', 'Date', 'Promise', 'Object', 'Array', 'Number', 'String', 'Symbol'])
    expect(names.filter(n => builtIns.has(n))).toEqual([])

    const expected = [
      // @stacksjs/utils
      'Context', 'defer', 'once', 'Once', 'Sleep', 'Benchmark', 'Lottery', 'Num', 'Uri', 'Process', 'Concurrency', 'CircuitBreaker', 'throwIf', 'throwUnless',
      // @stacksjs/http, queue, validation, cache, health, debugbar
      'Http', 'Bus', 'Rule', 'Password', 'FormRequest', 'cache', 'Health', 'Pulse',
      // @stacksjs/security, error-handling, collections, strings, datetime
      'encrypt', 'decrypt', 'RateLimiter', 'Limit', 'Exceptions', 'rescue', 'LazyCollection', 'Str', 'DateTime', 'now', 'CarbonPeriod', 'CarbonInterval',
    ]

    for (const symbol of expected) {
      expect(names).toContain(symbol)
    }
  })

  it('resolves every newly wired primitive from its declared module', async () => {
    const newPackages = new Set([
      '@stacksjs/utils',
      '@stacksjs/http',
      '@stacksjs/queue',
      '@stacksjs/validation/db-rules',
      '@stacksjs/validation/password',
      '@stacksjs/validation/form-request',
      '@stacksjs/cache',
      '@stacksjs/health',
      '@stacksjs/debugbar',
      '@stacksjs/security',
      '@stacksjs/error-handling',
      '@stacksjs/collections',
      '@stacksjs/strings',
      '@stacksjs/datetime',
    ])

    for (const [pkg, names] of primitiveModules) {
      if (!newPackages.has(pkg))
        continue
      const mod = await import(pkg) as Record<string, unknown>
      for (const name of names) {
        expect(mod[name]).toBeDefined()
      }
    }
  })
})

describe('resolveServerTimeouts and installProcessLifecycle', () => {
  it('resolves defaults and clamps idleTimeout to Bun supported bounds', () => {
    expect(resolveServerTimeouts({})).toEqual({
      idleTimeout: 10,
      requestTimeout: 30_000,
      proxyTimeoutMs: 30_000,
    })

    expect(resolveServerTimeouts({ idleTimeout: 999, requestTimeout: 45_000, proxyTimeoutMs: 12_000 })).toEqual({
      idleTimeout: 255,
      requestTimeout: 45_000,
      proxyTimeoutMs: 12_000,
    })

    expect(resolveServerTimeouts({ idleTimeout: -5, requestTimeout: 0, proxyTimeoutMs: Number.NaN })).toEqual({
      idleTimeout: 10,
      requestTimeout: 30_000,
      proxyTimeoutMs: 30_000,
    })
  })

  it('runs server.stop, deferred drain, shutdown hooks, onShutdown, and log flush once on SIGTERM/SIGINT', async () => {
    const target = new EventEmitter()
    const steps: string[] = []
    const exits: number[] = []

    const handle = installProcessLifecycle({
      name: 'test-api',
      processTarget: target,
      shutdownTimeoutMs: 5_000,
      server: {
        stop: async () => {
          await Bun.sleep(5)
          steps.push('server.stop')
        },
      },
      onShutdown: async (signal) => {
        steps.push(`onShutdown:${signal}`)
      },
      drainDeferred: async () => {
        await Bun.sleep(5)
        steps.push('drainDeferred')
      },
      runHooks: async () => {
        steps.push('runHooks')
      },
      flushLogs: async () => {
        steps.push('flushLogs')
      },
      exit: code => exits.push(code),
    })

    expect(handle.isShuttingDown()).toBe(false)

    // Emit SIGTERM twice + SIGINT once to prove idempotency (double-shutdown guard).
    target.emit('SIGTERM')
    target.emit('SIGTERM')
    target.emit('SIGINT')

    await handle.shutdown('SIGTERM')
    handle.dispose()

    expect(handle.isShuttingDown()).toBe(true)
    expect(steps).toContain('server.stop')
    expect(steps).toContain('onShutdown:SIGTERM')
    expect(steps).toContain('drainDeferred')
    expect(steps).toContain('runHooks')
    expect(steps[steps.length - 1]).toBe('flushLogs')
    expect(steps.filter(s => s === 'server.stop')).toHaveLength(1)
    expect(exits).toEqual([0])
  })

  it('enforces shutdownTimeoutMs deadline when a hook hangs', async () => {
    const target = new EventEmitter()
    const exits: number[] = []

    const handle = installProcessLifecycle({
      name: 'hanging-api',
      processTarget: target,
      shutdownTimeoutMs: 30,
      server: { stop: () => new Promise(() => {}) },
      drainDeferred: () => new Promise(() => {}),
      runHooks: () => new Promise(() => {}),
      flushLogs: async () => {},
      exit: code => exits.push(code),
    })

    void handle.shutdown('SIGTERM')
    await Bun.sleep(70)
    handle.dispose()

    expect(exits).toEqual([1])
  })

  it('keeps serving on unhandledRejection and flushes + exits 1 on uncaughtException', async () => {
    const target = new EventEmitter()
    const exits: number[] = []
    let flushed = 0

    const handle = installProcessLifecycle({
      name: 'error-guard',
      processTarget: target,
      shutdownTimeoutMs: 2_000,
      flushLogs: async () => { flushed++ },
      exit: code => exits.push(code),
    })

    target.emit('unhandledRejection', new Error('floating promise'))
    await Bun.sleep(10)
    expect(exits).toEqual([])

    target.emit('uncaughtException', new Error('fatal crash'))
    await Bun.sleep(20)
    handle.dispose()

    expect(flushed).toBe(1)
    expect(exits).toEqual([1])
  })
})

describe('proxyToBackend timeout handling', () => {
  it('returns 504 Gateway Timeout when an upstream hangs past timeoutMs', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const hungBackend = Bun.serve({
      port: 0,
      async fetch() {
        await held
        return new Response('too late')
      },
    })

    try {
      const req = new Request('http://frontend.test/api/slow')
      const res = await proxyToBackend(req, `http://127.0.0.1:${hungBackend.port}`, undefined, req, { timeoutMs: 40 })
      expect(res.status).toBe(504)
      expect(res.headers.get('cache-control')).toBe('no-store')
      const body = await res.json() as { error: string }
      expect(body.error).toBe('Gateway Timeout')
    }
    finally {
      release()
      hungBackend.stop(true)
    }
  })
})

describe('buildStxRequestContext and runWithViewRequestScopes', () => {
  it('populates auth, csrf, signed flash errors/old, and env', async () => {
    const appKey = 'test-view-context-key-32-chars!!'
    const sealed = sealFormFlash({
      path: '/signup',
      errors: { email: ['Email is already taken.'] },
      old: { name: 'Ada' },
      notice: 'Check your input',
      formError: 'Could not save',
      expires: Date.now() + 60_000,
    }, appKey)

    const req = new Request('http://localhost:3000/signup', {
      headers: {
        cookie: `X-CSRF-Token=existing-csrf-token; ${FORM_FLASH_COOKIE}=${sealed}`,
      },
    })

    const ctx = await buildStxRequestContext(req, {
      flashKey: appKey,
      env: 'staging',
      resolveUser: () => ({ id: 42, name: 'Ada Lovelace', email: 'ada@example.com' }),
    })

    expect(ctx.auth.check).toBe(true)
    expect(ctx.auth.guest).toBe(false)
    expect(ctx.auth.id).toBe(42)
    expect(ctx.auth.user?.name).toBe('Ada Lovelace')
    expect(ctx.csrf).toBe('existing-csrf-token')
    expect(ctx.errors).toEqual({ email: ['Email is already taken.'] })
    expect(ctx.old).toEqual({ name: 'Ada' })
    expect(ctx.notice).toBe('Check your input')
    expect(ctx.formError).toBe('Could not save')
    expect(ctx.env).toBe('staging')
  })

  it('mints a CSRF token and defaults to guest when cookies/auth are absent', async () => {
    const req = new Request('http://localhost:3000/home')
    const ctx = await buildStxRequestContext(req, {
      flashKey: null,
      resolveUser: () => null,
    })

    expect(ctx.auth).toEqual({ user: null, check: false, guest: true, id: null })
    expect(ctx.csrf).toMatch(/^[0-9a-f]{64}$/)
    expect(ctx.errors).toEqual({})
    expect(ctx.old).toEqual({})
  })

  it('isolates Context, cache memo, and feature cache scopes across concurrent view renders', async () => {
    const reqA = new Request('http://localhost:3000/page-a')
    const reqB = new Request('http://localhost:3000/page-b')

    const [resultA, resultB] = await Promise.all([
      runWithViewRequestScopes(reqA, async () => {
        Context.add('tenant', 'alpha')
        await Bun.sleep(15)
        return { path: Context.get('request.path'), tenant: Context.get('tenant') }
      }),
      runWithViewRequestScopes(reqB, async () => {
        Context.add('tenant', 'beta')
        await Bun.sleep(5)
        return { path: Context.get('request.path'), tenant: Context.get('tenant') }
      }),
    ])

    expect(resultA).toEqual({ path: '/page-a', tenant: 'alpha' })
    expect(resultB).toEqual({ path: '/page-b', tenant: 'beta' })
    expect(Context.get('tenant')).toBeUndefined()
  })
})

describe('default middleware classes and aliases', () => {
  it('registers all 9 new middleware aliases in defaults/app/Middleware.ts', async () => {
    const mod = await import(join(DEFAULTS_DIR, 'app/Middleware.ts'))
    const aliases = mod.default as Record<string, string>

    expect(aliases['encrypt.cookies']).toBe('EncryptCookies')
    expect(aliases['password.confirm']).toBe('PasswordConfirm')
    expect(aliases['trim.strings']).toBe('TrimStrings')
    expect(aliases['convert.empty.strings']).toBe('ConvertEmptyStringsToNull')
    expect(aliases['trust.proxies']).toBe('TrustProxies')
    expect(aliases['trust.hosts']).toBe('TrustHosts')
    expect(aliases.idempotent).toBe('IdempotencyKey')
    expect(aliases['cache.headers']).toBe('SetCacheHeaders')
    expect(aliases.webhook).toBe('VerifyWebhook')
  })

  it('EncryptCookies decrypts incoming cookies and encrypts outgoing Set-Cookie headers', async () => {
    const { encryptCookiesMiddleware } = await import(join(DEFAULTS_DIR, 'app/Middleware/EncryptCookies.ts'))
    const key = 'test-cookie-encryption-key-32bytes!'
    const mw = encryptCookiesMiddleware({ key, except: ['X-CSRF-Token'] })
    const encryptedVal = await encryptCookie('prefs', 'dark-mode', { key })

    const req = new Request('http://localhost/profile', {
      headers: { cookie: `prefs=${encryptedVal}; X-CSRF-Token=plain-csrf` },
    })

    let seenCookieHeader = ''
    const res = await mw(req, (innerReq) => {
      seenCookieHeader = innerReq.headers.get('cookie') || ''
      return new Response('ok', {
        headers: {
          'Set-Cookie': 'session_note=hello-world; Path=/; HttpOnly',
        },
      })
    })

    expect(seenCookieHeader).toContain('prefs=dark-mode')
    expect(seenCookieHeader).toContain('X-CSRF-Token=plain-csrf')
    const outCookie = res.headers.get('set-cookie') || ''
    expect(outCookie).toContain('session_note=e1.')
    expect(outCookie).not.toContain('hello-world')
  })

  it('PasswordConfirm rejects unconfirmed requests and passes confirmed ones', async () => {
    const { passwordConfirmMiddleware } = await import(join(DEFAULTS_DIR, 'app/Middleware/PasswordConfirm.ts'))
    const mw = passwordConfirmMiddleware({ resolveKey: () => 99 })

    const blocked = await mw(new Request('http://localhost/api/billing', { headers: { accept: 'application/json' } }), () => new Response('secret'))
    expect(blocked.status).toBe(423)

    const passwordHash = await Bun.password.hash('s3cret-pass')
    expect(await confirmPassword({ id: 99, password: passwordHash }, 's3cret-pass')).toBe(true)

    const allowed = await mw(new Request('http://localhost/api/billing', { headers: { accept: 'application/json' } }), () => new Response('secret'))
    expect(allowed.status).toBe(200)
    expect(await allowed.text()).toBe('secret')
  })

  it('TrimStrings trims strings while skipping password fields', async () => {
    const { trimInput } = await import(join(DEFAULTS_DIR, 'app/Middleware/TrimStrings.ts'))
    const result = trimInput({
      name: '  Ada Lovelace  ',
      password: '  keep-spaces  ',
      password_confirmation: '  keep-spaces  ',
      nested: { bio: '  hello  ', tags: ['  ts  ', '  bun  '] },
    })

    expect(result).toEqual({
      name: 'Ada Lovelace',
      password: '  keep-spaces  ',
      password_confirmation: '  keep-spaces  ',
      nested: { bio: 'hello', tags: ['ts', 'bun'] },
    })
  })

  it('ConvertEmptyStringsToNull recursively converts empty strings to null', async () => {
    const { convertEmptyStringsToNull } = await import(join(DEFAULTS_DIR, 'app/Middleware/ConvertEmptyStringsToNull.ts'))
    const result = convertEmptyStringsToNull({
      nickname: '',
      name: 'Ada',
      nested: { middle: '', list: ['', 'ok'] },
    }, new Set(['keepEmpty']))

    expect(result).toEqual({
      nickname: null,
      name: 'Ada',
      nested: { middle: null, list: [null, 'ok'] },
    })
  })

  it('TrustProxies normalizes forwarded headers for trusted peers and strips spoofed ones', async () => {
    const { normalizeTrustedProxyHeaders } = await import(join(DEFAULTS_DIR, 'app/Middleware/TrustProxies.ts'))

    const trustedReq = new Request('http://internal/api/test', {
      headers: {
        'x-forwarded-for': '203.0.113.5, 10.0.0.2',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'app.example.com',
      },
    })
    const trustedInfo = normalizeTrustedProxyHeaders(trustedReq, { proxies: ['10.0.0.0/8'], peerIp: '10.0.0.2' })
    expect(trustedInfo.trusted).toBe(true)
    expect(trustedInfo.proto).toBe('https')
    expect(trustedInfo.host).toBe('app.example.com')

    const overIpv6 = () => new Request('http://internal/api/test', { headers: { 'x-forwarded-for': '203.0.113.5', 'x-forwarded-proto': 'https' } })
    expect(normalizeTrustedProxyHeaders(overIpv6(), { proxies: ['2001:db8::/32'], peerIp: '2001:db8::5' }).trusted).toBe(true)
    expect(normalizeTrustedProxyHeaders(overIpv6(), { proxies: ['2001:db8::/32'], peerIp: '2001:db9::5' }).trusted).toBe(false)

    const spoofedReq = new Request('http://internal/api/test', {
      headers: {
        'x-forwarded-for': '1.2.3.4',
        'x-forwarded-proto': 'https',
      },
    })
    const untrustedInfo = normalizeTrustedProxyHeaders(spoofedReq, { proxies: ['10.0.0.0/8'], peerIp: '198.51.100.9' })
    expect(untrustedInfo.trusted).toBe(false)
    expect(spoofedReq.headers.get('x-forwarded-for')).toBeNull()
    expect(spoofedReq.headers.get('x-forwarded-proto')).toBeNull()
  })

  it('TrustHosts allows configured hosts/wildcards and rejects untrusted Host headers with 400', async () => {
    const { createTrustHostsMiddleware } = await import(join(DEFAULTS_DIR, 'app/Middleware/TrustHosts.ts'))
    const mw = createTrustHostsMiddleware({ hosts: ['example.com', '*.example.com'], allowLocalhost: false })

    const ok = await mw(new Request('http://app.example.com/test', { headers: { host: 'app.example.com' } }), () => new Response('ok'))
    expect(ok.status).toBe(200)

    const bad = await mw(new Request('http://evil.invalid/test', { headers: { host: 'evil.invalid' } }), () => new Response('ok'))
    expect(bad.status).toBe(400)
  })

  it('IdempotencyKey replays cached responses and rejects payload mismatch with 422', async () => {
    const { createIdempotencyMiddleware, MemoryIdempotencyStore } = await import(join(DEFAULTS_DIR, 'app/Middleware/IdempotencyKey.ts'))
    const mw = createIdempotencyMiddleware({ store: new MemoryIdempotencyStore() })

    let executions = 0
    const handler = async () => {
      executions++
      return Response.json({ created: executions }, { status: 201 })
    }

    const first = await mw(new Request('http://localhost/api/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'order-key-1', 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 100 }),
    }), handler)
    expect(first.status).toBe(201)
    expect(first.headers.get('idempotency-replayed')).toBeNull()
    expect(await first.json()).toEqual({ created: 1 })

    const replay = await mw(new Request('http://localhost/api/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'order-key-1', 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 100 }),
    }), handler)
    expect(replay.status).toBe(201)
    expect(replay.headers.get('idempotency-replayed')).toBe('true')
    expect(await replay.json()).toEqual({ created: 1 })
    expect(executions).toBe(1)

    const conflict = await mw(new Request('http://localhost/api/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'order-key-1', 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 999 }),
    }), handler)
    expect(conflict.status).toBe(422)
  })

  it('SetCacheHeaders emits Cache-Control + ETag and answers 304 / 412', async () => {
    const { createSetCacheHeadersMiddleware } = await import(join(DEFAULTS_DIR, 'app/Middleware/SetCacheHeaders.ts'))
    const mw = createSetCacheHeadersMiddleware('public;max_age=3600;strong_etag')

    const res1 = await mw(new Request('http://localhost/feed'), () => new Response('feed-content'))
    expect(res1.status).toBe(200)
    expect(res1.headers.get('cache-control')).toBe('public, max-age=3600')
    const etag = res1.headers.get('etag')!
    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/)

    const res304 = await mw(new Request('http://localhost/feed', { headers: { 'if-none-match': etag } }), () => new Response('feed-content'))
    expect(res304.status).toBe(304)

    const res412 = await mw(new Request('http://localhost/feed', { headers: { 'if-match': '"different-etag"' } }), () => new Response('feed-content'))
    expect(res412.status).toBe(412)
  })

  it('VerifyWebhook verifies signed webhooks, rejects invalid signatures, and deduplicates replays', async () => {
    const { createVerifyWebhookMiddleware } = await import(join(DEFAULTS_DIR, 'app/Middleware/VerifyWebhook.ts'))
    const secret = 'whsec_test_secret_123'
    const mw = createVerifyWebhookMiddleware({ provider: 'signed', secret })

    const bad = await mw(new Request('http://localhost/webhooks/test', {
      method: 'POST',
      headers: { 'x-signature': 'invalid' },
      body: '{"event":"paid"}',
    }), () => new Response('ok'))
    expect(bad.status).toBe(401)

    const payload = '{"event":"paid","id":"evt_1"}'
    const sig = signWebhook(secret, payload).header
    let handled = 0
    const good = await mw(new Request('http://localhost/webhooks/test', {
      method: 'POST',
      headers: { 'x-signature': sig, 'x-delivery-id': 'deliv-1' },
      body: payload,
    }), () => {
      handled++
      return new Response('processed')
    })
    expect(good.status).toBe(200)
    expect(await good.text()).toBe('processed')

    const duplicate = await mw(new Request('http://localhost/webhooks/test', {
      method: 'POST',
      headers: { 'x-signature': sig, 'x-delivery-id': 'deliv-1' },
      body: payload,
    }), () => {
      handled++
      return new Response('processed')
    })
    expect(duplicate.status).toBe(200)
    // The dedupe key is derived from what the signature covers (timestamp and
    // body), never from the unsigned x-delivery-id header.
    const replay = await duplicate.json() as { duplicate: boolean, deliveryId: string }
    expect(replay.duplicate).toBe(true)
    expect(replay.deliveryId).toMatch(/^signed:sha256:[0-9a-f]{64}$/)

    // So a replay with a different unsigned delivery id is still a replay.
    const renamed = await mw(new Request('http://localhost/webhooks/test', {
      method: 'POST',
      headers: { 'x-signature': sig, 'x-delivery-id': 'deliv-2' },
      body: payload,
    }), () => {
      handled++
      return new Response('processed')
    })
    expect(await renamed.json()).toEqual({ duplicate: true, deliveryId: replay.deliveryId })
    expect(handled).toBe(1)
  })
})

describe('default endpoints: /up, /health, OIDC discovery & JWKS', () => {
  it('/up returns 200 liveness JSON and /health uses @stacksjs/health registry when checks are registered', async () => {
    const { healthResponse, upResponse } = await import(join(DEFAULTS_DIR, 'app/Actions/HealthAction.ts'))

    const up = upResponse({ app: 'StacksTest' })
    expect(up.status).toBe(200)
    const upBody = await up.json() as { ok: boolean, status: string, app: string }
    expect(upBody.ok).toBe(true)
    expect(upBody.status).toBe('up')
    expect(upBody.app).toBe('StacksTest')

    Health.register({
      name: 'custom-probe',
      label: 'Custom Probe',
      run: () => ({ status: 'ok', shortSummary: 'all good' }),
    })

    const jsonRes = await healthResponse({}, new Request('http://localhost/health', { headers: { accept: 'application/json' } }))
    expect(jsonRes.status).toBe(200)
    const report = await jsonRes.json() as { ok: boolean, status: string, checks: Array<{ name: string }> }
    expect(report.ok).toBe(true)
    expect(report.status).toBe('ok')
    expect(report.checks.map(c => c.name)).toEqual(['custom-probe'])

    Health.register({
      name: 'broken-probe',
      label: 'Broken Probe',
      run: () => ({ status: 'failed', shortSummary: 'down' }),
    })
    const failing = await healthResponse({}, new Request('http://localhost/health'))
    expect(failing.status).toBe(503)
  })

  it('mounts /.well-known/openid-configuration and /.well-known/jwks.json in defaults/routes/auth.ts', () => {
    const authRoutes = readFileSync(join(DEFAULTS_DIR, 'routes/auth.ts'), 'utf8')
    expect(authRoutes).toContain('OpenIdConfigurationAction')
    expect(authRoutes).toContain('JwksAction')
    expect(authRoutes).toContain('/.well-known/openid-configuration')
    expect(authRoutes).toContain('/.well-known/jwks.json')
    expect(existsSync(join(DEFAULTS_DIR, 'app/Actions/Auth/OpenIdConfigurationAction.ts'))).toBe(true)
    expect(existsSync(join(DEFAULTS_DIR, 'app/Actions/Auth/JwksAction.ts'))).toBe(true)
  })

  it('dead commented-out core/actions/src/orm/test.ts has been removed', () => {
    expect(existsSync(join(import.meta.dir, '../../actions/src/orm/test.ts'))).toBe(false)
  })
})
