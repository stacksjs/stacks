import { describe, expect, test } from 'bun:test'
import {
  authorizeMarketplaceInstall,
  createMarketplaceCatalog,
  generateMarketplaceSigningKeypair,
  issueMarketplaceLicense,
  MarketplaceCatalog,
  registry,
  seedBuiltInListings,
  verifyMarketplaceLicense,
} from '../src'
import type { MarketplaceListing } from '../src'

describe('Stacks Marketplace core (#963)', () => {
  const paidComponent: MarketplaceListing = {
    id: 'acme/analytics-grid',
    name: 'Analytics Grid',
    description: 'High-density STX financial table component',
    version: '2.1.0',
    kind: 'component',
    pricing: { model: 'one-time', amountCents: 4900, currency: 'USD' },
    author: { name: 'Acme Labs', handle: 'acme' },
    source: { package: '@acme/analytics-grid', sha256: 'a'.repeat(64) },
    tags: ['tables', 'analytics', 'pro'],
    publishedAt: '2026-06-01T00:00:00.000Z',
    verified: true,
  }

  const paidApp: MarketplaceListing = {
    id: 'acme/crm-app',
    name: 'Stacks CRM',
    description: 'Complete multi-tenant CRM Stacks app',
    version: '1.4.2',
    kind: 'app',
    pricing: { model: 'subscription', amountCents: 1900, currency: 'USD', interval: 'month' },
    author: { name: 'Acme Labs', handle: 'acme' },
    source: { github: 'acme/stacks-crm' },
    tags: ['crm', 'saas'],
    publishedAt: '2026-07-01T00:00:00.000Z',
  }

  const freeFunction: MarketplaceListing = {
    id: 'stacksjs/date-utils',
    name: 'Date Utils',
    description: 'Zero-dependency date formatting helper functions',
    version: '1.0.0',
    kind: 'function',
    pricing: { model: 'free' },
    author: { name: 'Stacks', handle: 'stacksjs' },
    source: { package: '@stacksjs/date-utils' },
    tags: ['dates', 'utilities'],
    publishedAt: '2026-05-01T00:00:00.000Z',
    verified: true,
  }

  test('publishes, searches, filters, and sorts free and paid libs and apps', () => {
    const catalog = createMarketplaceCatalog([
      ...seedBuiltInListings(registry),
      paidComponent,
      paidApp,
      freeFunction,
    ])

    expect(catalog.list().length).toBe(registry.length + 3)
    expect(catalog.search({ pricing: 'free' }).every(item => item.pricing.model === 'free')).toBe(true)
    expect(catalog.search({ pricing: 'paid' }).map(item => item.id)).toEqual(['acme/analytics-grid', 'acme/crm-app'])
    expect(catalog.search({ kind: 'app' }).map(item => item.id)).toEqual(['acme/crm-app'])
    expect(catalog.search({ kind: ['component', 'function'], verifiedOnly: true }).length).toBe(registry.length + 2)
    expect(catalog.search({ text: 'financial' }).map(item => item.id)).toEqual(['acme/analytics-grid'])
    expect(catalog.search({ pricing: 'paid', maxPriceCents: 2000 }).map(item => item.id)).toEqual(['acme/crm-app'])
    expect(catalog.search({ pricing: 'paid', sort: 'price-desc' }).map(item => item.id)).toEqual(['acme/analytics-grid', 'acme/crm-app'])
    expect(catalog.search({ pricing: 'paid', sort: 'newest' }).map(item => item.id)).toEqual(['acme/crm-app', 'acme/analytics-grid'])
  })

  test('validates listing invariants and rejects invalid pricing, SemVer, or sources', () => {
    const catalog = createMarketplaceCatalog()
    expect(() => catalog.publish({ ...paidComponent, version: 'not-semver' })).toThrow('invalid SemVer')
    expect(() => catalog.publish({ ...paidComponent, pricing: { model: 'one-time', amountCents: 0, currency: 'USD' } })).toThrow('positive integer amountCents')
    expect(() => catalog.publish({ ...paidComponent, pricing: { model: 'one-time', amountCents: 100, currency: 'usd' } })).toThrow('3-letter uppercase ISO currency')
    expect(() => catalog.publish({ ...paidComponent, source: {} })).toThrow('at least one distribution source')
  })

  test('issues and verifies Ed25519 license tokens and enforces paid install authorization', () => {
    const keys = generateMarketplaceSigningKeypair()
    const otherKeys = generateMarketplaceSigningKeypair()
    const catalog = createMarketplaceCatalog([paidComponent, paidApp, freeFunction])

    // Free listings authorize without a license.
    const freeAuth = catalog.authorizeInstall('stacksjs/date-utils')
    expect(freeAuth.authorized).toBe(true)
    if (freeAuth.authorized)
      expect(freeAuth.installSpec).toBe('@stacksjs/date-utils@1.0.0')

    // Paid listings fail closed without a license.
    const missingAuth = catalog.authorizeInstall('acme/analytics-grid', { marketplacePublicKey: keys.publicKey })
    expect(missingAuth.authorized).toBe(false)
    if (!missingAuth.authorized)
      expect(missingAuth.reason).toBe('license-required')

    const token = issueMarketplaceLicense({
      licenseId: 'lic_001',
      listingId: 'acme/analytics-grid',
      licensee: 'team@example.com',
      plan: 'one-time',
      seats: 5,
      expiresAt: '2027-01-01T00:00:00.000Z',
    }, keys.privateKey)

    // Valid token authorizes install.
    const okAuth = catalog.authorizeInstall('acme/analytics-grid', {
      licenseToken: token,
      marketplacePublicKey: keys.publicKey,
      now: '2026-08-01T00:00:00.000Z',
    })
    expect(okAuth.authorized).toBe(true)

    if (okAuth.authorized) {
      expect(okAuth.installSpec).toBe('@acme/analytics-grid@2.1.0')
      expect(okAuth.checksumSha256).toBe('a'.repeat(64))
      expect(okAuth.license?.licensee).toBe('team@example.com')
    }

    // Wrong listing, wrong public key, expiry, revocation, and tampered token all fail closed.
    const wrongListing = authorizeMarketplaceInstall(paidApp, {
      licenseToken: token,
      marketplacePublicKey: keys.publicKey,
      now: '2026-08-01T00:00:00.000Z',
    })
    expect(wrongListing.authorized).toBe(false)
    if (!wrongListing.authorized)
      expect(wrongListing.reason).toBe('listing-mismatch')

    expect(verifyMarketplaceLicense(token, otherKeys.publicKey).valid).toBe(false)

    const expired = verifyMarketplaceLicense(token, keys.publicKey, { now: '2027-02-01T00:00:00.000Z' })
    expect(expired.valid).toBe(false)
    if (!expired.valid)
      expect(expired.reason).toBe('expired-license')

    const revoked = verifyMarketplaceLicense(token, keys.publicKey, {
      now: '2026-08-01T00:00:00.000Z',
      revokedLicenseIds: ['lic_001'],
    })
    expect(revoked.valid).toBe(false)
    if (!revoked.valid)
      expect(revoked.reason).toBe('revoked-license')

    const tampered = `${token.slice(0, -4)}AAAA`
    expect(verifyMarketplaceLicense(tampered, keys.publicKey).valid).toBe(false)
  })

  test('exports and restores verifiable SHA-256 catalog snapshots', () => {
    const catalog = createMarketplaceCatalog([paidComponent, freeFunction])
    const snapshot = catalog.exportSnapshot('2026-08-01T00:00:00.000Z')
    expect(snapshot.count).toBe(2)
    expect(snapshot.digestSha256).toMatch(/^[a-f0-9]{64}$/)

    const restored = MarketplaceCatalog.fromSnapshot(snapshot)
    expect(restored.list()).toEqual(catalog.list())

    expect(() => MarketplaceCatalog.fromSnapshot({
      ...snapshot,
      listings: [freeFunction],
    })).toThrow('SHA-256 digest mismatch')
  })
})
