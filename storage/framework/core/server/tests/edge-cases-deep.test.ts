import { afterEach, describe, expect, it } from 'bun:test'
import { EventEmitter } from 'node:events'
import { FORM_FLASH_COOKIE, sealFormFlash } from '@stacksjs/config'
import { Context } from '@stacksjs/utils'
import {
  __resetViewSecurityHeadersCache,
  applyViewSecurityHeaders,
  buildStxRequestContext,
  installProcessLifecycle,
  isEmbeddablePath,
  pageContentSecurityPolicy,
  resolveEmbeddableRules,
  resolveServerTimeouts,
  resolveViewSecurityRules,
  runWithViewRequestScopes,
  serverRequestBodyOptions,
  servesHttpsPublicly,
} from '../src'

const prevDisableHeaders = process.env.STACKS_SECURITY_HEADERS_DISABLE
const prevShutdownGrace = process.env.SHUTDOWN_GRACE_MS

afterEach(() => {
  __resetViewSecurityHeadersCache()
  if (prevDisableHeaders === undefined) delete process.env.STACKS_SECURITY_HEADERS_DISABLE
  else process.env.STACKS_SECURITY_HEADERS_DISABLE = prevDisableHeaders
  if (prevShutdownGrace === undefined) delete process.env.SHUTDOWN_GRACE_MS
  else process.env.SHUTDOWN_GRACE_MS = prevShutdownGrace
})

describe('Server lifecycle drain, shutdown hooks, and timeout resolution edge cases', () => {
  it('resolves and clamps server timeouts safely', () => {
    expect(resolveServerTimeouts({})).toEqual({
      idleTimeout: 10,
      requestTimeout: 30_000,
      proxyTimeoutMs: 30_000,
    })

    // Clamps idleTimeout to Bun.serve's [1, 255] ceiling and floors fractional values
    expect(resolveServerTimeouts({ idleTimeout: 999, requestTimeout: 1234.9, proxyTimeoutMs: 5678.7 })).toEqual({
      idleTimeout: 255,
      requestTimeout: 1234,
      proxyTimeoutMs: 5678,
    })
    expect(resolveServerTimeouts({ idleTimeout: 0.4 })).toMatchObject({ idleTimeout: 1 })

    // Invalid / non-positive / non-finite numbers fall back to defaults
    expect(resolveServerTimeouts({
      idleTimeout: -5,
      requestTimeout: 0,
      proxyTimeoutMs: Number.NaN,
    })).toEqual({
      idleTimeout: 10,
      requestTimeout: 30_000,
      proxyTimeoutMs: 30_000,
    })
    expect(resolveServerTimeouts({ idleTimeout: Number.POSITIVE_INFINITY }).idleTimeout).toBe(10)
  })

  it('deduplicates concurrent shutdown signals, tolerates failing hooks, orders flushLogs after drain, and detaches on dispose()', async () => {
    const emitter = new EventEmitter()
    const order: string[] = []
    const exitCodes: number[] = []
    let stopCalls = 0
    let onShutdownCalls = 0

    const handle = installProcessLifecycle({
      name: 'test-api',
      processTarget: emitter,
      server: () => ({
        stop: () => {
          stopCalls++
          order.push('server.stop')
        },
      }),
      onShutdown: async (sig) => {
        onShutdownCalls++
        order.push(`onShutdown:${sig}`)
        throw new Error('non-fatal cleanup failure')
      },
      drainDeferred: async () => {
        await new Promise(resolve => setTimeout(resolve, 10))
        order.push('drainDeferred')
      },
      runHooks: async () => {
        order.push('runHooks')
      },
      flushLogs: async () => {
        order.push('flushLogs')
      },
      exit: code => exitCodes.push(code),
    })

    expect(handle.isShuttingDown()).toBe(false)

    // Triggering SIGTERM, SIGINT, and direct shutdown concurrently must execute once
    const p1 = handle.shutdown('SIGTERM')
    const p2 = handle.shutdown('SIGINT')
    emitter.emit('SIGTERM')
    emitter.emit('SIGINT')

    expect(p1).toBe(p2)
    expect(handle.isShuttingDown()).toBe(true)
    await p1

    expect(stopCalls).toBe(1)
    expect(onShutdownCalls).toBe(1)
    expect(exitCodes).toEqual([0])
    expect(order).toContain('server.stop')
    expect(order).toContain('drainDeferred')
    expect(order).toContain('runHooks')
    expect(order.at(-1)).toBe('flushLogs') // flushLogs runs after drain/hooks settle

    // dispose() removes all four listeners cleanly
    expect(emitter.listenerCount('SIGTERM')).toBe(1)
    handle.dispose()
    expect(emitter.listenerCount('SIGTERM')).toBe(0)
    expect(emitter.listenerCount('SIGINT')).toBe(0)
    expect(emitter.listenerCount('unhandledRejection')).toBe(0)
    expect(emitter.listenerCount('uncaughtException')).toBe(0)
  })

  it('enforces hard shutdownTimeoutMs deadline when a hook hangs and handles unhandledRejection vs uncaughtException', async () => {
    const emitter = new EventEmitter()
    const exitCodes: number[] = []

    const handle = installProcessLifecycle({
      name: 'hang-test',
      processTarget: emitter,
      shutdownTimeoutMs: 30,
      drainDeferred: () => new Promise<void>(() => { /* intentionally never resolves */ }),
      runHooks: async () => {},
      flushLogs: async () => {},
      exit: code => exitCodes.push(code),
    })

    // unhandledRejection must NOT shut down or exit
    emitter.emit('unhandledRejection', new Error('soft async error'))
    expect(handle.isShuttingDown()).toBe(false)
    expect(exitCodes).toEqual([])

    // Trigger shutdown; the deadline forces the exit even though drainDeferred
    // hangs, and with 1: a shutdown that had to be cut short is not a clean one.
    void handle.shutdown('SIGTERM')
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(exitCodes).toEqual([1])
    handle.dispose()

    // Separate lifecycle for uncaughtException -> flushes logs and exits with code 1
    const emitter2 = new EventEmitter()
    const exitCodes2: number[] = []
    let flushed = false
    const removedEvents: string[] = []
    const minimalTarget = {
      on: (e: string, fn: (...a: any[]) => void) => emitter2.on(e, fn),
      removeListener: (e: string, fn: (...a: any[]) => void) => {
        removedEvents.push(e)
        emitter2.removeListener(e, fn)
      },
    }

    const handle2 = installProcessLifecycle({
      name: 'crash-test',
      processTarget: minimalTarget,
      flushLogs: async () => { flushed = true },
      exit: code => exitCodes2.push(code),
    })

    emitter2.emit('uncaughtException', new Error('fatal crash'))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(flushed).toBe(true)
    expect(exitCodes2).toEqual([1])

    handle2.dispose()
    expect(removedEvents.sort()).toEqual(['SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection'])
  })
})

