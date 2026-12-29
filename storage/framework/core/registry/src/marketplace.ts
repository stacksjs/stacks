/**
 * Stacks Marketplace Core (stacksjs/stacks#963)
 *
 * Zero-config catalog, distribution, and signed license entitlement engine for
 * free and paid Stacks libraries (functions, components), plugins, apps, and
 * full stacks.
 */

import type { StackExtensionEntry, StackExtensionRegistry } from '@stacksjs/types'
import { stackExtensionRegistry } from '@stacksjs/types'
import { Buffer } from 'node:buffer'
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as ed25519Sign,
  verify as ed25519Verify,
} from 'node:crypto'

// ============================================================================
// Types
// ============================================================================

export type MarketplaceItemKind =
  | 'library'
  | 'component'
  | 'function'
  | 'plugin'
  | 'app'
  | 'stack'

export type MarketplacePricing =
  | { readonly model: 'free' }
  | { readonly model: 'one-time', readonly amountCents: number, readonly currency: string }
  | { readonly model: 'subscription', readonly amountCents: number, readonly currency: string, readonly interval: 'month' | 'year' }

export interface MarketplaceAuthor {
  readonly name: string
  readonly handle: string
  readonly website?: string
}

export interface MarketplaceSource {
  readonly package?: string
  readonly github?: string
  readonly tarballUrl?: string
  readonly sha256?: string
}

export interface MarketplaceListing {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly version: string
  readonly kind: MarketplaceItemKind
  readonly pricing: MarketplacePricing
  readonly author: MarketplaceAuthor
  readonly source: MarketplaceSource
  readonly tags?: readonly string[]
  readonly license?: string
  readonly homepage?: string
  readonly publishedAt: string
  readonly verified?: boolean
}

export interface MarketplaceSearchQuery {
  readonly text?: string
  readonly kind?: MarketplaceItemKind | readonly MarketplaceItemKind[]
  readonly pricing?: 'free' | 'paid' | 'one-time' | 'subscription'
  readonly tag?: string
  readonly author?: string
  readonly maxPriceCents?: number
  readonly verifiedOnly?: boolean
  readonly sort?: 'name' | 'newest' | 'price-asc' | 'price-desc'
}

export interface MarketplaceSigningKeypair {
  readonly algorithm: 'ed25519'
  readonly publicKey: string
  readonly privateKey: string
  readonly keyId: string
}

export interface MarketplaceLicenseGrant {
  readonly licenseId: string
  readonly listingId: string
  readonly licensee: string
  readonly plan: 'one-time' | 'subscription'
  readonly seats?: number
  readonly versionRange?: string
  readonly issuedAt?: string
  readonly expiresAt?: string
}

export interface MarketplaceLicenseClaims extends MarketplaceLicenseGrant {
  readonly version: 1
  readonly issuedAt: string
}

export interface LicenseVerificationOptions {
  readonly expectedListingId?: string
  readonly now?: Date | string
  readonly revokedLicenseIds?: ReadonlySet<string> | readonly string[]
}

export type LicenseVerificationResult =
  | { readonly valid: true, readonly claims: MarketplaceLicenseClaims }
  | { readonly valid: false, readonly reason: 'malformed-token' | 'invalid-signature' | 'expired-license' | 'revoked-license' | 'listing-mismatch', readonly message: string }

export interface InstallAuthorizationOptions {
  readonly licenseToken?: string
  readonly marketplacePublicKey?: string
  readonly now?: Date | string
  readonly revokedLicenseIds?: ReadonlySet<string> | readonly string[]
}

export type InstallAuthorizationResult =
  | {
    readonly authorized: true
    readonly listing: MarketplaceListing
    readonly installSpec: string
    readonly checksumSha256?: string
    readonly license?: MarketplaceLicenseClaims
  }
  | {
    readonly authorized: false
    readonly listing: MarketplaceListing
    readonly reason: 'license-required' | 'missing-verifier-key' | 'malformed-token' | 'invalid-signature' | 'expired-license' | 'revoked-license' | 'listing-mismatch'
    readonly message: string
  }

