import type { ResolvedSitesOptions, SiteContext, SiteStore } from '../src/types'
import { beforeEach, describe, expect, it } from 'bun:test'
import {
  classifyHost,
  clearSiteCache,
  currentSite,
  currentSiteId,
  isPlatformHost,
  normalizeHost,
  requestHost,
  requireSite,
  resolveSiteByHost,
  runWithSite,
  SiteNotResolvedError,
} from '../src/index'

const sampleSite = (overrides: Partial<SiteContext> = {}): SiteContext => ({
  id: 7,
  uuid: 'site-uuid-7',
  name: 'Acme',
  subdomain: 'acme',
  host: 'acme.example.com',
  teamId: 3,
  status: 'active',
  settings: { theme: 'dark' },
  ...overrides,
})

const opts = (overrides: Partial<ResolvedSitesOptions> = {}): ResolvedSitesOptions => ({
  enabled: true,
  baseDomain: 'example.com',
  platformHosts: ['admin.example.com', 'localhost'],
  strict: false,
  trustProxyHost: false,
  cacheTtlSeconds: 60,
  ...overrides,
})

describe('sites multi-tenant resolution & context deep edge cases', () => {
  beforeEach(() => {
    clearSiteCache()
  })

  it('normalizes hosts including uppercase, ports, trailing dots, whitespace, and IPv6 brackets', () => {
    expect(normalizeHost(null)).toBe('')
    expect(normalizeHost(undefined)).toBe('')
    expect(normalizeHost('  StMarks.Example.COM:443.  ')).toBe('stmarks.example.com')
    expect(normalizeHost('EXAMPLE.COM.')).toBe('example.com')
    expect(normalizeHost('[::1]:3000')).toBe('[::1]')
    expect(normalizeHost('[2001:db8::1]:8443')).toBe('[2001:db8::1]')
    expect(normalizeHost('[::1]')).toBe('[::1]')
  })

  it('classifies platform hosts, apex, www, nested subdomains, tenant subdomains, and custom domains', () => {
    const o = opts()
    expect(classifyHost('', o)).toEqual({ kind: 'platform' })
    expect(classifyHost('localhost', o)).toEqual({ kind: 'platform' })
    expect(classifyHost('admin.example.com', o)).toEqual({ kind: 'platform' })
    expect(classifyHost('example.com', o)).toEqual({ kind: 'platform' })
    expect(classifyHost('www.example.com', o)).toEqual({ kind: 'platform' })
    expect(classifyHost('a.b.example.com', o)).toEqual({ kind: 'platform' })
    expect(classifyHost('acme.example.com', o)).toEqual({ kind: 'subdomain', subdomain: 'acme' })
    expect(classifyHost('custom.org', o)).toEqual({ kind: 'custom', domain: 'custom.org' })
    expect(isPlatformHost('WWW.EXAMPLE.COM:443', o)).toBe(true)
    expect(isPlatformHost('tenant.example.com', o)).toBe(false)
  })

  it('respects trustProxyHost fail-closed default and parses comma-separated X-Forwarded-Host hops', () => {
    const headers = new Headers({
      'host': 'internal.service:8080',
      'x-forwarded-host': 'spoofed.attacker.com, Tenant.Example.com:443',
    })
    expect(requestHost(headers, { trustProxyHost: false })).toBe('internal.service')
    expect(requestHost(headers, { trustProxyHost: true })).toBe('tenant.example.com')
    expect(requestHost(new Headers({ host: 'direct.org' }), { trustProxyHost: true })).toBe('direct.org')
  })

  it('caches positive and negative resolutions and bypasses store when disabled or empty', async () => {
    let subCalls = 0
    let domCalls = 0
    const store: SiteStore = {
      async bySubdomain(sub) {
        subCalls += 1
        return sub === 'acme' ? sampleSite() : null
      },
      async byDomain(domain) {
        domCalls += 1
        return domain === 'brand.io' ? sampleSite({ id: 9, host: domain }) : null
      },
    }

    expect(await resolveSiteByHost('acme.example.com', store, opts({ enabled: false }))).toBeNull()
    expect(await resolveSiteByHost('', store, opts())).toBeNull()
    expect(subCalls).toBe(0)

    const s1 = await resolveSiteByHost('ACME.EXAMPLE.COM:443', store, opts())
    const s2 = await resolveSiteByHost('acme.example.com.', store, opts())
    expect(s1?.id).toBe(7)
    expect(s2?.id).toBe(7)
    expect(subCalls).toBe(1)

    // Negative miss is also cached
    expect(await resolveSiteByHost('missing.example.com', store, opts())).toBeNull()
    expect(await resolveSiteByHost('missing.example.com', store, opts())).toBeNull()
    expect(subCalls).toBe(2)

    // Custom domain resolution
    const c1 = await resolveSiteByHost('brand.io', store, opts())
    expect(c1?.id).toBe(9)
    expect(domCalls).toBe(1)

    // Cache clear forces re-lookup
    clearSiteCache()
    await resolveSiteByHost('brand.io', store, opts())
    expect(domCalls).toBe(2)
  })

  it('isolates AsyncLocalStorage site contexts across concurrent async tasks and throws SiteNotResolvedError when absent', async () => {
    expect(currentSite()).toBeUndefined()
    expect(currentSiteId()).toBeUndefined()
    expect(() => requireSite()).toThrow(SiteNotResolvedError)

    const [a, b] = await Promise.all([
      runWithSite(sampleSite({ id: 101 }), async () => {
        await Bun.sleep(5)
        return requireSite().id
      }),
      runWithSite(sampleSite({ id: 202 }), async () => {
        await Bun.sleep(2)
        return currentSiteId()
      }),
    ])

    expect(a).toBe(101)
    expect(b).toBe(202)
    expect(currentSite()).toBeUndefined()
  })
})
