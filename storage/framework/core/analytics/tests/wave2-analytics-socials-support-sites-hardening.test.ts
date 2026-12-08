import { Buffer } from 'node:buffer'
import { createHmac, generateKeyPairSync, sign } from 'node:crypto'
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib'
import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import * as security from '@stacksjs/security'
import { getAnalyticsHqHead } from '../src/drivers/analyticshq'
import { getFathomAnalyticsHead } from '../src/drivers/fathom'
import { getPlausibleAnalyticsHead, plausibleScriptUrl } from '../src/drivers/plausible'
import { renderHeadTag, validateScriptUrl } from '../src/drivers/shared'
import { injectAnalyticsHead, resetAnalyticsHeadWarnings } from '../src/inject'
import { rollupDailyAnalytics } from '../src/retention'
import { clearSigningKeyCache, verifyIdToken } from '../../socials/src/id-token'
import { FacebookProvider } from '../../socials/src/drivers/facebook'
import { MastodonPublishingDriver, normalizeInstance } from '../../socials/src/drivers/mastodon'
import { StacksIssuerProvider } from '../../socials/src/drivers/stacks-issuer'
import { assertSafePublicHttpsUrlWithDns } from '../../socials/src/url-guard'
import { createSupportClient, SupportError } from '../../support/src/server'
import { clearSiteCache, resolveSiteByHost } from '../../sites/src/resolver'

const originalFetch = globalThis.fetch

afterEach(() => {
  mock.restore()
  globalThis.fetch = originalFetch
  resetAnalyticsHeadWarnings()
  clearSigningKeyCache()
  clearSiteCache()
})