export interface MarketplaceCatalogSnapshot {
  readonly schemaVersion: 1
  readonly generatedAt: string
  readonly count: number
  readonly listings: readonly MarketplaceListing[]
  readonly digestSha256: string
}

// ============================================================================
// Validation Helpers
// ============================================================================

const LISTING_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}(?:\/[a-z0-9][a-z0-9._-]{0,63})?$/
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const CURRENCY_RE = /^[A-Z]{3}$/
const SHA256_RE = /^[a-f0-9]{64}$/
const ALLOWED_KINDS = new Set<MarketplaceItemKind>(['library', 'component', 'function', 'plugin', 'app', 'stack'])
const SIGN_PUB_PREFIX = 'stacks-mkt-pub:v1:'
const SIGN_PRIV_PREFIX = 'stacks-mkt-priv:v1:'
const LICENSE_TOKEN_PREFIX = 'stacks_lic_v1'

export function validateMarketplaceListing(listing: MarketplaceListing): void {
  if (!listing || typeof listing !== 'object')
    throw new Error('Marketplace listing must be an object')
  if (!LISTING_ID_RE.test(listing.id))
    throw new Error(`Invalid marketplace listing id "${listing.id}"`)
  if (!listing.name?.trim())
    throw new Error(`Listing "${listing.id}" requires a non-empty name`)
  if (!listing.description?.trim())
    throw new Error(`Listing "${listing.id}" requires a non-empty description`)
  if (!SEMVER_RE.test(listing.version))
    throw new Error(`Listing "${listing.id}" has invalid SemVer version "${listing.version}"`)
  if (!ALLOWED_KINDS.has(listing.kind))
    throw new Error(`Listing "${listing.id}" has unsupported kind "${String(listing.kind)}"`)
  if (!listing.author?.name?.trim() || !listing.author?.handle?.trim())
    throw new Error(`Listing "${listing.id}" requires author name and handle`)
  if (!listing.source || (!listing.source.package && !listing.source.github && !listing.source.tarballUrl))
    throw new Error(`Listing "${listing.id}" requires at least one distribution source (package, github, or tarballUrl)`)
  if (listing.source.sha256 && !SHA256_RE.test(listing.source.sha256))
    throw new Error(`Listing "${listing.id}" has invalid source.sha256`)

  const pricing = listing.pricing
  if (!pricing || (pricing.model !== 'free' && pricing.model !== 'one-time' && pricing.model !== 'subscription'))
    throw new Error(`Listing "${listing.id}" has invalid pricing model`)

  if (pricing.model !== 'free') {
    if (!Number.isSafeInteger(pricing.amountCents) || pricing.amountCents <= 0)
      throw new Error(`Paid listing "${listing.id}" requires positive integer amountCents`)
    if (!CURRENCY_RE.test(pricing.currency))
      throw new Error(`Paid listing "${listing.id}" requires a 3-letter uppercase ISO currency code`)
    if (pricing.model === 'subscription' && pricing.interval !== 'month' && pricing.interval !== 'year')
      throw new Error(`Subscription listing "${listing.id}" requires interval "month" or "year"`)
  }
}

export function isPaidListing(listing: MarketplaceListing): boolean {
  return listing.pricing.model !== 'free'
}

export function listingPriceCents(listing: MarketplaceListing): number {
  return listing.pricing.model === 'free' ? 0 : listing.pricing.amountCents
}

// ============================================================================
// Signed Ed25519 License Entitlements
// ============================================================================

function decodeKeyDer(encoded: string, prefix: string, label: string): Buffer {
  if (typeof encoded !== 'string' || !encoded.startsWith(prefix))
    throw new Error(`Invalid ${label} format`)

  const b64 = encoded.slice(prefix.length)
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64))
    throw new Error(`Invalid ${label} encoding`)

  return Buffer.from(b64, 'base64')
}

export function generateMarketplaceSigningKeypair(): MarketplaceSigningKeypair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubDer = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }))
  const privDer = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }))
  return {
    algorithm: 'ed25519',
    publicKey: `${SIGN_PUB_PREFIX}${pubDer.toString('base64')}`,
    privateKey: `${SIGN_PRIV_PREFIX}${privDer.toString('base64')}`,
    keyId: createHash('sha256').update(pubDer).digest('hex').slice(0, 16),
  }
}

