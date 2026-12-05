import { describe, expect, test } from 'bun:test'
import {
  classifyHost,
  clearSiteCache,
  normalizeHost,
  requestHost,
  resolveSiteByHost,
  runWithSite,
  SiteNotResolvedError,
  requireSite,
} from '../src'

describe('@stacksjs/sites multi-tenant host resolution & spoofing edge cases', () => {
  test('normalizeHost lowercases, strips ports, strips trailing dot, and preserves IPv6 brackets cleanly', () => {
    expect(normalizeHost('StMarks.Example.COM:443.')).toBe('stmarks.example.com')
    expect(normalizeHost('[::1]:3000')).toBe('[::1]')
    expect(normalizeHost('  TENANT.EXAMPLE.COM.  ')).toBe('tenant.example.com')
    expect(normalizeHost(null)).toBe('')
    expect(normalizeHost(undefined)).toBe('')
  })

  test('requestHost ignores spoofed X-Forwarded-Host when trustProxyHost is false (fail-closed default)', () => {
    const headers = new Headers({
      'host': 'app.example.com',
      'x-forwarded-host': 'spoofed.example.com, victim.example.com',
    })
    expect(requestHost(headers, { trustProxyHost: false })).toBe('app.example.com')
    expect(requestHost(headers, { trustProxyHost: true })).toBe('victim.example.com')
  })

  test('classifyHost protects apex, www, nested subdomains, and explicit platformHosts from tenant hijacking', () => {
    const opts = { baseDomain: 'stacks.app', platformHosts: ['admin.stacks.app', 'localhost'] }
    expect(classifyHost('stacks.app', opts)).toEqual({ kind: 'platform' })
    expect(classifyHost('www.stacks.app', opts)).toEqual({ kind: 'platform' })
    expect(classifyHost('admin.stacks.app', opts)).toEqual({ kind: 'platform' })
    expect(classifyHost('a.b.stacks.app', opts)).toEqual({ kind: 'platform' })
    expect(classifyHost('', opts)).toEqual({ kind: 'platform' })
    expect(classifyHost('acme.stacks.app', opts)).toEqual({ kind: 'subdomain', subdomain: 'acme' })
    expect(classifyHost('shop.acme.io', opts)).toEqual({ kind: 'custom', domain: 'shop.acme.io' })
  })

  test('requireSite throws SiteNotResolvedError outside runWithSite and isolates nested async contexts', async () => {
    expect(() => requireSite()).toThrow(SiteNotResolvedError)
    clearSiteCache()

    const siteA = { id: 1, uuid: 'u1', name: 'A', subdomain: 'a', host: 'a.stacks.app', teamId: null, status: 'active', settings: {} }
    const siteB = { id: 2, uuid: 'u2', name: 'B', subdomain: 'b', host: 'b.stacks.app', teamId: null, status: 'active', settings: {} }

    const [idA, idB] = await Promise.all([
      runWithSite(siteA, async () => {
        await Bun.sleep(5)
        return requireSite().id
      }),
      runWithSite(siteB, async () => {
        await Bun.sleep(1)
        return requireSite().id
      }),
    ])
    expect([idA, idB]).toEqual([1, 2])

    // Negative cache / store lookup resolves null cleanly for unknown hosts
    const resolved = await resolveSiteByHost('unknown.stacks.app', {
      baseDomain: 'stacks.app',
      platformHosts: [],
      cacheTtlSeconds: 0,
      store: {
        byDomain: async () => null,
        bySubdomain: async () => null,
      },
    })
    expect(resolved).toBeNull()
  })
})
