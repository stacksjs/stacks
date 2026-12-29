import type {
  InstallAuthorizationResult,
  LicenseVerificationResult,
  MarketplaceCatalogSnapshot,
  MarketplaceItemKind,
  MarketplaceListing,
  MarketplaceSearchQuery,
} from '@stacksjs/registry'
import { existsSync, readFileSync } from 'node:fs'
import process from 'node:process'
import { config } from '@stacksjs/config'
import { projectPath } from '@stacksjs/path'
import {
  authorizeMarketplaceInstall,
  createMarketplaceCatalog,
  MarketplaceCatalog,
  registry,
  seedBuiltInListings,
  verifyMarketplaceLicense,
} from '@stacksjs/registry'

export interface MarketplaceCheckoutIntent {
  readonly listingId: string
  readonly name: string
  readonly kind: MarketplaceItemKind
  readonly pricingModel: 'one-time' | 'subscription'
  readonly amountCents: number
  readonly currency: string
  readonly interval?: 'month' | 'year'
  readonly paymentDriver: string
  readonly paymentConfigured: boolean
  readonly buyerEmail: string
  readonly status: 'ready' | 'requires-payment-configuration'
  readonly message: string
}

export function loadDashboardMarketplaceCatalog(customCatalogPath?: string): MarketplaceCatalog {
  const snapshotPath = customCatalogPath ?? projectPath('storage/framework/marketplace/catalog.json')

  if (existsSync(snapshotPath)) {
    const raw = JSON.parse(readFileSync(snapshotPath, 'utf8')) as MarketplaceCatalogSnapshot
    return MarketplaceCatalog.fromSnapshot(raw)
  }

  return createMarketplaceCatalog(seedBuiltInListings(registry))
}

export function searchDashboardMarketplace(
  query: MarketplaceSearchQuery = {},
  customCatalogPath?: string,
): {
  listings: MarketplaceListing[]
  counts: { total: number, free: number, paid: number }
} {
  const catalog = loadDashboardMarketplaceCatalog(customCatalogPath)
  const all = catalog.list()
  const listings = catalog.search(query)
  const free = all.filter(item => item.pricing.model === 'free').length
  return {
    listings,
    counts: {
      total: all.length,
      free,
      paid: all.length - free,
    },
  }
}

export function buildMarketplaceCheckoutIntent(
  listingId: string,
  buyerEmail: string,
  customCatalogPath?: string,
): { ok: true, checkout: MarketplaceCheckoutIntent } | { ok: false, status: 400 | 404 | 422, error: string } {
  const catalog = loadDashboardMarketplaceCatalog(customCatalogPath)
  const listing = catalog.get(listingId)
  if (!listing)
    return { ok: false, status: 404, error: `Marketplace listing "${listingId}" was not found.` }

  if (listing.pricing.model === 'free')
    return { ok: false, status: 400, error: `Listing "${listingId}" is free and does not require checkout.` }

  const email = buyerEmail.trim()
  if (!email || !email.includes('@'))
    return { ok: false, status: 422, error: 'A valid buyer email address is required to start checkout.' }

  const paymentDriver = String((config.payment as { driver?: string } | undefined)?.driver ?? 'stripe')
  const stripeKey = (process.env.STRIPE_SECRET_KEY ?? '').trim()
  const paymentConfigured = paymentDriver === 'stripe' ? stripeKey.length > 0 : Boolean(paymentDriver)

  return {
    ok: true,
    checkout: {
      listingId: listing.id,
      name: listing.name,
      kind: listing.kind,
      pricingModel: listing.pricing.model,
      amountCents: listing.pricing.amountCents,
      currency: listing.pricing.currency,
      ...(listing.pricing.model === 'subscription' ? { interval: listing.pricing.interval } : {}),
      paymentDriver,
      paymentConfigured,
      buyerEmail: email,
      status: paymentConfigured ? 'ready' : 'requires-payment-configuration',
      message: paymentConfigured
        ? `Checkout prepared for ${listing.name} via ${paymentDriver}. Complete payment to issue a signed Ed25519 license token.`
        : `Configure ${paymentDriver} credentials (such as STRIPE_SECRET_KEY) in @stacksjs/payments to process paid marketplace checkouts.`,
    },
  }
}

export type DashboardMarketplaceInstallResult =
  | InstallAuthorizationResult
  | { readonly authorized: false, readonly reason: 'listing-not-found', readonly message: string }

export function authorizeDashboardMarketplaceInstall(
  listingId: string,
  options: { licenseToken?: string, publicKey?: string, catalogPath?: string } = {},
): DashboardMarketplaceInstallResult {
  const catalog = loadDashboardMarketplaceCatalog(options.catalogPath)
  const listing = catalog.get(listingId)
  if (!listing) {
    return {
      authorized: false,
      reason: 'listing-not-found',
      message: `Marketplace listing "${listingId}" was not found.`,
    }
  }

  const marketplacePublicKey = options.publicKey ?? process.env.STACKS_MARKETPLACE_PUBLIC_KEY
  return authorizeMarketplaceInstall(listing, {
    ...(options.licenseToken ? { licenseToken: options.licenseToken } : {}),
    ...(marketplacePublicKey ? { marketplacePublicKey } : {}),
  })
}

export function verifyDashboardMarketplaceLicense(
  token: string,
  options: { listingId?: string, publicKey?: string } = {},
): LicenseVerificationResult {
  const publicKey = (options.publicKey ?? process.env.STACKS_MARKETPLACE_PUBLIC_KEY ?? '').trim()
  if (!publicKey) {
    return {
      valid: false,
      reason: 'invalid-signature',
      message: 'Marketplace public key is not configured (set STACKS_MARKETPLACE_PUBLIC_KEY or supply publicKey).',
    }
  }

  return verifyMarketplaceLicense(token, publicKey, {
    ...(options.listingId ? { expectedListingId: options.listingId } : {}),
  })
}
