import { afterEach, describe, expect, it } from 'bun:test'
import { brotliCompressSync, brotliDecompressSync, deflateSync, gunzipSync, gzipSync, inflateSync } from 'node:zlib'
import {
  classifyAgent,
  dailyVisitorHash,
  extractUtmParams,
  generateAnalyticsScript,
  getAnalyticsHead,
  injectAnalyticsHead,
  injectsAnalyticsHead,
  insertAnalyticsHead,
  isAnalyticsDriver,
  isPageviewRequest,
  matchesPathPattern,
  recordPageview,
  referrerHost,
  resetAnalyticsHeadWarnings,
  trackEvent,
} from '../src/index'
import { escapeAttr, jsString, renderHeadTag } from '../src/drivers/shared'

afterEach(() => {
  resetAnalyticsHeadWarnings()
})

describe('analytics — HTML & JS escaping and head tag rendering', () => {
  it('escapes HTML special characters in attributes and prevents </script> breakout in inline JS', () => {
    expect(escapeAttr(`a&b"c'd<e>f`)).toBe('a&amp;b&quot;c&#39;d&lt;e&gt;f')

    const hostileId = `G-123</script><script>alert(1)</script>`
    const serialized = jsString(hostileId)
    expect(serialized).not.toContain('</script>')
    expect(serialized).toContain('\\u003C/script\\u003E')

    const gaScript = generateAnalyticsScript({
      driver: 'google-analytics',
      drivers: { googleAnalytics: { trackingId: hostileId } },
    })
    expect(gaScript).not.toContain('<script>alert(1)')
    expect(gaScript).toContain('\\u003C/script\\u003E')
  })

  it('renders bare boolean attributes for empty values and escapes attribute values once', () => {
    const html = renderHeadTag(['script', {
      'src': 'https://example.com/s.js?a=1&b=2',
      'data-domain': 'x" onclick="evil()',
      'nonce': 'abc123+/=',
      'defer': '',
    }])
    expect(html).toContain(' defer>')
    expect(html).toContain('nonce="abc123+/="')
    expect(html).toContain('src="https://example.com/s.js?a=1&amp;b=2"')
    expect(html).toContain('data-domain="x&quot; onclick=&quot;evil()"')
  })

  it('validates driver registry, enabled=false gate, and misconfigured drivers', () => {
    expect(isAnalyticsDriver('plausible')).toBe(true)
    expect(isAnalyticsDriver('unknown-driver')).toBe(false)
    expect(isAnalyticsDriver(123)).toBe(false)

    // Disabled returns empty even if driver is misconfigured
    expect(getAnalyticsHead({
      enabled: false,
      driver: 'plausible',
      drivers: {},
    })).toEqual([])

    // Default analyticshq with no siteId is a no-op
    expect(getAnalyticsHead({})).toEqual([])

    // Explicit third-party driver missing required config throws loudly
    expect(() => getAnalyticsHead({ driver: 'plausible', drivers: {} })).toThrow(/not configured/)
    expect(() => getAnalyticsHead({ driver: 'fathom', drivers: {} })).toThrow(/not configured/)
    expect(() => getAnalyticsHead({ driver: 'google-analytics', drivers: {} })).toThrow(/not configured/)
    expect(() => getAnalyticsHead({ driver: 'self-hosted', drivers: { selfHosted: { siteId: 's1' } as never } })).toThrow(/not configured/)
  })
})

