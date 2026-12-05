import type { ResolvedSitesOptions, SiteContext, SiteStore } from '../src/types'
import { beforeEach, describe, expect, it } from 'bun:test'
import {
  clearSiteCache,
  forSite,
  normalizeHost,
  requestHost,
  resolveSiteByHost,
  runWithSite,
  SiteNotResolvedError,
  toSiteSnapshot,
} from '../src/index'

const site = (id: number, host: string): SiteContext => ({
  id,
  uuid: `uuid-${id}`,
  name: `Site ${id}`,
  subdomain: `site-${id}`,
  host,
  teamId: 1,
  status: 'active',
  settings: { theme: 'light' },
})

const opts = (overrides: Partial<ResolvedSitesOptions> = {}): ResolvedSitesOptions => ({
  enabled: true,
  baseDomain: 'example.com',
  platformHosts: ['localhost'],
  strict: false,
  trustProxyHost: false,
  trustedProxies: [],
  trustedProxyHops: 1,
  cacheTtlSeconds: 60,
  ...overrides,
})

describe('@stacksjs/sites Round 2 hardening', () => {
  beforeEach(() => {
    clearSiteCache()
  })

  it('rejects Host header injection payloads, unclosed IPv6 brackets, whitespace, and strips multiple trailing dots', () => {
    expect(normalizeHost('acme.example.com..')).toBe('acme.example.com')
    expect(normalizeHost('acme.example.com:8443')).toBe('acme.example.com')
    expect(normalizeHost('[::1]:3000')).toBe('[::1]')

    for (const bad of [
      'acme.example.com\r\nX-Injected: 1',
      'acme.example.com/path',
      'acme.example.com\\evil',
      'user@acme.example.com',
      'acme.example.com?q=1',
      'acme.example.com#frag',
      'acme example.com',
      '[::1',
      '   ',
    ]) {
      expect(normalizeHost(bad)).toBe('')
    }
  })

  it('enforces trustedProxies CIDR matching, IPv4-mapped IPv6 peers, multi-hop selection, and NaN trustedProxyHops fallback', () => {
    const headers = new Headers({
      'host': 'origin.internal:8080',
      'x-forwarded-host': 'spoofed.evil.com, edge.tenant.example.com:443, lb.tenant.example.com',
    })

    // Untrusted peer IP ignores X-Forwarded-Host even when trustProxyHost is true
    expect(requestHost(headers, { trustProxyHost: true, trustedProxies: ['10.0.0.0/8'], trustedProxyHops: 1 }, '203.0.113.5'))
      .toBe('origin.internal')

    // Missing remoteAddress fails closed when trustedProxies is configured
    expect(requestHost(headers, { trustProxyHost: true, trustedProxies: ['10.0.0.0/8'], trustedProxyHops: 1 }, undefined))
      .toBe('origin.internal')

    // Trusted IPv4 CIDR peer picks rightmost hop (trustedProxyHops: 1)
    expect(requestHost(headers, { trustProxyHost: true, trustedProxies: ['10.0.0.0/8'], trustedProxyHops: 1 }, '10.42.0.9'))
      .toBe('lb.tenant.example.com')

    // IPv4-mapped IPv6 peer matches IPv4 CIDR and trustedProxyHops: 2 picks second-from-right hop
    expect(requestHost(headers, { trustProxyHost: true, trustedProxies: ['10.0.0.0/8'], trustedProxyHops: 2 }, '::ffff:10.42.0.9'))
      .toBe('edge.tenant.example.com')

    // NaN trustedProxyHops falls back to 1 instead of silently discarding forwarded host
    expect(requestHost(headers, { trustProxyHost: true, trustedProxies: ['10.0.0.0/8'], trustedProxyHops: Number.NaN }, '10.1.2.3'))
      .toBe('lb.tenant.example.com')
  })

  it('isolates positive cache from negative-cache DoS floods, handles NaN cacheTtlSeconds, and isolates distinct stores', async () => {
    let acmeLookups = 0
    const storeA: SiteStore = {
      async bySubdomain(sub) {
        if (sub === 'acme') {
          acmeLookups++
          return site(1, 'acme.example.com')
        }
        return null
      },
      async byDomain() { return null },
    }
    const storeB: SiteStore = {
      async bySubdomain(sub) {
        return sub === 'acme' ? site(99, 'acme.example.com') : null
      },
      async byDomain() { return null },
    }

    const config = opts({ cacheTtlSeconds: Number.NaN })
    expect((await resolveSiteByHost('acme.example.com', storeA, config))?.id).toBe(1)
    // Distinct store must NOT get storeA's cached entry
    expect((await resolveSiteByHost('acme.example.com', storeB, config))?.id).toBe(99)

    // Flood 550 unknown hosts (> MAX_NEGATIVE_CACHE_ENTRIES = 500)
    for (let i = 0; i < 550; i++)
      await resolveSiteByHost(`unknown-${i}.example.com`, storeA, config)

    // Legitimate tenant entry must still be positively cached (no extra DB hit)
    expect((await resolveSiteByHost('acme.example.com', storeA, config))?.id).toBe(1)
    expect(acmeLookups).toBe(1)
  })

  it('scopes queries via forSite with ALS context or explicit siteId and serializes toSiteSnapshot safely', () => {
    const calls: Array<[string, string, number]> = []
    const qb = {
      where(col: string, op: string, val: number) {
        calls.push([col, op, val])
        return qb
      },
    }

    // Without context or explicit siteId -> throws SiteNotResolvedError
    expect(() => forSite(qb)).toThrow(SiteNotResolvedError)

    // Explicit siteId works outside ALS
    forSite(qb, 'tenant_site_id', 42)
    expect(calls).toEqual([['tenant_site_id', '=', 42]])

    // Ambient ALS context works
    runWithSite(site(77, 'seven.example.com'), () => {
      forSite(qb)
    })
    expect(calls[1]).toEqual(['site_id', '=', 77])

    // Snapshot shape
    expect(toSiteSnapshot(null)).toBeNull()
    expect(toSiteSnapshot(undefined)).toBeNull()
    expect(toSiteSnapshot(site(5, 'five.example.com'))).toEqual({
      id: 5,
      uuid: 'uuid-5',
      name: 'Site 5',
      subdomain: 'site-5',
      settings: { theme: 'light' },
    })
  })
})
