import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createMarketplaceCatalog,
  generateMarketplaceSigningKeypair,
  issueMarketplaceLicense,
} from '@stacksjs/registry'
import {
  authorizeDashboardMarketplaceInstall,
  buildMarketplaceCheckoutIntent,
  searchDashboardMarketplace,
  verifyDashboardMarketplaceLicense,
} from '../../storage/framework/defaults/app/Actions/Dashboard/Marketplace/marketplace-service'

const root = join(import.meta.dir, '../..')

describe('Dashboard Marketplace API & storefront contract (#3773, #963)', () => {
  test('registers guarded dashboard marketplace endpoints and ships an STX-compliant storefront view', () => {
    const routes = readFileSync(join(root, 'storage/framework/defaults/routes/dashboard-api.ts'), 'utf8')
    expect(routes).toContain("guard(route.get('/marketplace', 'Actions/Dashboard/Marketplace/MarketplaceIndexAction')")
    expect(routes).toContain("guard(route.post('/marketplace/checkout', 'Actions/Dashboard/Marketplace/MarketplaceCheckoutAction')")
    expect(routes).toContain("guard(route.post('/marketplace/install', 'Actions/Dashboard/Marketplace/MarketplaceInstallAction')")
    expect(routes).toContain("guard(route.post('/marketplace/verify-license', 'Actions/Dashboard/Marketplace/MarketplaceVerifyLicenseAction')")

    const view = readFileSync(join(root, 'storage/framework/defaults/views/dashboard/marketplace/index.stx'), 'utf8')
    expect(view).toContain('<MarketplaceDashboard />')
    expect(view).not.toContain('\u2014')
    expect(view).not.toContain('\u2013')

    const component = readFileSync(join(root, 'storage/framework/defaults/resources/components/Dashboard/Marketplace/MarketplaceDashboard.stx'), 'utf8')
    expect(component).not.toContain('\u2014')
    expect(component).not.toContain('\u2013')
    expect(component).not.toMatch(/\b(?:document|window)\./)
    expect(component).not.toMatch(/\bvar\s+/)
    expect(component).not.toMatch(/(?<![.\w])fetch\s*\(/)
    expect(component).toContain('dashboardApi')
    expect(component).toContain('/api/dashboard/marketplace')
  })

  test('supports search, paid checkout intent, fail-closed install, and signed Ed25519 license verification', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-dashboard-marketplace-'))

    try {
      const catalog = createMarketplaceCatalog()
      catalog.publish({
        id: 'stacks/free-calendar',
        name: 'Free Calendar',
        description: 'Open calendar module',
        version: '1.0.0',
        kind: 'stack',
        pricing: { model: 'free' },
        author: { name: 'Stacks', handle: 'stacksjs' },
        source: { package: '@stacksjs/calendar-api' },
        publishedAt: '2026-12-28T00:00:00.000Z',
        verified: true,
      })
      catalog.publish({
        id: 'stacks/pro-analytics',
        name: 'Pro Analytics',
        description: 'Paid analytics suite',
        version: '1.2.0',
        kind: 'plugin',
        pricing: { model: 'subscription', amountCents: 4900, currency: 'USD', interval: 'month' },
        author: { name: 'Stacks', handle: 'stacksjs' },
        source: { package: '@stacksjs/pro-analytics' },
        publishedAt: '2026-12-28T00:00:00.000Z',
        verified: true,
      })

      const snapshotPath = join(dir, 'catalog.json')
      writeFileSync(snapshotPath, JSON.stringify(catalog.exportSnapshot(), null, 2))

      const searched = searchDashboardMarketplace({ pricing: 'paid' }, snapshotPath)
      expect(searched.counts).toEqual({ total: 2, free: 1, paid: 1 })
      expect(searched.listings.map(l => l.id)).toEqual(['stacks/pro-analytics'])

      // Checkout rejects free listings and prepares paid checkout intent
      const freeCheckout = buildMarketplaceCheckoutIntent('stacks/free-calendar', 'chris@stacksjs.com', snapshotPath)
      expect(freeCheckout.ok).toBe(false)

      const paidCheckout = buildMarketplaceCheckoutIntent('stacks/pro-analytics', 'chris@stacksjs.com', snapshotPath)
      expect(paidCheckout.ok).toBe(true)

      if (paidCheckout.ok) {
        expect(paidCheckout.checkout.amountCents).toBe(4900)
        expect(paidCheckout.checkout.interval).toBe('month')
      }

      // Paid install fails closed without license, succeeds with valid signed token
      const denied = authorizeDashboardMarketplaceInstall('stacks/pro-analytics', { catalogPath: snapshotPath })
      expect(denied.authorized).toBe(false)

      const keys = generateMarketplaceSigningKeypair()
      const token = issueMarketplaceLicense({
        licenseId: 'lic_dash_001',
        listingId: 'stacks/pro-analytics',
        licensee: 'chris@stacksjs.com',
        plan: 'subscription',
      }, keys.privateKey)

      const allowed = authorizeDashboardMarketplaceInstall('stacks/pro-analytics', {
        catalogPath: snapshotPath,
        licenseToken: token,
        publicKey: keys.publicKey,
      })
      expect(allowed.authorized).toBe(true)

      const verified = verifyDashboardMarketplaceLicense(token, {
        listingId: 'stacks/pro-analytics',
        publicKey: keys.publicKey,
      })
      expect(verified.valid).toBe(true)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
