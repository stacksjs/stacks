import { afterEach, describe, expect, it } from 'bun:test'
import {
  Http,
  HttpRequestException,
  HttpResponse,
  matchUrlPattern,
  StrayRequestException,
} from '../src'

afterEach(() => {
  Http.restore()
})

describe('HTTP client SSRF protection (publicOnly / preventPrivateNetworks)', () => {
  it('blocks private IPv4, link-local metadata, loopback, IPv6-mapped IPv4, local hostnames, credentials, and HTTP by default', async () => {
    const blockedUrls = [
      'https://127.0.0.1/secret',
      'https://10.0.0.5/internal',
      'https://172.16.0.1/admin',
      'https://192.168.1.1/router',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/loopback',
      'https://[::ffff:127.0.0.1]/mapped-loopback',
      'https://[::ffff:169.254.169.254]/mapped-metadata',
      'https://[fc00::1]/ula',
      'https://[fe80::1]/link-local',
      'https://localhost/local',
      'https://metadata.internal/token',
      'https://service.local/api',
      'https://user:pass@example.com/creds',
      'http://example.com/insecure-scheme',
    ]

    for (const url of blockedUrls) {
      await expect(Http.publicOnly().get(url)).rejects.toThrow()
    }
  })

  it('blocks public hostnames whose DNS resolves to private or IPv6-mapped private addresses and never retries SSRF blocks', async () => {
    let resolveCalls = 0
    await expect(
      Http.preventPrivateNetworks({
        resolve: async () => {
          resolveCalls++
          return ['93.184.216.34', '::ffff:10.0.0.1']
        },
      })
        .retry(3, 0)
        .get('https://rebind.example.com/hook'),
    ).rejects.toThrow(/private or local/i)

    // OutboundUrlError must never be retried
    expect(resolveCalls).toBe(1)
  })
})

describe('HTTP client redirects, loop protection, and cross-origin header stripping', () => {
  it('enforces maxRedirects, returns 3xx when maxRedirects(0), strips sensitive headers cross-origin, and handles 302/303 vs 307', async () => {
    const receivedAtTarget: Array<{
      path: string
      method: string
      auth: string | null
      cookie: string | null
      proxyAuth: string | null
      trace: string | null
      contentType: string | null
      body: string
    }> = []

    const targetServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        receivedAtTarget.push({
          path: url.pathname,
          method: req.method,
          auth: req.headers.get('authorization'),
          cookie: req.headers.get('cookie'),
          proxyAuth: req.headers.get('proxy-authorization'),
          trace: req.headers.get('x-trace'),
          contentType: req.headers.get('content-type'),
          body: await req.text(),
        })
        return Response.json({ landed: url.pathname, method: req.method })
      },
    })

    const originServer = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === '/loop') {
          return new Response(null, { status: 302, headers: { Location: '/loop' } })
        }
        if (url.pathname === '/same-origin-hop') {
          return new Response(null, { status: 302, headers: { Location: '/same-origin-dest' } })
        }
        if (url.pathname === '/same-origin-dest') {
          return Response.json({
            auth: req.headers.get('authorization'),
            cookie: req.headers.get('cookie'),
            trace: req.headers.get('x-trace'),
          })
        }
        if (url.pathname === '/cross-origin-302') {
          return new Response(null, {
            status: 302,
            headers: { Location: `http://127.0.0.1:${targetServer.port}/landed-302` },
          })
        }
        if (url.pathname === '/cross-origin-307') {
          return new Response(null, {
            status: 307,
            headers: { Location: `http://127.0.0.1:${targetServer.port}/landed-307` },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })

    const originUrl = `http://127.0.0.1:${originServer.port}`
    try {
      // Redirect loop aborts once maxRedirects is exceeded
      await expect(Http.maxRedirects(2).get(`${originUrl}/loop`))
        .rejects.toThrow('Exceeded maximum redirects (2)')

      // maxRedirects(0) returns the 302 response directly without following
      const noFollow = await Http.maxRedirects(0).get(`${originUrl}/loop`)
      expect(noFollow.status()).toBe(302)
      expect(noFollow.redirect()).toBe(true)
      expect(noFollow.header('location')).toBe('/loop')

      // Same-origin redirect preserves Authorization & Cookie
      const sameOrigin = await Http.withToken('secret-token')
        .withHeaders({ Cookie: 'sid=abc', 'X-Trace': 't1' })
        .get(`${originUrl}/same-origin-hop`)
      expect(sameOrigin.ok()).toBe(true)
      expect(sameOrigin.json()).toEqual({
        auth: 'Bearer secret-token',
        cookie: 'sid=abc',
        trace: 't1',
      })

      // Cross-origin 302 from POST strips sensitive headers AND converts POST -> GET without body/content-type
      const cross302 = await Http.withToken('secret-token')
        .withHeaders({
          'Cookie': 'sid=abc',
          'Proxy-Authorization': 'Basic proxy',
          'X-Trace': 'keep-me',
        })
        .post(`${originUrl}/cross-origin-302`, { hello: 'world' })
      expect(cross302.ok()).toBe(true)
      expect(receivedAtTarget[0]).toEqual({
        path: '/landed-302',
        method: 'GET',
        auth: null,
        cookie: null,
        proxyAuth: null,
        trace: 'keep-me',
        contentType: null,
        body: '',
      })

      // Cross-origin 307 preserves POST method & body while still stripping sensitive auth headers
      const cross307 = await Http.withToken('secret-token')
        .withHeaders({ Cookie: 'sid=abc', 'X-Trace': 'keep-307' })
        .post(`${originUrl}/cross-origin-307`, { keep: true })
      expect(cross307.ok()).toBe(true)
      expect(receivedAtTarget[1]).toEqual({
        path: '/landed-307',
        method: 'POST',
        auth: null,
        cookie: null,
        proxyAuth: null,
        trace: 'keep-307',
        contentType: 'application/json',
        body: '{"keep":true}',
      })
    }
    finally {
      originServer.stop(true)
      targetServer.stop(true)
    }
  })
})

