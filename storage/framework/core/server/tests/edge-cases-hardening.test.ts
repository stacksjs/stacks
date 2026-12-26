import { afterEach, describe, expect, it } from 'bun:test'
import {
  applyResponseHeaders,
  bypassCookieValue,
  hasValidBypassCookie,
  isAllowedIp,
  isAlwaysAllowed,
  isSecretPath,
  maintenanceHtml,
  pageContentSecurityPolicy,
  proxyToBackend,
  resolveApiBase,
  resolveRedirect,
  resolveRedirectRules,
  resolveRewrite,
  resolveRewriteRules,
} from '../src'

const prevAllow = process.env.APP_MAINTENANCE_ALLOW
const prevAppUrl = process.env.APP_URL
const prevAppName = process.env.APP_NAME

afterEach(() => {
  if (prevAllow === undefined) delete process.env.APP_MAINTENANCE_ALLOW
  else process.env.APP_MAINTENANCE_ALLOW = prevAllow
  if (prevAppUrl === undefined) delete process.env.APP_URL
  else process.env.APP_URL = prevAppUrl
  if (prevAppName === undefined) delete process.env.APP_NAME
  else process.env.APP_NAME = prevAppName
})

describe('@stacksjs/server — security & protocol hardening', () => {
  it('blocks path traversal, percent-encoded dot segments, backslashes, NUL bytes, and uppercase /API/ bypasses in maintenance allowlist', () => {
    process.env.APP_MAINTENANCE_ALLOW = '/share/*'

    const blocked = [
      '/assets/../admin',
      '/assets/%2e%2e/admin',
      '/assets/..%2fadmin',
      '/css/%2e%2e%2fsecret',
      '/images/..\\admin',
      '/share/%2e%2e/private',
      '/assets/ok.css\0.txt',
      '/assets/%ZZinvalid',
      '/API/secret.css',
      '/Api/export.js',
    ]
    for (const p of blocked) {
      expect(isAlwaysAllowed(p, 'GET')).toBe(false)
      expect(isAlwaysAllowed(p, 'POST')).toBe(false)
    }

    // Legitimate asset paths still work
    expect(isAlwaysAllowed('/assets/app.css', 'GET')).toBe(true)
    expect(isAlwaysAllowed('/share/report-1', 'GET')).toBe(true)
    expect(isAlwaysAllowed('/logo.png', 'POST')).toBe(false)
    expect(isAlwaysAllowed('/logo.png', 'HEAD')).toBe(true)
  })

  it('sanitizes maintenance bypass cookies, escapes HTML in maintenanceHtml, and checks secrets in constant time', () => {
    process.env.APP_URL = 'https://prod.example.com'
    const cookie = bypassCookieValue('tok; Domain=evil.com\r\nSet-Cookie: a=1', 'maintenance')
    expect(cookie).toContain('stacks_maintenance_bypass=tok Domain=evil.comSet-Cookie: a=1;')
    expect(cookie).not.toContain('\r')
    expect(cookie).not.toContain('\n')
    expect(cookie).toContain('; HttpOnly; SameSite=Lax; Secure')
    // Written without a scheme, a real host is still served over https.
    process.env.APP_URL = 'prod.example.com'
    expect(bypassCookieValue('tok')).toContain('; Secure')
    process.env.APP_URL = 'http://stacks.localhost:3000'
    expect(bypassCookieValue('tok')).not.toContain('Secure')

    expect(isSecretPath('/my-secret/sub', 'my-secret')).toBe(true)
    expect(isSecretPath('/my-secret-extra', 'my-secret')).toBe(false)
    expect(isSecretPath('/other', 'my-secret')).toBe(false)
    expect(hasValidBypassCookie({ stacks_maintenance_bypass: 's3cr3t' }, 's3cr3t')).toBe(true)
    expect(hasValidBypassCookie({ stacks_maintenance_bypass: 'short' }, 's3cr3t')).toBe(false)

    // Localhost IP trust can be disabled in production/staging
    expect(isAllowedIp('127.0.0.1', [], true)).toBe(true)
    expect(isAllowedIp('127.0.0.1', [], false)).toBe(false)
    expect(isAllowedIp('203.0.113.5', ['203.0.113.5'], false)).toBe(true)

    // XSS in title, message, APP_NAME is escaped
    process.env.APP_NAME = '<script>alert(1)</script>'
    const html = maintenanceHtml({
      mode: 'maintenance',
      time: Date.now(),
      title: '<b>Down</b>',
      message: '<img src=x onerror=alert(2)>',
    })
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('&lt;b&gt;Down&lt;/b&gt;')
  })

  it('drops dangerous redirect schemes (javascript:, data:, //host, CRLF) and normalizes invalid redirect status codes', () => {
    const rules = resolveRedirectRules({
      '/xss1': 'javascript:alert(1)',
      '/xss2': 'data:text/html,<script>alert(1)</script>',
      '/xss3': 'vbscript:msgbox(1)',
      '/open1': '//evil.example.com/phish',
      '/open2': '/\\evil.example.com/phish',
      '/crlf': '/safe\r\nSet-Cookie: evil=1',
      '/bad-status': { to: '/ok', status: 999 },
      '/non-3xx': { to: '/ok2', status: 200 },
      '/good-307': { to: 'https://new.example.com/landing', status: 307 },
    })

    expect(rules.has('/xss1')).toBe(false)
    expect(rules.has('/xss2')).toBe(false)
    expect(rules.has('/xss3')).toBe(false)
    expect(rules.has('/open1')).toBe(false)
    expect(rules.has('/open2')).toBe(false)
    expect(rules.has('/crlf')).toBe(false)

    const resBadStatus = resolveRedirect(new URL('http://app.test/bad-status'), rules)
    expect(resBadStatus?.status).toBe(301)
    expect(resBadStatus?.headers.get('Location')).toBe('/ok')

    const resNon3xx = resolveRedirect(new URL('http://app.test/non-3xx'), rules)
    expect(resNon3xx?.status).toBe(301)

    const res307 = resolveRedirect(new URL('http://app.test/good-307'), rules)
    expect(res307?.status).toBe(307)
    expect(res307?.headers.get('Cache-Control')).toBe('no-store')
  })

  it('neutralizes CSP directive/CRLF/nonce injection in pageContentSecurityPolicy', () => {
    const csp = pageContentSecurityPolicy(
      {
        'connect-src': ["'self'", "https://api.test; script-src 'unsafe-inline'\r\nX-Injected: 1"],
        'bad;directive': ["'self'"],
      },
      "abc' ; script-src 'unsafe-inline'\r\n",
      false,
      '/csp-report; default-src *\r\nX-Evil: 1',
    )

    expect(csp).not.toContain('\r')
    expect(csp).not.toContain('\n')
    expect(csp).not.toContain('bad;directive')
    // No injected `; script-src` or `; default-src *` directive
    const directives = csp.split('; ')
    expect(directives.filter(d => d.startsWith('script-src'))).toHaveLength(1)
    expect(directives.filter(d => d.startsWith('default-src'))).toHaveLength(1)
    expect(csp).toContain("'nonce-abcscript-srcunsafe-inline'")
  })

  it('refuses stamping public asset response headers on traversal paths and handles 101 & immutable responses', () => {
    const rules = {
      '/assets/*': { 'Cache-Control': 'public, max-age=31536000, immutable' },
      '/robots.txt': { 'X-Robots': 'ok' },
    }

    // Encoded traversal under /assets/ must NOT receive public immutable cache headers
    const traversalRes = new Response('secret')
    applyResponseHeaders(new Request('http://app.test/assets/%2e%2e/private.json'), traversalRes, rules)
    expect(traversalRes.headers.get('cache-control')).toBeNull()

    // Normal asset path gets headers
    const okRes = new Response('body')
    applyResponseHeaders(new Request('http://app.test/assets/app.js'), okRes, rules)
    expect(okRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')

    // 101 Switching Protocols is skipped
    const wsRes = { status: 101, headers: new Headers() } as Response
    expect(applyResponseHeaders(new Request('http://app.test/assets/ws'), wsRes, rules)).toBeUndefined()
    expect(wsRes.headers.get('cache-control')).toBeNull()

    // Immutable headers response is cloned and returned
    const baseHeaders = new Headers()
    const immRes = {
      body: null,
      status: 200,
      statusText: 'OK',
      headers: {
        set: () => { throw new TypeError('immutable') },
        [Symbol.iterator]: () => baseHeaders[Symbol.iterator](),
      },
    } as unknown as Response
    const cloned = applyResponseHeaders(new Request('http://app.test/robots.txt'), immRes, rules)
    expect(cloned).toBeInstanceOf(Response)
    expect(cloned!.headers.get('x-robots')).toBe('ok')
  })

  it('enforces rewrite precedence, slash boundaries, self-loop rejection, and /api protection', () => {
    const rules = resolveRewriteRules({
      '/api/foo': '/api/bar', // rejected: /api protected
      '/loop': '/loop', // rejected: self-rewrite
      '/blog': '/api/blog-index',
      '/blog/*': '/api/blog/*',
      '/blog/special/*': '/api/special/*',
    })

    expect(resolveRewrite('/api/foo', rules)).toBeUndefined()
    expect(resolveRewrite('/loop', rules)).toBeUndefined()
    expect(resolveRewrite('/blog', rules)).toBe('/api/blog-index')
    expect(resolveRewrite('/blog/post-1', rules)).toBe('/api/blog/post-1')
    expect(resolveRewrite('/blog/special/42', rules)).toBe('/api/special/42')
    // Boundary check: `/blogger` must NOT match `/blog/*`
    expect(resolveRewrite('/blogger', rules)).toBeUndefined()
  })

  it('validates PORT_API bounds in resolveApiBase and returns 504 Gateway Timeout on slow upstream in proxyToBackend', async () => {
    expect(resolveApiBase(3008, { APP_ENV: 'production' })).toBeNull()
    expect(resolveApiBase(3008, { APP_ENV: 'production', PORT_API: '-1' })).toBeNull()
    expect(resolveApiBase(3008, { APP_ENV: 'production', PORT_API: '99999' })).toBeNull()
    expect(resolveApiBase(3008, { APP_ENV: 'production', PORT_API: 'Infinity' })).toBeNull()
    expect(resolveApiBase(3008, { APP_ENV: 'production', PORT_API: '3008.5' })).toBeNull()
    expect(resolveApiBase(3008, { APP_ENV: 'production', PORT_API: '4000' })).toBe('http://127.0.0.1:4000')
    expect(resolveApiBase(3008, { APP_ENV: 'local' })).toBe('http://127.0.0.1:3008')

    // Hung upstream hits proxy timeout and returns 504 with Cache-Control: no-store
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const slowBackend = Bun.serve({
      port: 0,
      async fetch() {
        await held
        return new Response('too late')
      },
    })
    try {
      const resp = await proxyToBackend(
        new Request('http://frontend.test/api/slow'),
        `http://127.0.0.1:${slowBackend.port}`,
        undefined,
        undefined,
        { timeoutMs: 40 },
      )
      expect(resp.status).toBe(504)
      expect(resp.headers.get('cache-control')).toBe('no-store')
      const body = await resp.json() as { error: string }
      expect(body.error).toBe('Gateway Timeout')
    }
    finally {
      release()
      slowBackend.stop(true)
    }
  })
})