describe('analytics — path matching & head injection edge cases', () => {
  it('matches glob patterns with *, **, trailing /**, and regex metacharacters', () => {
    expect(matchesPathPattern('/dashboard/**', '/dashboard')).toBe(true)
    expect(matchesPathPattern('/dashboard/**', '/dashboard/a/b/c')).toBe(true)
    expect(matchesPathPattern('/dashboard/**', '/dashboard-other')).toBe(false)
    expect(matchesPathPattern('/admin/*/settings', '/admin/123/settings')).toBe(true)
    expect(matchesPathPattern('/admin/*/settings', '/admin/1/2/settings')).toBe(false)
    // Regex metacharacters in path pattern must be escaped literally
    expect(matchesPathPattern('/v1.0/a+b(c)', '/v1.0/a+b(c)')).toBe(true)
    expect(matchesPathPattern('/v1.0/a+b(c)', '/v1X0/aab(c)')).toBe(false)

    expect(injectsAnalyticsHead(undefined, '/')).toBe(false)
    expect(injectsAnalyticsHead({ injectHead: false }, '/')).toBe(false)
    expect(injectsAnalyticsHead({ injectHead: true }, '/dashboard/users')).toBe(false)
    expect(injectsAnalyticsHead({ injectHead: true }, '/pricing')).toBe(true)
  })

  it('handles duplicate detection, missing </head>, case-insensitive </HEAD >, and gzip/br/deflate round-trip', async () => {
    const tags = getAnalyticsHead({
      driver: 'plausible',
      drivers: { plausible: { domain: 'stacksjs.com' } },
    })

    expect(insertAnalyticsHead('<html><body>no head</body></html>', tags).outcome).toBe('no-head')
    expect(insertAnalyticsHead('<html><head></head></html>', []).outcome).toBe('no-tags')

    const inserted = insertAnalyticsHead('<html><HEAD><title>T</title></HEAD ><body></body></html>', tags)
    expect(inserted.outcome).toBe('injected')
    expect(inserted.html).toContain('plausible.io/js/script.js')

    // Re-inserting detects duplicate
    expect(insertAnalyticsHead(inserted.html, tags).outcome).toBe('duplicate')

    // Compressed response round-trip (gzip, br, deflate) and unsupported encoding pass-through
    const config = {
      injectHead: true,
      driver: 'plausible' as const,
      drivers: { plausible: { domain: 'stacksjs.com' } },
    }
    const rawHtml = '<!doctype html><html><head><title>Hi</title></head><body>ok</body></html>'
    const rawBytes = new TextEncoder().encode(rawHtml)

    for (const [enc, compress, decompress] of [
      ['gzip', gzipSync, gunzipSync],
      ['br', brotliCompressSync, brotliDecompressSync],
      ['deflate', deflateSync, inflateSync],
    ] as const) {
      const req = new Request('https://stacksjs.com/about')
      const res = new Response(compress(rawBytes), {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-encoding': enc,
          'etag': '"abc"',
          'content-length': '999',
        },
      })
      const out = await injectAnalyticsHead(req, res, config)
      expect(out).toBeDefined()
      expect(out!.headers.get('etag')).toBeNull()
      expect(out!.headers.get('content-length')).toBeNull()
      const decoded = new TextDecoder().decode(decompress(new Uint8Array(await out!.arrayBuffer())))
      expect(decoded).toContain('data-domain="stacksjs.com"')
    }

    // Unsupported encoding (zstd) returns undefined
    const zstdRes = new Response(rawBytes, {
      status: 200,
      headers: { 'content-type': 'text/html', 'content-encoding': 'zstd' },
    })
    expect(await injectAnalyticsHead(new Request('https://stacksjs.com/about'), zstdRes, config)).toBeUndefined()

    // Non-GET, fragment header, non-200, non-HTML all skipped
    expect(await injectAnalyticsHead(
      new Request('https://stacksjs.com/about', { method: 'POST' }),
      new Response(rawHtml, { status: 200, headers: { 'content-type': 'text/html' } }),
      config,
    )).toBeUndefined()
    expect(await injectAnalyticsHead(
      new Request('https://stacksjs.com/about'),
      new Response(rawHtml, { status: 200, headers: { 'content-type': 'text/html', 'x-stx-fragment': 'true' } }),
      config,
    )).toBeUndefined()
    expect(await injectAnalyticsHead(
      new Request('https://stacksjs.com/about'),
      new Response(rawHtml, { status: 404, headers: { 'content-type': 'text/html' } }),
      config,
    )).toBeUndefined()
  })
})

