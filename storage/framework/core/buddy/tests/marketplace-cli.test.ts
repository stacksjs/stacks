import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createMarketplaceCatalog,
  generateMarketplaceSigningKeypair,
  issueMarketplaceLicense,
} from '@stacksjs/registry'
import {
  formatListingPrice,
  runMarketplaceInstall,
  runMarketplaceSearch,
  runMarketplaceVerifyLicense,
} from '../src/commands/marketplace'

describe('Buddy marketplace CLI commands (#3773, #963)', () => {
  test('searches built-in marketplace listings with kind and pricing filters', () => {
    const all = runMarketplaceSearch(undefined)
    expect(all.total).toBeGreaterThan(0)

    const freeComponents = runMarketplaceSearch(undefined, { kind: 'component', pricing: 'free' })
    expect(freeComponents.listings.length).toBeGreaterThan(0)
    expect(freeComponents.listings.every(item => item.kind === 'component' && item.pricing.model === 'free')).toBe(true)

    expect(() => runMarketplaceSearch(undefined, { kind: 'invalid-kind' })).toThrow('Unsupported marketplace kind')
  })

  test('authorizes free installs and fails closed for paid installs without a valid Ed25519 license', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-marketplace-cli-'))

    try {
      const catalog = createMarketplaceCatalog()
      catalog.publish({
        id: 'acme/free-ui',
        name: 'Acme Free UI',
        description: 'Open-source component kit',
        version: '1.0.0',
        kind: 'component',
        pricing: { model: 'free' },
        author: { name: 'Acme', handle: 'acme' },
        source: { package: '@acme/free-ui' },
        publishedAt: '2026-12-28T00:00:00.000Z',
        verified: true,
      })
      catalog.publish({
        id: 'acme/pro-billing',
        name: 'Acme Pro Billing',
        description: 'Commercial billing stack',
        version: '2.0.0',
        kind: 'stack',
        pricing: { model: 'one-time', amountCents: 9900, currency: 'USD' },
        author: { name: 'Acme', handle: 'acme' },
        source: { package: '@acme/pro-billing' },
        publishedAt: '2026-12-28T00:00:00.000Z',
        verified: true,
      })

      const catalogFile = join(dir, 'catalog.json')
      writeFileSync(catalogFile, JSON.stringify(catalog.exportSnapshot(), null, 2))

      // Free listing succeeds without license
      const freeInstall = runMarketplaceInstall('acme/free-ui', { catalog: catalogFile })
      expect(freeInstall.authorized).toBe(true)

      // Paid listing without license fails closed
      const unpaid = runMarketplaceInstall('acme/pro-billing', { catalog: catalogFile })
      expect(unpaid.authorized).toBe(false)
      if (!unpaid.authorized)
        expect(unpaid.reason).toBe('license-required')

      // Paid listing with valid signed Ed25519 license succeeds
      const keys = generateMarketplaceSigningKeypair()
      const token = issueMarketplaceLicense({
        licenseId: 'lic_cli_001',
        listingId: 'acme/pro-billing',
        licensee: 'chris@stacksjs.com',
        plan: 'one-time',
      }, keys.privateKey)

      const licensed = runMarketplaceInstall('acme/pro-billing', {
        catalog: catalogFile,
        license: token,
        publicKey: keys.publicKey,
      })
      expect(licensed.authorized).toBe(true)

      // Verify license command accepts matching listing and rejects wrong listing
      const verified = runMarketplaceVerifyLicense(token, { listing: 'acme/pro-billing', publicKey: keys.publicKey })
      expect(verified.valid).toBe(true)

      const wrongListing = runMarketplaceVerifyLicense(token, { listing: 'acme/free-ui', publicKey: keys.publicKey })
      expect(wrongListing.valid).toBe(false)
      if (!wrongListing.valid)
        expect(wrongListing.reason).toBe('listing-mismatch')

      const listing = catalog.get('acme/pro-billing')!
      expect(formatListingPrice(listing)).toBe('USD 99.00 one-time')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