describe('W2-22: analytics, socials, support, and sites hardening', () => {
  // #138: Stored XSS via unvalidated scriptUrl scheme
  it('#138 rejects dangerous scriptUrl schemes across analytics drivers and renderHeadTag', () => {
    const dangerous = [
      'javascript:alert(1)',
      'data:text/javascript,alert(1)',
      'vbscript:msgbox(1)',
      'blob:https://example.com/123',
      'http://evil.example/script.js',
      '//evil.example/script.js',
      '/\\evil.example/script.js',
      'https://user:pass@example.com/script.js',
      'https://example.com/script.js\n',
    ]

    for (const bad of dangerous) {
      expect(() => validateScriptUrl(bad)).toThrow()
      expect(() => getAnalyticsHqHead({ siteId: 's1', scriptUrl: bad })).toThrow()
      expect(() => getFathomAnalyticsHead({ siteId: 's1', scriptUrl: bad })).toThrow()
      expect(() => plausibleScriptUrl({ domain: 'example.com', scriptUrl: bad })).toThrow()
      expect(() => getPlausibleAnalyticsHead({ domain: 'example.com', scriptUrl: bad })).toThrow()
      expect(() => renderHeadTag(['script', { src: bad }])).toThrow()
    }

    // Valid HTTPS, root-relative, and local dev HTTP are accepted
    expect(validateScriptUrl('https://stats.example.com/script.js')).toBe('https://stats.example.com/script.js')
    expect(validateScriptUrl('/js/analytics.js')).toBe('/js/analytics.js')
    expect(validateScriptUrl('http://localhost:3000/script.js')).toBe('http://localhost:3000/script.js')
  })

  // #139: Async brotli/gzip & bounded HTML size in injectAnalyticsHead
  it('#139 compresses brotli asynchronously and skips oversized HTML responses without OOM', async () => {
    const config = {
      enabled: true,
      injectHead: true,
      driver: 'plausible' as const,
      drivers: { plausible: { domain: 'example.com' } },
    }

    const html = '<!doctype html><html><head><title>Hi</title></head><body>Hello</body></html>'
    const brBody = brotliCompressSync(Buffer.from(html))
    const req = new Request('https://example.com/about')
    const res = new Response(brBody, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-encoding': 'br',
      },
    })

    const injected = await injectAnalyticsHead(req, res, config)
    expect(injected).toBeDefined()
    const out = brotliDecompressSync(Buffer.from(await injected!.arrayBuffer())).toString('utf8')
    expect(out).toContain('plausible.io/js/script.js')
    expect(out).toContain('</head>')

    // Oversized response returns undefined (left untouched)
    const bigHtml = `<!doctype html><html><head></head><body>${'x'.repeat(2048)}</body></html>`
    const bigRes = new Response(bigHtml, {
      status: 200,
      headers: { 'content-type': 'text/html' },
    })
    const skipped = await injectAnalyticsHead(req, bigRes, config, { maxBodyBytes: 512 })
    expect(skipped).toBeUndefined()
  })

  // #159: UUID cursor pagination & bounded rollup cardinality
  it('#159 paginates UUID primary keys without silent truncation and bounds rollup cardinality', async () => {
    const rows = [
      { id: '0195a000-0000-7000-8000-000000000001', name: 'pageview', path: '/p1', properties: JSON.stringify({ visitorHash: 'v1', referrer: 'r1' }), created_at: '2026-07-04 01:00:00' },
      { id: '0195a000-0000-7000-8000-000000000002', name: 'pageview', path: '/p2', properties: JSON.stringify({ visitorHash: 'v2', referrer: 'r2' }), created_at: '2026-07-04 02:00:00' },
      { id: '0195a000-0000-7000-8000-000000000003', name: 'pageview', path: '/p3', properties: JSON.stringify({ visitorHash: 'v3', referrer: 'r3' }), created_at: '2026-07-04 03:00:00' },
      { id: '0195a000-0000-7000-8000-000000000004', name: 'pageview', path: '/p4', properties: JSON.stringify({ visitorHash: 'v4', referrer: 'r4' }), created_at: '2026-07-04 04:00:00' },
      { id: '0195a000-0000-7000-8000-000000000005', name: 'signup', path: '/signup', properties: JSON.stringify({ visitorHash: 'v5' }), created_at: '2026-07-04 05:00:00' },
    ]

    let queries = 0
    const mockDb = {
      selectFrom: () => {
        let minId: string | null = null
        let limitN = 100
        const builder: any = {
          select: () => builder,
          where: (col: string, op: string, val: unknown) => {
            if (col === 'id' && op === '>')
              minId = String(val)
            return builder
          },
          orderBy: () => builder,
          limit: (n: number) => {
            limitN = n
            return builder
          },
          execute: async () => {
            queries++
            const filtered = minId ? rows.filter(r => r.id > minId!) : rows
            return filtered.slice(0, limitN)
          },
        }
        return builder
      },
    }

    const rollup = await rollupDailyAnalytics({
      date: '2026-07-04',
      batchSize: 2,
      maxCardinality: 2,
      maxUniqueVisitors: 3,
      db: mockDb as any,
    })

    // All 5 UUID rows read across 3 batches (2 + 2 + 1)
    expect(queries).toBe(3)
    expect(rollup.totalEvents).toBe(5)
    expect(rollup.pageviews).toBe(4)
    expect(rollup.customEvents).toBe(1)
    // Visitor cardinality capped at 3
    expect(rollup.uniqueVisitors).toBe(3)
    // Page map cardinality capped (2 explicit + '(other)' overflow bucket)
    expect(rollup.topPages.find(p => p.path === '(other)')?.count).toBe(2)
  })

  // #141: OIDC azp validation, DNS-rebinding SSRF, bounded JWKS body
  it('#141 enforces OIDC azp on multi-audience tokens, DNS-rebinding SSRF checks, and JWKS body limits', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const jwk = publicKey.export({ format: 'jwk' }) as { n: string, e: string }
    const now = 1_760_000_000_000
    const makeToken = (claims: Record<string, unknown>) => {
      const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })).toString('base64url')
      const p = Buffer.from(JSON.stringify({ iss: 'https://idp.example', sub: 'u1', exp: Math.floor(now / 1000) + 600, ...claims })).toString('base64url')
      const s = sign('sha256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url')
      return `${h}.${p}.${s}`
    }

    globalThis.fetch = (async () => Response.json({
      keys: [{ kty: 'RSA', kid: 'k1', alg: 'RS256', use: 'sig', n: jwk.n, e: jwk.e }],
    })) as unknown as typeof fetch

    const baseOpts = {
      jwksUrl: 'https://idp.example/keys',
      issuer: 'https://idp.example',
      audience: 'my-client',
      now,
      resolve: async () => ['93.184.216.34'],
    }

    // Multi-aud without azp -> rejected
    await expect(verifyIdToken(makeToken({ aud: ['other-client', 'my-client'] }), baseOpts)).rejects.toThrow('azp')
    // Multi-aud with wrong azp -> rejected
    await expect(verifyIdToken(makeToken({ aud: ['other-client', 'my-client'], azp: 'other-client' }), baseOpts)).rejects.toThrow('azp')
    // Single-aud with wrong azp -> rejected
    await expect(verifyIdToken(makeToken({ aud: 'my-client', azp: 'other-client' }), baseOpts)).rejects.toThrow('azp')
    // Multi-aud with matching azp -> accepted
    expect((await verifyIdToken(makeToken({ aud: ['other-client', 'my-client'], azp: 'my-client' }), baseOpts)).sub).toBe('u1')

    // DNS rebinding to cloud metadata IP -> rejected before fetch
    clearSigningKeyCache()
    await expect(verifyIdToken(makeToken({ aud: 'my-client' }), {
      ...baseOpts,
      resolve: async () => ['169.254.169.254'],
    })).rejects.toThrow('public host')

    // StacksIssuerProvider also rejects private DNS resolution
    const issuer = new StacksIssuerProvider({
      issuer: 'https://rebind.example/oauth',
      clientId: 'cid',
      clientSecret: 'csec',
      redirectUrl: 'https://app.example/cb',
      userInfoUrl: 'https://rebind.example/me',
      resolve: async () => ['10.0.0.1'],
    })
    await expect(issuer.getClaims('tok')).rejects.toThrow('public host')

    // Oversized JWKS body -> rejected
    clearSigningKeyCache()
    globalThis.fetch = (async () => new Response('x'.repeat(300 * 1024), { status: 200 })) as unknown as typeof fetch
    await expect(verifyIdToken(makeToken({ aud: 'my-client' }), baseOpts)).rejects.toThrow('exceeded maximum size')

    // Direct DNS guard rejects SIIT/NAT64/6to4
    await expect(assertSafePublicHttpsUrlWithDns('https://siit.example', 'URL', async () => ['::ffff:0:127.0.0.1'])).rejects.toThrow('public host')
    await expect(assertSafePublicHttpsUrlWithDns('https://nat64.example', 'URL', async () => ['64:ff9b::169.254.169.254'])).rejects.toThrow('public host')
  })

  // #142: FacebookProvider appsecret_proof + app_id verification
  it('#142 attaches appsecret_proof and verifies app_id in FacebookProvider.getUserByToken()', async () => {
    const calls: Array<{ url: string, auth: string | null }> = []
    const token = 'EAABsbCS1iHgBA-secret-user-token'
    const secret = 'fb-app-secret-123'
    const expectedProof = createHmac('sha256', secret).update(token).digest('hex')

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const req = input instanceof Request ? input : null
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const auth = new Headers(init?.headers ?? req?.headers).get('authorization')
      calls.push({ url, auth })
      if (url.includes('/app?'))
        return Response.json({ id: 'fb-app-1' })
      if (url.includes('/me?'))
        return Response.json({ id: 'fb-user-9', name: 'Grace', email: 'grace@example.com' })
      return Response.json({})
    }) as unknown as typeof fetch

    const fb = new FacebookProvider({ clientId: 'fb-app-1', clientSecret: secret, redirectUrl: 'https://app.example/cb' })
    const user = await fb.getUserByToken(token)
    expect(user.id).toBe('fb-user-9')
    expect(calls).toHaveLength(2)
    expect(new URL(calls[0]!.url).searchParams.get('appsecret_proof')).toBe(expectedProof)
    expect(new URL(calls[1]!.url).searchParams.get('appsecret_proof')).toBe(expectedProof)
    expect(calls[0]!.url).not.toContain(token)
    expect(calls[1]!.url).not.toContain(token)
    expect(calls[0]!.auth).toBe(`Bearer ${token}`)

    // Confused-deputy token minted by attacker's app -> rejected
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/app?'))
        return Response.json({ id: 'attacker-app-999' })
      throw new Error('must not call /me for foreign-app token')
    }) as unknown as typeof fetch

    await expect(fb.getUserByToken(token)).rejects.toThrow('not issued to this application')
  })

  // #164: Mastodon plaintext HTTP rejection & bounded limits cache
  it('#164 rejects plaintext http:// Mastodon instances by default and bounds instance limits cache', async () => {
    expect(() => normalizeInstance('http://mastodon.social')).toThrow('https://')
    expect(normalizeInstance('http://mastodon.social', { allowHttp: true })).toBe('http://mastodon.social')

    const driver = new MastodonPublishingDriver()
    spyOn(security, 'fetchPublicUrl').mockRejectedValue(new Error('network unreachable'))
    // Populate > 256 distinct instances via failing lookup (cached with retry TTL)
    for (let i = 0; i < 270; i++) {
      await driver.instanceLimits({ handle: `u${i}`, did: `https://inst-${i}.invalid`, accessToken: 'tok' })
    }
    const cacheMap = (driver as unknown as { limits: Map<string, unknown> }).limits
    expect(cacheMap.size).toBeLessThanOrEqual(256)
  })

  // #143: Support server SSRF hardening (no unconditional loopback, SIIT/NAT64/6to4/Teredo, DNS rebinding)
  it('#143 blocks loopback by default, IPv6 transition SSRF addresses, and DNS rebinding in @stacksjs/support', async () => {
    for (const bad of [
      'http://localhost:8080',
      'https://localhost',
      'http://127.0.0.1:8080',
      'https://127.0.0.1',
      'https://[::1]',
      'https://[::127.0.0.1]',
      'https://[::ffff:0:127.0.0.1]',
      'https://[64:ff9b::169.254.169.254]',
      'https://[64:ff9b:1::1]',
      'https://[2002:7f00:0001::1]',
      'https://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]',
    ]) {
      expect(() => createSupportClient({ url: bad, key: 'k', project: 'p' })).toThrow(SupportError)
    }

    // DNS rebinding caught at request time
    const rebindClient = createSupportClient({
      url: 'https://rebind.support.example',
      key: 'k',
      project: 'p',
      resolve: async () => ['169.254.169.254'],
      fetch: async () => {
        throw new Error('fetch must not be called when DNS resolves to private IP')
      },
    })
    await expect(rebindClient.conversations.list()).rejects.toMatchObject({ code: 'configuration' })
  })

  // #163: cacheTtlSeconds: 0 disables site resolution cache
  it('#163 disables positive and negative caching when cacheTtlSeconds is 0', async () => {
    let domainLookups = 0
    let subLookups = 0
    const store = {
      async byDomain(domain: string) {
        domainLookups++
        return domainLookups === 1 ? null : { id: 1, uuid: 'u1', name: 'Site', subdomain: 's', host: domain, teamId: null, status: 'active', settings: {} }
      },
      async bySubdomain(sub: string) {
        subLookups++
        return { id: subLookups, uuid: `u${subLookups}`, name: 'Site', subdomain: sub, host: `${sub}.app.test`, teamId: null, status: 'active', settings: {} }
      },
    }

    const opts = {
      enabled: true,
      baseDomain: 'app.test',
      platformHosts: [],
      strict: false,
      trustProxyHost: false,
      trustedProxies: [],
      trustedProxyHops: 1,
      cacheTtlSeconds: 0,
    }

    // Positive lookup hits store every time (no 1-second floor)
    const first = await resolveSiteByHost('acme.app.test', store, opts)
    const second = await resolveSiteByHost('acme.app.test', store, opts)
    expect(subLookups).toBe(2)
    expect(first?.id).toBe(1)
    expect(second?.id).toBe(2)

    // Negative lookup is not cached either
    const miss = await resolveSiteByHost('custom.example', store, opts)
    const hit = await resolveSiteByHost('custom.example', store, opts)
    expect(domainLookups).toBe(2)
    expect(miss).toBeNull()
    expect(hit?.id).toBe(1)
  })
})