describe('View-context isolation across concurrent async requests', () => {
  it('keeps Context metadata and custom keys strictly isolated across interleaved concurrent async requests', async () => {
    const requests = [
      { id: 'u1', method: 'GET', url: 'https://app.test/alpha', delayMs: 25 },
      { id: 'u2', method: 'POST', url: 'https://app.test/beta', delayMs: 5 },
      { id: 'u3', method: 'PUT', url: 'https://app.test/gamma', delayMs: 15 },
    ]

    const results = await Promise.all(requests.map(spec =>
      runWithViewRequestScopes(new Request(spec.url, { method: spec.method }), async () => {
        Context.add('user.id', spec.id)
        const beforePath = Context.get('request.path')
        await new Promise(resolve => setTimeout(resolve, spec.delayMs))
        const afterPath = Context.get('request.path')
        const afterMethod = Context.get('request.method')
        const afterUser = Context.get('user.id')
        return { beforePath, afterPath, afterMethod, afterUser }
      }),
    ))

    expect(results).toEqual([
      { beforePath: '/alpha', afterPath: '/alpha', afterMethod: 'GET', afterUser: 'u1' },
      { beforePath: '/beta', afterPath: '/beta', afterMethod: 'POST', afterUser: 'u2' },
      { beforePath: '/gamma', afterPath: '/gamma', afterMethod: 'PUT', afterUser: 'u3' },
    ])
  })

  it('builds STX request context with CSRF precedence, path-bound signed form flash, and fail-soft auth resolution', async () => {
    const flashKey = '0123456789abcdef0123456789abcdef'
    const sealedFlash = sealFormFlash({
      path: '/signup',
      errors: { email: ['Already taken'] },
      old: { email: 'ada@example.com' },
      notice: 'Check input',
      formError: 'Validation failed',
      expires: Date.now() + 60_000,
    }, flashKey)
    expect(sealedFlash).toBeTruthy()

    // Matching path + valid key unpacks flash; X-CSRF-Token takes precedence over csrf-token
    const req = new Request('https://app.test/signup', {
      headers: {
        Cookie: `csrf-token=secondary; X-CSRF-Token=primary-csrf; ${FORM_FLASH_COOKIE}=${sealedFlash}`,
      },
    })
    const ctx = await buildStxRequestContext(req, {
      flashKey,
      env: 'staging',
      resolveUser: async () => ({ id: 42, email: 'ada@example.com' }),
    })
    expect(ctx.csrf).toBe('primary-csrf')
    expect(ctx.auth).toEqual({
      user: { id: 42, email: 'ada@example.com' },
      check: true,
      guest: false,
      id: 42,
    })
    expect(ctx.errors).toEqual({ email: ['Already taken'] })
    expect(ctx.old).toEqual({ email: 'ada@example.com' })
    expect(ctx.notice).toBe('Check input')
    expect(ctx.formError).toBe('Validation failed')
    expect(ctx.env).toBe('staging')

    // Wrong pathname or wrong flashKey must NOT leak flash payload
    const wrongPathCtx = await buildStxRequestContext(
      new Request('https://app.test/login', { headers: { Cookie: `${FORM_FLASH_COOKIE}=${sealedFlash}` } }),
      { flashKey, resolveUser: () => { throw new Error('db offline') } },
    )
    expect(wrongPathCtx.errors).toEqual({})
    expect(wrongPathCtx.old).toEqual({})
    expect(wrongPathCtx.notice).toBe('')
    expect(wrongPathCtx.auth).toEqual({ user: null, check: false, guest: true, id: null })
    // Mints a fresh 64-char hex CSRF token when no CSRF cookie is present
    expect(wrongPathCtx.csrf).toMatch(/^[0-9a-f]{64}$/)

    // Non-string/non-number user.id coerces cleanly to null while keeping user authenticated
    const objIdCtx = await buildStxRequestContext(new Request('https://app.test/'), {
      resolveUser: () => ({ id: { bad: true }, name: 'Anon' }),
    })
    expect(objIdCtx.auth.check).toBe(true)
    expect(objIdCtx.auth.id).toBeNull()
  })
})

