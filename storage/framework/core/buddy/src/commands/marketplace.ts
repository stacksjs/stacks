import type {
  InstallAuthorizationResult,
  LicenseVerificationResult,
  MarketplaceCatalogSnapshot,
  MarketplaceItemKind,
  MarketplaceListing,
  MarketplaceSearchQuery,
} from '@stacksjs/registry'
import type { CLI } from '@stacksjs/types'
import { existsSync, readFileSync } from 'node:fs'
import process from 'node:process'
import { log, onUnknownSubcommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import {
  authorizeMarketplaceInstall,
  createMarketplaceCatalog,
  MarketplaceCatalog,
  registry,
  seedBuiltInListings,
  verifyMarketplaceLicense,
} from '@stacksjs/registry'
import { ExitCode } from '@stacksjs/types'

const VALID_KINDS = new Set<MarketplaceItemKind>(['library', 'component', 'function', 'plugin', 'app', 'stack'])
const VALID_PRICING = new Set(['free', 'paid', 'one-time', 'subscription'] as const)
const VALID_SORTS = new Set(['name', 'newest', 'price-asc', 'price-desc'] as const)

export interface MarketplaceSearchCliOptions {
  kind?: string
  pricing?: string
  tag?: string
  author?: string
  verified?: boolean
  sort?: string
  catalog?: string
  json?: boolean
}

export interface MarketplaceInstallCliOptions {
  license?: string
  publicKey?: string
  catalog?: string
  dryRun?: boolean
  json?: boolean
}

export interface MarketplaceVerifyLicenseCliOptions {
  listing?: string
  publicKey?: string
  json?: boolean
}

export function loadMarketplaceCatalog(catalogPath?: string): MarketplaceCatalog {
  if (catalogPath) {
    if (!existsSync(catalogPath))
      throw new Error(`Marketplace catalog file not found: ${catalogPath}`)

    const raw = JSON.parse(readFileSync(catalogPath, 'utf8')) as MarketplaceCatalogSnapshot
    return MarketplaceCatalog.fromSnapshot(raw)
  }

  return createMarketplaceCatalog(seedBuiltInListings(registry))
}

export function formatListingPrice(listing: MarketplaceListing): string {
  if (listing.pricing.model === 'free')
    return 'Free'

  const major = (listing.pricing.amountCents / 100).toFixed(2)
  const currency = listing.pricing.currency.toUpperCase()
  return listing.pricing.model === 'subscription'
    ? `${currency} ${major}/${listing.pricing.interval}`
    : `${currency} ${major} one-time`
}

export function runMarketplaceSearch(
  queryText: string | undefined,
  options: MarketplaceSearchCliOptions = {},
): { total: number, listings: MarketplaceListing[] } {
  const catalog = loadMarketplaceCatalog(options.catalog)
  const query: MarketplaceSearchQuery = {
    ...(queryText?.trim() ? { text: queryText.trim() } : {}),
    ...(options.kind && VALID_KINDS.has(options.kind as MarketplaceItemKind) ? { kind: options.kind as MarketplaceItemKind } : {}),
    ...(options.pricing && VALID_PRICING.has(options.pricing as 'free' | 'paid' | 'one-time' | 'subscription')
      ? { pricing: options.pricing as 'free' | 'paid' | 'one-time' | 'subscription' }
      : {}),
    ...(options.tag?.trim() ? { tag: options.tag.trim() } : {}),
    ...(options.author?.trim() ? { author: options.author.trim() } : {}),
    ...(options.verified ? { verifiedOnly: true } : {}),
    ...(options.sort && VALID_SORTS.has(options.sort as 'name' | 'newest' | 'price-asc' | 'price-desc')
      ? { sort: options.sort as 'name' | 'newest' | 'price-asc' | 'price-desc' }
      : {}),
  }

  if (options.kind && !VALID_KINDS.has(options.kind as MarketplaceItemKind))
    throw new Error(`Unsupported marketplace kind "${options.kind}". Expected one of: ${[...VALID_KINDS].join(', ')}.`)
  if (options.pricing && !VALID_PRICING.has(options.pricing as 'free' | 'paid' | 'one-time' | 'subscription'))
    throw new Error(`Unsupported pricing filter "${options.pricing}". Expected one of: free, paid, one-time, subscription.`)

  const listings = catalog.search(query)
  return { total: listings.length, listings }
}

export type MarketplaceInstallCliResult =
  | InstallAuthorizationResult
  | { readonly authorized: false, readonly reason: 'listing-not-found', readonly message: string }

export function runMarketplaceInstall(
  listingId: string,
  options: MarketplaceInstallCliOptions = {},
): MarketplaceInstallCliResult {
  const catalog = loadMarketplaceCatalog(options.catalog)
  const listing = catalog.get(listingId)
  if (!listing) {
    return {
      authorized: false,
      reason: 'listing-not-found',
      message: `Marketplace listing "${listingId}" was not found.`,
    }
  }

  const publicKey = options.publicKey ?? process.env.STACKS_MARKETPLACE_PUBLIC_KEY
  const licenseToken = options.license ?? process.env.STACKS_MARKETPLACE_LICENSE
  return authorizeMarketplaceInstall(listing, {
    ...(licenseToken ? { licenseToken } : {}),
    ...(publicKey ? { marketplacePublicKey: publicKey } : {}),
  })
}

export function runMarketplaceVerifyLicense(
  token: string,
  options: MarketplaceVerifyLicenseCliOptions = {},
): LicenseVerificationResult {
  const publicKey = options.publicKey ?? process.env.STACKS_MARKETPLACE_PUBLIC_KEY ?? ''
  if (!publicKey.trim())
    throw new Error('A marketplace public key is required (--public-key or STACKS_MARKETPLACE_PUBLIC_KEY).')

  return verifyMarketplaceLicense(token, publicKey, {
    ...(options.listing?.trim() ? { expectedListingId: options.listing.trim() } : {}),
  })
}

export function marketplace(buddy: CLI): void {
  buddy
    .command('marketplace:search [query]', 'Search free and paid Stacks Marketplace libraries, plugins, apps, and stacks')
    .option('--kind <kind>', 'Filter by kind: library, component, function, plugin, app, stack')
    .option('--pricing <model>', 'Filter by pricing: free, paid, one-time, subscription')
    .option('--tag <tag>', 'Filter by tag')
    .option('--author <handle>', 'Filter by author handle')
    .option('--verified', 'Show verified listings only', { default: false })
    .option('--sort <order>', 'Sort order: name, newest, price-asc, price-desc', { default: 'name' })
    .option('--catalog <path>', 'Path to a verified MarketplaceCatalogSnapshot JSON file')
    .option('--json', 'Output search results as JSON', { default: false })
    .action(async (query: string | undefined, options: MarketplaceSearchCliOptions) => {
      try {
        const result = runMarketplaceSearch(query, options)

        if (options.json) {
          await printAsync(JSON.stringify(result, null, 2))
          return
        }

        if (result.listings.length === 0) {
          await printAsync('No marketplace listings matched your query.')
          return
        }

        for (const item of result.listings) {
          const badge = item.verified ? '[verified]' : '[community]'
          await printAsync(`${item.id} (${item.kind}, ${formatListingPrice(item)}) ${badge} - ${item.description}`)
        }
      }
      catch (error) {
        await log.error('Marketplace search failed', error)
        process.exitCode = ExitCode.FatalError
      }
    })

  buddy
    .command('marketplace:install <id>', 'Authorize and resolve a Stacks Marketplace item (free or licensed paid)')
    .option('--license <token>', 'Signed Ed25519 marketplace license token (or STACKS_MARKETPLACE_LICENSE)')
    .option('--public-key <key>', 'Marketplace Ed25519 public key PEM/base64 (or STACKS_MARKETPLACE_PUBLIC_KEY)')
    .option('--catalog <path>', 'Path to a verified MarketplaceCatalogSnapshot JSON file')
    .option('--dry-run', 'Verify install authorization without modifying the project', { default: false })
    .option('--json', 'Output authorization result as JSON', { default: false })
    .action(async (id: string, options: MarketplaceInstallCliOptions) => {
      try {
        const result = runMarketplaceInstall(id, options)

        if (options.json) {
          await printAsync(JSON.stringify(result, null, 2))
        }
        else if (result.authorized) {
          const target = result.listing.source.package || result.listing.source.github || result.listing.source.tarballUrl || result.listing.id
          const mode = options.dryRun ? 'Dry-run authorized' : 'Authorized'
          await printAsync(`${mode} install of ${result.listing.id} (${formatListingPrice(result.listing)}) from ${target}`)
        }
        else {
          await printAsync(`Marketplace install refused (${result.reason}): ${result.message}`)
        }

        if (!result.authorized)
          process.exitCode = ExitCode.FatalError
      }
      catch (error) {
        await log.error('Marketplace install failed', error)
        process.exitCode = ExitCode.FatalError
      }
    })

  buddy
    .command('marketplace:verify-license <token>', 'Verify a signed Stacks Marketplace Ed25519 license token')
    .option('--listing <id>', 'Require the license to match a specific listing ID')
    .option('--public-key <key>', 'Marketplace Ed25519 public key PEM/base64 (or STACKS_MARKETPLACE_PUBLIC_KEY)')
    .option('--json', 'Output verification result as JSON', { default: false })
    .action(async (token: string, options: MarketplaceVerifyLicenseCliOptions) => {
      try {
        const result = runMarketplaceVerifyLicense(token, options)

        if (options.json) {
          await printAsync(JSON.stringify(result, null, 2))
        }
        else if (result.valid) {
          await printAsync(`Valid license ${result.claims.licenseId} for ${result.claims.listingId} (${result.claims.licensee}, plan: ${result.claims.plan})`)
        }
        else {
          await printAsync(`Invalid license (${result.reason}): ${result.message}`)
        }

        if (!result.valid)
          process.exitCode = ExitCode.FatalError
      }
      catch (error) {
        await log.error('Marketplace license verification failed', error)
        process.exitCode = ExitCode.FatalError
      }
    })

  onUnknownSubcommand(buddy, 'marketplace')
}