describe('HTTP client circuit breaker state transitions', () => {
  it('transitions closed -> open -> half-open -> open (on probe fail) -> half-open -> closed (on probe success)', async () => {
    let now = 1_000_000
    const transitions: Array<{ from: string, to: string }> = []
    const seq = Http.fakeSequence('https://upstream.test/*')
      .push({ err: 1 }, 503) // fail 1 (closed)
      .push({ err: 2 }, 502) // fail 2 -> opens circuit
      .push({ err: 3 }, 500) // half-open probe fails -> re-opens circuit
      .push({ ok: 1 }, 200) // half-open probe 1 succeeds
      .push({ ok: 2 }, 200) // half-open probe 2 succeeds -> closes circuit
      .push({ ok: 3 }, 200) // closed normal call

    const client = Http.withCircuitBreaker({
      failureThreshold: 2,
      resetTimeoutMs: 5_000,
      halfOpenMaxCalls: 2,
      now: () => now,
      onStateChange: e => transitions.push({ from: e.from, to: e.to }),
    })

    // 2 consecutive 5xx responses trip the breaker open (still returning the 5xx HttpResponse)
    expect((await client.get('https://upstream.test/1')).status()).toBe(503)
    expect((await client.get('https://upstream.test/2')).status()).toBe(502)
    expect(transitions).toEqual([{ from: 'closed', to: 'open' }])

    // While open and before resetTimeoutMs, calls fail fast with CircuitOpenError without hitting upstream
    await expect(client.get('https://upstream.test/blocked')).rejects.toThrow(/is open/i)
    Http.assertSentCount(2)

    // Advance past resetTimeoutMs -> enters half-open; probe fails -> returns to open
    now += 5_000
    expect((await client.get('https://upstream.test/probe-fail')).status()).toBe(500)
    expect(transitions).toEqual([
      { from: 'closed', to: 'open' },
      { from: 'open', to: 'half-open' },
      { from: 'half-open', to: 'open' },
    ])

    // Advance again -> half-open requires 2 consecutive successes (`halfOpenMaxCalls: 2`) to close
    now += 5_000
    expect((await client.get('https://upstream.test/probe-ok-1')).status()).toBe(200)
    expect((await client.get('https://upstream.test/probe-ok-2')).status()).toBe(200)
    expect(transitions).toEqual([
      { from: 'closed', to: 'open' },
      { from: 'open', to: 'half-open' },
      { from: 'half-open', to: 'open' },
      { from: 'open', to: 'half-open' },
      { from: 'half-open', to: 'closed' },
    ])

    expect((await client.get('https://upstream.test/normal')).json('ok')).toBe(3)
    expect(seq.isEmpty()).toBe(true)
  })

  it('invokes fallback when circuit is open and does not trip breaker on StrayRequestException', async () => {
    Http.fake({ 'https://flaky.test/*': Http.response({ down: true }, 503) })
    Http.preventStrayRequests()

    const client = Http.withCircuitBreaker({
      failureThreshold: 1,
      resetTimeoutMs: 60_000,
      fallback: (err, req) => Http.response({
        fallback: true,
        url: req.url(),
        reason: err instanceof Error ? err.name : 'unknown',
      }, 200),
    })

    // Stray request throws StrayRequestException and must NOT open the circuit
    // (fallback receives it if configured; test without fallback first on separate client)
    const noFallbackClient = Http.withCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 60_000 })
    await expect(noFallbackClient.get('https://unmocked.test/x')).rejects.toBeInstanceOf(StrayRequestException)
    await expect(noFallbackClient.get('https://unmocked.test/y')).rejects.toBeInstanceOf(StrayRequestException)

    // With fallback: first 503 triggers fallback (HttpRequestException) and opens circuit; second call hits CircuitOpenError fallback
    const r1 = await client.get('https://flaky.test/a')
    expect(r1.json('fallback')).toBe(true)
    expect(r1.json('reason')).toBe('HttpRequestException')

    const r2 = await client.get('https://flaky.test/b')
    expect(r2.json('fallback')).toBe(true)
    expect(r2.json('reason')).toBe('CircuitOpenError')
  })
})