export function issueMarketplaceLicense(
  grant: MarketplaceLicenseGrant,
  signingPrivateKey: string,
): string {
  if (!grant.licenseId?.trim() || !LISTING_ID_RE.test(grant.listingId) || !grant.licensee?.trim())
    throw new Error('Marketplace license grant requires licenseId, valid listingId, and licensee')
  if (grant.seats !== undefined && (!Number.isSafeInteger(grant.seats) || grant.seats <= 0))
    throw new Error('Marketplace license seats must be a positive integer')

  const claims: MarketplaceLicenseClaims = {
    version: 1,
    licenseId: grant.licenseId.trim(),
    listingId: grant.listingId,
    licensee: grant.licensee.trim(),
    plan: grant.plan,
    ...(grant.seats !== undefined ? { seats: grant.seats } : {}),
    ...(grant.versionRange ? { versionRange: grant.versionRange } : {}),
    issuedAt: grant.issuedAt ?? new Date().toISOString(),
    ...(grant.expiresAt ? { expiresAt: grant.expiresAt } : {}),
  }

  const privDer = decodeKeyDer(signingPrivateKey, SIGN_PRIV_PREFIX, 'marketplace signing private key')
  const privObj = createPrivateKey({ key: privDer, format: 'der', type: 'pkcs8' })
  if (privObj.asymmetricKeyType !== 'ed25519')
    throw new Error('Marketplace signing key must be Ed25519')

  const payloadB64Url = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
  const signingInput = Buffer.from(`${LICENSE_TOKEN_PREFIX}.${payloadB64Url}`, 'utf8')
  const sig = ed25519Sign(null, signingInput, privObj).toString('base64url')
  return `${LICENSE_TOKEN_PREFIX}.${payloadB64Url}.${sig}`
}

export function verifyMarketplaceLicense(
  token: string,
  signingPublicKey: string,
  options: LicenseVerificationOptions = {},
): LicenseVerificationResult {
  if (typeof token !== 'string')
    return { valid: false, reason: 'malformed-token', message: 'License token must be a string' }

  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== LICENSE_TOKEN_PREFIX || !parts[1] || !parts[2])
    return { valid: false, reason: 'malformed-token', message: 'Malformed Stacks Marketplace license token' }

  let pubObj: ReturnType<typeof createPublicKey>

  try {
    const pubDer = decodeKeyDer(signingPublicKey, SIGN_PUB_PREFIX, 'marketplace signing public key')
    pubObj = createPublicKey({ key: pubDer, format: 'der', type: 'spki' })
    if (pubObj.asymmetricKeyType !== 'ed25519')
      return { valid: false, reason: 'invalid-signature', message: 'Marketplace verification key must be Ed25519' }
  }
  catch {
    return { valid: false, reason: 'invalid-signature', message: 'Invalid marketplace verification key' }
  }

  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8')
  let signatureOk = false

  try {
    signatureOk = ed25519Verify(null, signingInput, pubObj, Buffer.from(parts[2], 'base64url'))
  }
  catch {
    signatureOk = false
  }

  if (!signatureOk)
    return { valid: false, reason: 'invalid-signature', message: 'License token signature verification failed' }

  let claims: MarketplaceLicenseClaims

  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as MarketplaceLicenseClaims
    if (parsed?.version !== 1 || !parsed.licenseId || !parsed.listingId || !parsed.licensee)
      return { valid: false, reason: 'malformed-token', message: 'License token claims are incomplete' }

    claims = parsed
  }
  catch {
    return { valid: false, reason: 'malformed-token', message: 'License token payload is not valid JSON' }
  }

  if (options.expectedListingId && claims.listingId !== options.expectedListingId) {
    return {
      valid: false,
      reason: 'listing-mismatch',
      message: `License is scoped to "${claims.listingId}", not "${options.expectedListingId}"`,
    }
  }

  const revoked = options.revokedLicenseIds
    ? (options.revokedLicenseIds instanceof Set ? options.revokedLicenseIds : new Set(options.revokedLicenseIds))
    : undefined

  if (revoked?.has(claims.licenseId)) {
    return {
      valid: false,
      reason: 'revoked-license',
      message: `License "${claims.licenseId}" has been revoked`,
    }
  }

  if (claims.expiresAt) {
    const nowMs = options.now instanceof Date
      ? options.now.getTime()
      : (typeof options.now === 'string' ? Date.parse(options.now) : Date.now())
    const expMs = Date.parse(claims.expiresAt)
    if (!Number.isFinite(expMs) || nowMs >= expMs) {
      return {
        valid: false,
        reason: 'expired-license',
        message: `License "${claims.licenseId}" expired at ${claims.expiresAt}`,
      }
    }
  }

  return { valid: true, claims }
}