describe('Request body size limit validation & listener enforcement', () => {
  it('validates serverRequestBodyOptions bounds strictly', () => {
    expect(serverRequestBodyOptions(undefined)).toEqual({})
    expect(serverRequestBodyOptions(1)).toEqual({ maxRequestBodySize: 1 })
    expect(serverRequestBodyOptions(1024 * 1024)).toEqual({ maxRequestBodySize: 1024 * 1024 })
    expect(serverRequestBodyOptions(Number.MAX_SAFE_INTEGER)).toEqual({ maxRequestBodySize: Number.MAX_SAFE_INTEGER })

    const invalid = [
      0,
      -1,
      -1024,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      '1024',
      null,
      true,
      {},
    ]
    for (const val of invalid) {
      expect(() => serverRequestBodyOptions(val)).toThrow(RangeError)
    }
  })

  it('enforces maxRequestBodySize on an ephemeral Bun.serve listener', async () => {
    const srv = Bun.serve({
      port: 0,
      ...serverRequestBodyOptions(64),
      async fetch(req) {
        const text = await req.text()
        return new Response(`len:${text.length}`)
      },
    })

    try {
      const okRes = await fetch(`http://127.0.0.1:${srv.port}/upload`, {
        method: 'POST',
        body: 'a'.repeat(32),
      })
      expect(okRes.status).toBe(200)
      expect(await okRes.text()).toBe('len:32')

      const tooBig = await fetch(`http://127.0.0.1:${srv.port}/upload`, {
        method: 'POST',
        body: 'a'.repeat(256),
      })
      expect(tooBig.status).toBe(413)
    }
    finally {
      srv.stop(true)
    }
  })
})