describe('Http.pool mixed success/error & named aliases', () => {
  it('returns keyed record with mixed responses and Errors when aliases are used, and array when unnamed', async () => {
    Http.fake({
      'https://api.test/ok': Http.response({ ok: true }, 200),
      'https://api.test/fail': Http.response({ err: 'boom' }, 500),
      'https://api.test/throw': () => {
        throw new Error('network reset')
      },
    })

    const named = await Http.pool(pool => [
      pool.as('ok').get('https://api.test/ok'),
      pool.as('fail').get('https://api.test/fail'),
      pool.as('boom').get('https://api.test/throw'),
      pool.get('https://api.test/ok'), // unnamed entry alongside named -> falls back to string index '3'
    ]) as Record<string, HttpResponse | Error>

    expect(named.ok).toBeInstanceOf(HttpResponse)
    expect((named.ok as HttpResponse).json('ok')).toBe(true)
    expect(named.fail).toBeInstanceOf(HttpResponse)
    expect((named.fail as HttpResponse).serverError()).toBe(true)
    expect(named.boom).toBeInstanceOf(Error)
    expect((named.boom as Error).message).toBe('network reset')
    expect(named['3']).toBeInstanceOf(HttpResponse)

    const unnamed = await Http.pool(pool => [
      pool.get('https://api.test/ok'),
      pool.get('https://api.test/throw'),
    ]) as Array<HttpResponse | Error>

    expect(Array.isArray(unnamed)).toBe(true)
    expect(unnamed[0]).toBeInstanceOf(HttpResponse)
    expect(unnamed[1]).toBeInstanceOf(Error)
  })
})

