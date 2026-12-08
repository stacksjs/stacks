import { describe, expect, test } from 'bun:test'
import { applyCachePolicy } from '../src/cache-control'
import { buildCspHeader, CSP_PRESETS, stampHtmlCspNonces } from '../src/csp'
import {
  createIdempotencyMiddleware,
  createSetCacheHeadersMiddleware,
  createTrustProxiesMiddleware,
  MemoryIdempotencyStore,
} from '../src/http-middleware'
import { createSecurityHeadersMiddleware } from '../src/security-headers'
import { createStacksRouter } from '../src/stacks-router'

function enhance(req: Request, extras: Record<string, unknown> = {}): any {
  return Object.assign(req, extras)
}

describe('router security audit hardening', () => {
  test('createIdempotencyMiddleware scopes keys per caller, uses atomic setIfAbsent, and caps maxBodyBytes', async () => {
    const store = new MemoryIdempotencyStore()
    const mw = createIdempotencyMiddleware({ store, maxBodyBytes: 64 })
    let calls = 0

    const reqA = enhance(new Request('http://localhost/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'shared-key', 'Content-Type': 'application/json' },
      body: '{"item":1}',
    }), { _authenticatedUser: { id: 101 } })
    const resA = await mw(reqA, async () => Response.json({ owner: 'A', call: ++calls }))
    expect(await resA?.json()).toEqual({ owner: 'A', call: 1 })

    // User B with the exact same Idempotency-Key and payload MUST NOT receive User A's response
    const reqB = enhance(new Request('http://localhost/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'shared-key', 'Content-Type': 'application/json' },
      body: '{"item":1}',
    }), { _authenticatedUser: { id: 202 } })
    const resB = await mw(reqB, async () => Response.json({ owner: 'B', call: ++calls }))
    expect(resB?.headers.get('Idempotency-Replayed')).toBeNull()
    expect(await resB?.json()).toEqual({ owner: 'B', call: 2 })

    // Oversized response (> maxBodyBytes) is returned without caching
    const reqBig = enhance(new Request('http://localhost/export', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'big-key' },
    }), { _authenticatedUser: { id: 101 } })
    const resBig = await mw(reqBig, async () => new Response('x'.repeat(200)))
    expect((await resBig?.text())?.length).toBe(200)
    expect(store.get('user:101:big-key')).toBeUndefined()
  })

  test('createTrustProxiesMiddleware supports IPv6 CIDRs and ignores spoofed req.ip fallback', async () => {
    const mw = createTrustProxiesMiddleware({ proxies: ['fc00::/7', '::1/128'] })
    const ok = async () => new Response('ok')

    const v6Req = enhance(new Request('http://localhost/', {
      headers: { 'X-Forwarded-For': '203.0.113.9', 'X-Forwarded-Host': 'evil.com, real.example.com' },
    }), { _peerAddress: 'fd12:3456::1' })
    await mw(v6Req, ok)
    expect(v6Req._trustedProxy).toBe(true)
    expect(v6Req._trustedClientIp).toBe('203.0.113.9')
    expect(v6Req._forwardedHost).toBe('real.example.com')

    // Setting only spoofable `req.ip` without socket/_peerAddress/remoteAddress is NOT trusted
    const spoofed = enhance(new Request('http://localhost/', {
      headers: { 'X-Forwarded-Host': 'evil.com' },
    }), { ip: '::1' })
    await mw(spoofed, ok)
    expect(spoofed._trustedProxy).toBe(false)
    expect(spoofed._forwardedHost).toBeUndefined()
  })

  test('createSetCacheHeadersMiddleware evaluates pre-handler preconditions BEFORE running mutating next()', async () => {
    let mutated = false
    const mw = createSetCacheHeadersMiddleware(
      { maxAge: 60 },
      { resolvePreconditionState: async () => ({ etag: '"v2"' }) },
    )
    const putReq = enhance(new Request('http://localhost/doc/1', {
      method: 'PUT',
      headers: { 'If-Match': '"v1"' },
    }))
    const res = await mw(putReq, async () => {
      mutated = true
      return new Response('updated')
    })
    expect(res?.status).toBe(412)
    expect(mutated).toBe(false)
  })

  test('CSP builder strips injection chars, removes nonce from style-src preset, sets no-store, and skips comments/strings in stampHtmlCspNonces', async () => {
    expect(CSP_PRESETS.stx['style-src']).not.toContain('\'nonce\'')
    const header = buildCspHeader({
      directives: { 'script-src': ['\'self\'', 'https://a.test; default-src *'] },
      reportUri: '/csp\r\nX-Evil: 1',
    }, 'abc123')
    expect(header).not.toContain('\r')
    expect(header).not.toContain('\n')
    expect(header).not.toContain('default-src *')

    const html = '<!-- <script>comment</script> --><textarea><script>ta</script></textarea><script>const s = "<script>x</script>"</script>'
    const stamped = stampHtmlCspNonces(html, 'N1')
    expect(stamped).toContain('<!-- <script>comment</script> -->')
    expect(stamped).toContain('<textarea><script>ta</script></textarea>')
    expect(stamped).toContain('<script nonce="N1">const s = "<script>x</script>"</script>')

    const secMw = createSecurityHeadersMiddleware({ csp: { presets: ['stx'] } })
    const res = await secMw(enhance(new Request('https://app.test/')), async () => new Response('<script>injected()</script>', {
      headers: { 'Content-Type': 'text/html' },
    }))
    expect(res?.headers.get('Cache-Control')).toBe('private, no-store')
    // Default does not auto-stamp arbitrary <script> tags
    expect(await res?.text()).toBe('<script>injected()</script>')
  })

  test('applyCachePolicy downgrades shared caching on any Cookie header and route.redirect validates targets & preserves query strings', async () => {
    const res = await applyCachePolicy(
      new Request('https://app.test/feed', { headers: { Cookie: 'custom_sid=secret' } }),
      new Response('hello'),
      { public: true, maxAge: 60, sMaxAge: 300 },
    )
    expect(res.headers.get('cache-control')).toContain('private')
    expect(res.headers.get('vary')).toContain('Cookie')

    const r = createStacksRouter()
    expect(() => r.redirect('/bad1', 'javascript:alert(1)')).toThrow()
    expect(() => r.redirect('/bad2', '//evil.com')).toThrow()
    expect(() => r.redirect('/bad3', '/ok\r\nX-Injected: 1')).toThrow()

    r.redirect('/old', '/new?tab=billing')
    const redirectRes = await r.handleRequest(new Request('http://localhost/old?utm_source=email'))
    expect(redirectRes.status).toBe(302)
    expect(redirectRes.headers.get('Location')).toBe('/new?tab=billing&utm_source=email')
  })
})