// ============================================================================
// Marketplace Catalog & Distribution
// ============================================================================

export function resolveInstallSpecifier(listing: MarketplaceListing): string {
  if (listing.source.package)
    return `${listing.source.package}@${listing.version}`
  if (listing.source.tarballUrl)
    return listing.source.tarballUrl

  return `github:${listing.source.github}`
}

export function authorizeMarketplaceInstall(
  listing: MarketplaceListing,
  options: InstallAuthorizationOptions = {},
): InstallAuthorizationResult {
  validateMarketplaceListing(listing)

  if (!isPaidListing(listing)) {
    return {
      authorized: true,
      listing,
      installSpec: resolveInstallSpecifier(listing),
      ...(listing.source.sha256 ? { checksumSha256: listing.source.sha256 } : {}),
    }
  }

  if (!options.licenseToken) {
    return {
      authorized: false,
      listing,
      reason: 'license-required',
      message: `"${listing.name}" (${listing.id}) is a paid ${listing.kind} and requires a valid license token`,
    }
  }

  if (!options.marketplacePublicKey) {
    return {
      authorized: false,
      listing,
      reason: 'missing-verifier-key',
      message: 'A marketplace signing public key is required to verify paid licenses',
    }
  }

  const verification = verifyMarketplaceLicense(options.licenseToken, options.marketplacePublicKey, {
    expectedListingId: listing.id,
    now: options.now,
    revokedLicenseIds: options.revokedLicenseIds,
  })

  if (!verification.valid) {
    return {
      authorized: false,
      listing,
      reason: verification.reason,
      message: verification.message,
    }
  }

  return {
    authorized: true,
    listing,
    installSpec: resolveInstallSpecifier(listing),
    ...(listing.source.sha256 ? { checksumSha256: listing.source.sha256 } : {}),
    license: verification.claims,
  }
}

export function seedBuiltInListings(
  entries: StackExtensionRegistry,
  defaultVersion = '1.0.0',
): MarketplaceListing[] {
  const known = stackExtensionRegistry as Record<string, { github: string, package: string, description: string } | undefined>
  return entries.map((item) => {
    const entry: StackExtensionEntry = typeof item === 'string'
      ? { name: item, ...(known[item] ?? { github: `stacksjs/${item}`, package: `@stacksjs/${item}`, description: `${item} Stacks extension` }) }
      : item
    const name = String(entry.name)
    return {
      id: `stacksjs/${name}`,
      name,
      description: entry.description ?? `${name} Stacks extension`,
      version: defaultVersion,
      kind: 'component' as const,
      pricing: { model: 'free' as const },
      author: { name: 'Stacks', handle: 'stacksjs', website: 'https://stacksjs.com' },
      source: {
        package: entry.package ?? `@stacksjs/${name}`,
        github: entry.github ?? `stacksjs/${name}`,
      },
      tags: ['official', 'stx', name],
      license: 'MIT',
      publishedAt: '2026-01-01T00:00:00.000Z',
      verified: true,
    }
  })
}

function computeSnapshotDigest(listings: readonly MarketplaceListing[]): string {
  const sorted = [...listings].sort((a, b) => a.id.localeCompare(b.id))
  return createHash('sha256').update(JSON.stringify(sorted), 'utf8').digest('hex')
}