describe('Http.fake, fakeSequence, stray request guards, and assertion helpers', () => {
  it('handles wildcard matching, stub override precedence, fakeSequence exhaustion/whenEmpty, and stray request allowlists', async () => {
    expect(matchUrlPattern('api.github.com/*', 'https://api.github.com/users/chris')).toBe(true)
    expect(matchUrlPattern('https://api.github.com/*', 'http://api.github.com/users/chris')).toBe(false)

    // Later fake stubs override earlier matching stubs
    Http.fake({ 'https://svc.test/*': Http.response({ v: 1 }) })
    Http.fake({ 'https://svc.test/special': Http.response({ v: 2 }) })

    const seq = Http.fakeSequence('https://seq.test/*')
      .push({ step: 1 }, 200)
      .pushStatus(204)
      .pushError('transient failure')

    Http.preventStrayRequests()
    Http.allowStrayRequests(['https://allowed-stray.test/*'])

    const r1 = await Http.get('https://svc.test/normal')
    const r2 = await Http.get('https://svc.test/special')
    expect(r1.json('v')).toBe(1)
    expect(r2.json('v')).toBe(2)

    const s1 = await Http.get('https://seq.test/1')
    const s2 = await Http.get('https://seq.test/2')
    expect(s1.json('step')).toBe(1)
    expect(s2.noContent()).toBe(true)
    await expect(Http.get('https://seq.test/3')).rejects.toThrow('transient failure')
    // Sequence exhausted throws by default
    await expect(Http.get('https://seq.test/4')).rejects.toThrow('No more responses in fake sequence.')

    // whenEmpty / dontFailWhenEmpty recovers exhausted sequence
    seq.whenEmpty(() => Http.response({ exhausted: true }, 202))
    const s5 = await Http.get('https://seq.test/5')
    expect(s5.accepted()).toBe(true)
    expect(s5.json('exhausted')).toBe(true)

    // Unmocked URL outside allowlist throws StrayRequestException
    await expect(Http.get('https://blocked-stray.test/x')).rejects.toBeInstanceOf(StrayRequestException)

    // assertSentInOrder validates exact recorded sequence
    Http.assertSentCount(5)
    Http.assertSentInOrder([
      req => req.url() === 'https://svc.test/normal',
      req => req.url() === 'https://svc.test/special',
      req => req.url() === 'https://seq.test/1',
      req => req.url() === 'https://seq.test/2',
      req => req.url() === 'https://seq.test/5',
    ])

    // assertSentInOrder fails when order or count mismatches
    expect(() => Http.assertSentInOrder([req => req.url() === 'https://svc.test/special'])).toThrow()
    expect(() => Http.assertNothingSent()).toThrow()
    expect(() => Http.assertNotSent(req => req.url().includes('svc.test/special'))).toThrow()
    Http.assertNotSent(req => req.url().includes('never-called.test'))

    // Calling restore() resets everything cleanly
    Http.restore()
    Http.assertNothingSent()
  })

  it('validates PendingRequest argument bounds and HttpResponse error helpers', () => {
    expect(() => Http.timeout(0)).toThrow(RangeError)
    expect(() => Http.timeout(Number.NaN)).toThrow(RangeError)
    expect(() => Http.connectTimeout(-1)).toThrow(RangeError)
    expect(() => Http.maxRedirects(-1)).toThrow(RangeError)
    expect(() => Http.maxRedirects(1.5)).toThrow(RangeError)
    expect(() => Http.retry(0)).toThrow(RangeError)

    const okRes = Http.response({ user: { name: 'Ada', roles: ['admin', 'ops'] } }, 200)
    expect(okRes.json('user.name')).toBe('Ada')
    expect(okRes.json('user.missing', 'fallback')).toBe('fallback')
    expect(okRes.collect('user.roles')).toEqual(['admin', 'ops'])
    expect(okRes.throw()).toBe(okRes)

    const errRes = Http.response({ error: 'rate limited' }, 429)
    expect(errRes.tooManyRequests()).toBe(true)
    expect(errRes.failed()).toBe(true)
    let onErrCalled = false
    errRes.onError(() => { onErrCalled = true })
    expect(onErrCalled).toBe(true)
    expect(() => errRes.throwIf(r => r.status() === 429)).toThrow(HttpRequestException)
    expect(() => errRes.throwUnless(r => r.ok())).toThrow(HttpRequestException)
  })
})
