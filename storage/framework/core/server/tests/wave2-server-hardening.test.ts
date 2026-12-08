import { describe, expect, test } from 'bun:test'
import { installProcessLifecycle } from '../src/lifecycle'
import { proxyToBackend } from '../src/proxy'
import { resolveRedirect, resolveRedirectRules } from '../src/redirects'
import { resolveRewrite, resolveRewriteRules } from '../src/rewrites'
import { applyViewSecurityHeaders, pageContentSecurityPolicy, resolveEmbeddableRules } from '../src/security-headers'
import { buildStxRequestContext } from '../src/view-context'

describe('wave 2 server hardening & perf (#10-#12, #32-#34)', () => {
  test('#10: proxyToBackend blocks Connection header smuggling of protected headers and strips spoofed XFF when peer is null', async () => {
    let seenHeaders: Headers | undefined
    const backend = Bun.serve({
      port: 0,
      fetch(req) {
        seenHeaders = new Headers(req.headers)
        return new Response('ok')
      },
    })
    try {
      const req = new Request('http://example.com/api/me', {
        headers: {
          'Connection': 'keep-alive, authorization, cookie, origin, x-forwarded-for, x-custom-hop',
          'Authorization': 'Bearer secret-token',
          'Cookie': 'session=abc',
          'Origin': 'https://app.example.com',
          'X-Forwarded-For': '1.2.3.4',
          'X-Real-IP': '1.2.3.4',
          'X-Custom-Hop': 'remove-me',
        },
      })
      const res = await proxyToBackend(req, `http://127.0.0.1:${backend.port}`)
      expect(res.status).toBe(200)
      expect(seenHeaders?.get('authorization')).toBe('Bearer secret-token')
      expect(seenHeaders?.get('cookie')).toBe('session=abc')
      expect(seenHeaders?.get('origin')).toBe('https://app.example.com')
      expect(seenHeaders?.get('x-custom-hop')).toBeNull()
      // Peer is null (direct Request without Bun socket) -> spoofed XFF & X-Real-IP stripped
      expect(seenHeaders?.get('x-forwarded-for')).toBeNull()
      expect(seenHeaders?.get('x-real-ip')).toBeNull()
    }
    finally {
      backend.stop(true)
    }
  })

  test('#11: installProcessLifecycle sequences stop -> drainDeferred -> hooks/pools -> flushLogs', async () => {
    const order: string[] = []
    const lifecycle = installProcessLifecycle({
      registerSignals: false,
      exit: () => {},
      server: {
        stop: async () => {
          await Bun.sleep(10)
          order.push('stop')
        },
      },
      drainDeferred: async () => {
        await Bun.sleep(10)
        order.push('drainDeferred')
      },
      runHooks: async () => {
        order.push('runHooks')
      },
      closePushPools: async () => {
        order.push('closePushPools')
      },
      flushLogs: async () => {
        order.push('flushLogs')
      },
    })

    await lifecycle.shutdown('SIGTERM')
    expect(order.indexOf('stop')).toBe(0)
    expect(order.indexOf('drainDeferred')).toBe(1)
    expect(order.indexOf('runHooks')).toBeGreaterThan(1)
    expect(order.indexOf('closePushPools')).toBeGreaterThan(1)
    expect(order.at(-1)).toBe('flushLogs')
  })

  test('#32: indexed redirects and rewrites preserve longest-prefix & boundary semantics', () => {
    const redirects = resolveRedirectRules({
      '/docs/*': '/guides',
      '/docs/v1/*': '/legacy-v1',
      '/about': '/company',
    })
    const r1 = resolveRedirect(new URL('https://example.com/docs/v1/intro'), redirects)
    expect(r1?.headers.get('location')).toBe('/legacy-v1/intro')
    const r2 = resolveRedirect(new URL('https://example.com/docs/v2/intro'), redirects)
    expect(r2?.headers.get('location')).toBe('/guides/v2/intro')
    const r3 = resolveRedirect(new URL('https://example.com/docs-other/intro'), redirects)
    expect(r3).toBeUndefined()

    const rewrites = resolveRewriteRules({
      '/blog/*': '/posts',
      '/blog/special/*': '/featured',
      '/blog/exact': '/exact-target',
    })
    expect(resolveRewrite('/blog/exact', rewrites)).toBe('/exact-target')
    expect(resolveRewrite('/blog/special/1', rewrites)).toBe('/featured/1')
    expect(resolveRewrite('/blog/other/1', rewrites)).toBe('/posts/other/1')
    expect(resolveRewrite('/unmatched/path', rewrites)).toBeUndefined()
  })

  test('#33 & #34: buildStxRequestContext mints 64-hex CSRF token; pageContentSecurityPolicy & applyViewSecurityHeaders work with precompiled templates', async () => {
    const ctx = await buildStxRequestContext(new Request('http://localhost/page'), {
      resolveUser: () => null,
    })
    expect(ctx.csrf).toMatch(/^[0-9a-f]{64}$/)

    const directives = { 'script-src': ['\'self\''], 'img-src': ['\'self\'', 'data:'] }
    const p1 = pageContentSecurityPolicy(directives, 'nonceA', false)
    const p2 = pageContentSecurityPolicy(directives, 'nonceB', false)
    expect(p1).toContain('\'nonce-nonceA\'')
    expect(p2).toContain('\'nonce-nonceB\'')
    expect(p2).not.toContain('nonceA')

    const rules = resolveEmbeddableRules(['/embed/'])
    const embedRes = new Response('ok')
    applyViewSecurityHeaders(new Request('http://localhost/embed/widget?x=1'), embedRes, rules)
    expect(embedRes.headers.get('X-Frame-Options')).toBeNull()

    const regularRes = new Response('ok')
    applyViewSecurityHeaders(new Request('http://localhost/home?x=1'), regularRes, rules)
    expect(regularRes.headers.get('X-Frame-Options')).toBe('SAMEORIGIN')
  })
})