export class MarketplaceCatalog {
  private readonly listings = new Map<string, MarketplaceListing>()

  constructor(initialListings: readonly MarketplaceListing[] = []) {
    for (const listing of initialListings)
      this.publish(listing)
  }

  publish(listing: MarketplaceListing): MarketplaceListing {
    validateMarketplaceListing(listing)
    const normalized: MarketplaceListing = {
      ...listing,
      ...(listing.tags ? { tags: [...new Set(listing.tags.map(t => t.trim().toLowerCase()).filter(Boolean))].sort() } : {}),
    }
    this.listings.set(normalized.id, normalized)
    return normalized
  }

  unpublish(id: string): boolean {
    return this.listings.delete(id)
  }

  get(id: string): MarketplaceListing | undefined {
    return this.listings.get(id)
  }

  list(): MarketplaceListing[] {
    return [...this.listings.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  search(query: MarketplaceSearchQuery = {}): MarketplaceListing[] {
    const kinds = query.kind
      ? new Set(Array.isArray(query.kind) ? query.kind : [query.kind])
      : undefined
    const text = query.text?.trim().toLowerCase()
    const tag = query.tag?.trim().toLowerCase()
    const author = query.author?.trim().toLowerCase()

    const matched = [...this.listings.values()].filter((item) => {
      if (kinds && !kinds.has(item.kind))
        return false
      if (query.verifiedOnly && !item.verified)
        return false

      if (query.pricing) {
        if (query.pricing === 'free' && item.pricing.model !== 'free') return false
        if (query.pricing === 'paid' && item.pricing.model === 'free') return false
        if (query.pricing === 'one-time' && item.pricing.model !== 'one-time') return false
        if (query.pricing === 'subscription' && item.pricing.model !== 'subscription') return false
      }

      if (query.maxPriceCents !== undefined && listingPriceCents(item) > query.maxPriceCents)
        return false
      if (tag && !(item.tags ?? []).includes(tag))
        return false
      if (author && item.author.handle.toLowerCase() !== author)
        return false

      if (text) {
        const haystack = [
          item.id,
          item.name,
          item.description,
          item.author.name,
          item.author.handle,
          ...(item.tags ?? []),
        ].join(' ').toLowerCase()
        if (!haystack.includes(text))
          return false
      }

      return true
    })

    const sort = query.sort ?? 'name'
    matched.sort((a, b) => {
      if (sort === 'newest')
        return Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || a.id.localeCompare(b.id)
      if (sort === 'price-asc')
        return listingPriceCents(a) - listingPriceCents(b) || a.id.localeCompare(b.id)
      if (sort === 'price-desc')
        return listingPriceCents(b) - listingPriceCents(a) || a.id.localeCompare(b.id)

      return a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
    })

    return matched
  }

  authorizeInstall(id: string, options: InstallAuthorizationOptions = {}): InstallAuthorizationResult {
    const listing = this.listings.get(id)
    if (!listing)
      throw new Error(`Marketplace listing "${id}" was not found`)

    return authorizeMarketplaceInstall(listing, options)
  }

  exportSnapshot(generatedAt: string = new Date().toISOString()): MarketplaceCatalogSnapshot {
    const listings = this.list()
    return {
      schemaVersion: 1,
      generatedAt,
      count: listings.length,
      listings,
      digestSha256: computeSnapshotDigest(listings),
    }
  }

  static fromSnapshot(snapshot: MarketplaceCatalogSnapshot): MarketplaceCatalog {
    if (!snapshot || snapshot.schemaVersion !== 1 || !Array.isArray(snapshot.listings))
      throw new Error('Invalid marketplace catalog snapshot')

    const expectedDigest = computeSnapshotDigest(snapshot.listings)
    if (snapshot.digestSha256 !== expectedDigest)
      throw new Error('Marketplace catalog snapshot SHA-256 digest mismatch')

    return new MarketplaceCatalog(snapshot.listings)
  }
}

export function createMarketplaceCatalog(initialListings: readonly MarketplaceListing[] = []): MarketplaceCatalog {
  return new MarketplaceCatalog(initialListings)
}