describe('Security header normalization, embeddable rules, HSTS, and page CSP edge cases', () => {
  it('servesHttpsPublicly distinguishes public HTTPS from local/loopback/HTTP/malformed URLs', () => {
    expect(servesHttpsPublicly('https://app.example.com')).toBe(true)
    expect(servesHttpsPublicly('app.example.com')).toBe(true)
    expect(servesHttpsPublicly('http://app.example.com')).toBe(false)
    expect(servesHttpsPublicly('https://localhost:3000')).toBe(false)
    expect(servesHttpsPublicly('https://sub.localhost')).toBe(false)
    expect(servesHttpsPublicly('https://myapp.test')).toBe(false)
    expect(servesHttpsPublicly('https://127.0.0.1:8443')).toBe(false)
    expect(servesHttpsPublicly('https://127.0.0.42')).toBe(false)
    expect(servesHttpsPublicly('https://[::1]:3000')).toBe(false)
    expect(servesHttpsPublicly(undefined)).toBe(false)
    expect(servesHttpsPublicly('')).toBe(false)
    expect(servesHttpsPublicly('http://[invalid')).toBe(false)
  })

  it('normalizes embeddable rules accurately without turning root "/" into a global prefix', () => {
    const rules = resolveEmbeddableRules([' / ', '/widget', '/widget', '/embed/', '/embed/', 'relative', 'https://evil.com/x', ''])
    expect(rules).toEqual({
      paths: ['/', '/widget'],
      prefixes: ['/embed/'],
    })

    expect(isEmbeddablePath('/', rules)).toBe(true)
    expect(isEmbeddablePath('/admin', rules)).toBe(false) // "/" is exact, NOT a prefix
    expect(isEmbeddablePath('/widget', rules)).toBe(true)
    expect(isEmbeddablePath('/widget/child', rules)).toBe(false)
    expect(isEmbeddablePath('/embed', rules)).toBe(true)
    expect(isEmbeddablePath('/embed/card/1', rules)).toBe(true)
    expect(isEmbeddablePath('/embedded', rules)).toBe(false) // boundary respected
  })

  it('normalizes ViewSecurityRules, builds page CSP with nonce/none/embeddable rules, and handles immutable responses & disable flag', async () => {
    const pubRules = resolveViewSecurityRules({
      embeddable: ['/embed/'],
      permissionsPolicy: { payment: '(self)' },
      csp: { reportOnly: false, stampHtmlNonces: true, directives: { 'connect-src': ["'self'", 'https://api.example.com'] }, reportUri: '/csp-report' },
    }, 'https://app.example.com')

    expect(pubRules.hsts).toBe('max-age=31536000; includeSubDomains')
    expect(pubRules.crossOriginOpenerPolicy).toBe('same-origin-allow-popups')
    expect(pubRules.permissionsPolicy).toContain('usb=()')
    expect(pubRules.permissionsPolicy).toContain('payment=(self)')

    // Explicit false disables HSTS, COOP, and Permissions-Policy even on public HTTPS
    const optedOut = resolveViewSecurityRules({
      hsts: false,
      crossOriginOpenerPolicy: false,
      permissionsPolicy: false,
    }, 'https://app.example.com')
    expect(optedOut.hsts).toBeNull()
    expect(optedOut.crossOriginOpenerPolicy).toBeNull()
    expect(optedOut.permissionsPolicy).toBeNull()

    // pageContentSecurityPolicy: script-src 'none' does NOT receive a nonce; embeddable drops frame-ancestors
    const noScriptCsp = pageContentSecurityPolicy({ 'script-src': ["'none'"], 'img-src': false }, 'NONCE123', true, '/report')
    expect(noScriptCsp).toContain("script-src 'none'")
    expect(noScriptCsp).not.toContain('nonce-NONCE123')
    expect(noScriptCsp).not.toContain('img-src')
    expect(noScriptCsp).not.toContain('frame-ancestors')
    expect(noScriptCsp).toContain('report-uri /report')

    // applyViewSecurityHeaders rewrites HTML with a nonce on every <script>, strips Content-Length, sets Cache-Control: private, no-store
    const htmlRes = new Response('<html><body><script>1</script><script src="/a.js"></script></body></html>', {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': '77', 'Referrer-Policy': 'no-referrer' },
    })
    const securedHtml = applyViewSecurityHeaders(new Request('https://app.example.com/page'), htmlRes, pubRules)
    expect(securedHtml).toBeInstanceOf(Response)
    expect(securedHtml!.headers.get('referrer-policy')).toBe('no-referrer') // existing header preserved
    expect(securedHtml!.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(securedHtml!.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains')
    expect(securedHtml!.headers.get('cache-control')).toBe('private, no-store')
    expect(securedHtml!.headers.get('content-length')).toBeNull()
    const cspHeader = securedHtml!.headers.get('content-security-policy') ?? ''
    const nonceMatch = cspHeader.match(/'nonce-([^']+)'/)
    expect(nonceMatch).toBeTruthy()
    const rewrittenBody = await securedHtml!.text()
    expect(rewrittenBody).toContain(`<script nonce="${nonceMatch![1]}">1</script>`)
    expect(rewrittenBody).toContain(`<script src="/a.js" nonce="${nonceMatch![1]}"></script>`)

    // Embeddable path omits X-Frame-Options and CSP frame-ancestors
    const embedRes = new Response('<html><body><script>1</script></body></html>', {
      headers: { 'Content-Type': 'text/html' },
    })
    const securedEmbed = applyViewSecurityHeaders(new Request('https://app.example.com/embed/widget'), embedRes, pubRules)
    expect(securedEmbed!.headers.get('x-frame-options')).toBeNull()
    expect(securedEmbed!.headers.get('content-security-policy')).not.toContain('frame-ancestors')

    // Non-HTML JSON response gets standard headers in place without CSP rewrite
    const jsonRes = Response.json({ ok: true })
    const jsonOut = applyViewSecurityHeaders(new Request('https://app.example.com/api/data'), jsonRes, pubRules)
    expect(jsonOut).toBeUndefined()
    expect(jsonRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(jsonRes.headers.get('content-security-policy')).toBeNull()

    // Response with immutable/throwing headers is cloned and returned with headers attached
    const baseHeaders = new Headers({ Location: 'https://app.example.com/next' })
    const immutableRes = {
      body: null,
      status: 302,
      statusText: 'Found',
      headers: {
        has: (name: string) => baseHeaders.has(name),
        get: (name: string) => baseHeaders.get(name),
        set: () => { throw new TypeError('immutable headers') },
        [Symbol.iterator]: () => baseHeaders[Symbol.iterator](),
      },
    } as unknown as Response
    const securedRedir = applyViewSecurityHeaders(new Request('https://app.example.com/old'), immutableRes, pubRules)
    expect(securedRedir).toBeInstanceOf(Response)
    expect(securedRedir!.status).toBe(302)
    expect(securedRedir!.headers.get('location')).toBe('https://app.example.com/next')
    expect(securedRedir!.headers.get('x-content-type-options')).toBe('nosniff')

    // STACKS_SECURITY_HEADERS_DISABLE=true disables stamping completely
    process.env.STACKS_SECURITY_HEADERS_DISABLE = 'true'
    __resetViewSecurityHeadersCache()
    const untouched = new Response('plain')
    expect(applyViewSecurityHeaders(new Request('https://app.example.com/'), untouched, pubRules)).toBeUndefined()
    expect(untouched.headers.get('x-content-type-options')).toBeNull()
  })
})

it('continues graceful shutdown after synchronous cleanup failures', async () => {
  const steps: string[] = []
  const failing = () => { throw new Error('cleanup failed') }
  const lifecycle = installProcessLifecycle({
    name: 'cleanup',
    processTarget: new EventEmitter(),
    server: failing,
    onShutdown: () => { steps.push('onShutdown') },
    drainDeferred: failing,
    runHooks: failing,
    closePushPools: async () => { steps.push('pools') },
    flushLogs: () => {
      steps.push('logs')
      return failing()
    },
    exit: code => steps.push(`exit ${code}`),
  })
  await lifecycle.shutdown()
  lifecycle.dispose()
  expect(steps).toEqual(['onShutdown', 'pools', 'logs', 'exit 0'])
})

it('exits unsuccessfully even when the fatal error log flush throws immediately', async () => {
  const target = new EventEmitter()
  const exit = Promise.withResolvers<number>()
  const lifecycle = installProcessLifecycle({
    name: 'fatal-flush',
    processTarget: target,
    flushLogs: () => { throw new Error('cannot flush') },
    exit: exit.resolve,
  })
  try {
    target.emit('uncaughtException', new Error('fatal error'))
    expect(await exit.promise).toBe(1)
  }
  finally {
    lifecycle.dispose()
  }
})

it('does not report a successful shutdown when a fatal exception races the final flush', async () => {
  const target = new EventEmitter()
  const exits: number[] = []
  const release = Promise.withResolvers<void>()
  let firstFlush = true
  const lifecycle = installProcessLifecycle({
    name: 'fatal-shutdown',
    processTarget: target,
    drainDeferred: async () => {},
    runHooks: async () => {},
    closePushPools: async () => {},
    flushLogs: async () => {
      if (firstFlush) {
        firstFlush = false
        target.emit('uncaughtException', new Error('fatal during shutdown'))
      }
      else {
        await release.promise
      }
    },
    exit: code => exits.push(code),
  })
  try {
    await lifecycle.shutdown()
    expect(exits).toEqual([1])
  }
  finally {
    release.resolve()
    lifecycle.dispose()
  }
})

it('keeps the shutdown deadline alive after the last server handle closes', async () => {
  const modulePath = new URL('../src/lifecycle.ts', import.meta.url).href
  const child = Bun.spawn([process.execPath, '-e', `
    const { installProcessLifecycle } = await import(${JSON.stringify(modulePath)})
    const lifecycle = installProcessLifecycle({
      name: 'idle-shutdown',
      shutdownTimeoutMs: 40,
      drainDeferred: () => new Promise(() => {}),
    })
    console.log('starting shutdown')
    void lifecycle.shutdown()
  `], { stdout: 'pipe' })
  expect(await new Response(child.stdout).text()).toContain('starting shutdown')
  expect(await child.exited).toBe(1)
})