describe('analytics — capture filtering, UTM bounds, visitor hash & DB sanitization', () => {
  it('filters bots, non-GET, asset extensions, internal prefixes, and non-HTML Accept headers', () => {
    const browserHeaders = new Headers({
      'accept': 'text/html,application/xhtml+xml',
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
    })
    expect(isPageviewRequest('GET', '/docs/getting-started', browserHeaders)).toBe(true)
    expect(isPageviewRequest('POST', '/docs', browserHeaders)).toBe(false)
    expect(isPageviewRequest('GET', '/app.js', browserHeaders)).toBe(false)
    expect(isPageviewRequest('GET', '/logo.WEBP', browserHeaders)).toBe(false)
    expect(isPageviewRequest('GET', '/api/users', browserHeaders)).toBe(false)
    expect(isPageviewRequest('GET', '/__internal', browserHeaders)).toBe(false)
    expect(isPageviewRequest('GET', '/_img/a.png', browserHeaders)).toBe(false)

    // Accept: application/json rejected; empty Accept allowed
    expect(isPageviewRequest('GET', '/page', new Headers({ 'accept': 'application/json', 'user-agent': 'Mozilla/5.0' }))).toBe(false)
    expect(isPageviewRequest('GET', '/page', new Headers({ 'user-agent': 'Mozilla/5.0' }))).toBe(true)

    // Missing UA or bot/crawler/headless/curl/wget rejected
    expect(isPageviewRequest('GET', '/page', new Headers({ accept: 'text/html' }))).toBe(false)
    for (const botUa of ['Googlebot/2.1', 'curl/8.4.0', 'HeadlessChrome/120', 'python-requests/2.31', 'UptimeMonitor/1.0']) {
      expect(isPageviewRequest('GET', '/page', new Headers({ 'accept': 'text/html', 'user-agent': botUa }))).toBe(false)
    }
  })

  it('extracts only UTM params, trims whitespace, caps at 255 chars, and drops tokens/PII query params', () => {
    const longCampaign = 'c'.repeat(400)
    const utm = extractUtmParams(`https://stacksjs.com/signup?utm_source=%20newsletter%20&utm_campaign=${longCampaign}&utm_term=%20%20&code=secret_oauth&token=xyz`)
    expect(utm.utm_source).toBe('newsletter')
    expect(utm.utm_campaign).toHaveLength(255)
    expect(utm.utm_term).toBeUndefined()
    expect((utm as Record<string, unknown>).code).toBeUndefined()
    expect((utm as Record<string, unknown>).token).toBeUndefined()
    expect(extractUtmParams('http://[invalid-url')).toEqual({})
  })

  it('computes deterministic daily rotating HMAC visitor hash and rejects empty salt', () => {
    expect(() => dailyVisitorHash('1.2.3.4', 'Mozilla/5.0', '')).toThrow(/dailySalt/)

    const h1 = dailyVisitorHash(' 1.2.3.4 ', ' Mozilla/5.0 ', 'salt-1', '2026-05-01T00:00:00Z')
    const h2 = dailyVisitorHash('1.2.3.4', 'Mozilla/5.0', 'salt-1', '2026-05-01T23:59:59Z')
    const hNextDay = dailyVisitorHash('1.2.3.4', 'Mozilla/5.0', 'salt-1', '2026-05-02T00:00:00Z')
    const hOtherSalt = dailyVisitorHash('1.2.3.4', 'Mozilla/5.0', 'salt-2', '2026-05-01T12:00:00Z')

    expect(h1).toHaveLength(64)
    expect(h1).toBe(h2)
    expect(h1).not.toBe(hNextDay)
    expect(h1).not.toBe(hOtherSalt)
  })

  it('classifies devices/browsers and handles referrerHost self-referral & invalid URLs', () => {
    expect(classifyAgent('Mozilla/5.0 (iPad; CPU OS 17_0) AppleWebKit/605 Safari/605')).toEqual({ device: 'tablet', browser: 'safari' })
    expect(classifyAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) CriOS/120.0')).toEqual({ device: 'mobile', browser: 'chrome' })
    expect(classifyAgent('Mozilla/5.0 Windows NT 10.0 Edg/120.0 Chrome/120.0 Safari/537.36')).toEqual({ device: 'desktop', browser: 'edge' })
    expect(classifyAgent('Mozilla/5.0 OPR/106.0 Chrome/120.0')).toEqual({ device: 'desktop', browser: 'opera' })
    expect(classifyAgent('CustomAgent/1.0')).toEqual({ device: 'desktop', browser: 'other' })

    expect(referrerHost('https://example.com/a', 'EXAMPLE.COM')).toBeNull()
    expect(referrerHost('https://news.ycombinator.com/item?id=1', 'example.com')).toBe('news.ycombinator.com')
    expect(referrerHost('not a url', 'example.com')).toBeNull()
    expect(referrerHost(null, 'example.com')).toBeNull()
  })

  it('bounds and sanitizes trackEvent and recordPageview payloads and never throws on DB failure', async () => {
    const inserted: Array<Record<string, unknown>> = []
    const mockDb = {
      insertInto: () => ({
        values: (row: Record<string, unknown>) => ({
          execute: async () => { inserted.push(row) },
        }),
      }),
    } as never

    // Empty name rejected
    expect(await trackEvent({ name: '   ' }, { db: mockDb })).toBe(false)

    // Field bounds: name <= 100, category <= 50, currency <= 3 uppercase, NaN/Infinity value omitted
    const ok = await trackEvent({
      name: 'x'.repeat(150),
      category: 'y'.repeat(80),
      url: `https://stacksjs.com/${'p'.repeat(2500)}?utm_source=gh&secret=drop`,
      referrer: 'https://stacksjs.com/internal',
      value: Number.NaN,
      currency: ' usd ',
      timestamp: 'invalid-date',
    }, { db: mockDb })
    expect(ok).toBe(true)
    expect(inserted).toHaveLength(1)
    expect((inserted[0]!.name as string)).toHaveLength(100)
    expect((inserted[0]!.category as string)).toHaveLength(50)
    expect((inserted[0]!.path as string)).toHaveLength(2048)
    expect(inserted[0]!.currency).toBe('USD')
    expect(inserted[0]!.value).toBeUndefined()
    const props = JSON.parse(inserted[0]!.properties as string)
    expect(props.referrer).toBeUndefined() // self-referral dropped
    expect(props.utm_source).toBe('gh')

    // Host header injection rejected in recordPageview x-forwarded-host
    const req = new Request('https://app.internal:3000/home', {
      headers: {
        'accept': 'text/html',
        'user-agent': 'Mozilla/5.0 Firefox/120.0',
        'x-forwarded-host': 'evil.com/path?x=1, proxy.local',
      },
    })
    await recordPageview(req, { db: mockDb })
    expect(inserted).toHaveLength(2)
    const pvProps = JSON.parse(inserted[1]!.properties as string)
    expect(pvProps.host).toBe('app.internal:3000') // fell back from invalid forwarded host

    // Failing DB never throws
    const failingDb = {
      insertInto: () => ({ values: () => ({ execute: async () => { throw new Error('disk full') } }) }),
    } as never
    expect(await trackEvent({ name: 'signup' }, { db: failingDb })).toBe(false)
    await expect(recordPageview(req, { db: failingDb })).resolves.toBeUndefined()
  })
})
