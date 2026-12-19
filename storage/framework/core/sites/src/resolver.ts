import type { HostKind, ResolvedSitesOptions, SiteContext, SiteStore } from './types'
import { config } from '@stacksjs/config'
import { db, isInTransaction } from '@stacksjs/database/runtime'

/**
 * Lowercase, strip the port and any trailing dot. `Host: StMarks.CampusHQ.com:443.`
 * and `stmarks.campushq.com` are the same site; DNS names are case-insensitive
 * and the port is transport, not identity.
 *
 * IDN hosts arrive from the browser already punycoded (`xn--...`), so domains
 * must be STORED punycoded; this function does not transcode.
 */
export function normalizeHost(raw: string | null | undefined): string {
  if (!raw)
    return ''

  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F/\\@?#]/.test(raw))
    return ''

  let host = raw.trim().toLowerCase()
  if (!host || /\s/.test(host))
    return ''

  // IPv6 literal like [::1]:3000 - the bracket form has no site semantics,
  // but strip the port off cleanly rather than mangling on the wrong colon.
  if (host.startsWith('[')) {
    const close = host.indexOf(']')
    if (close === -1)
      return ''
    host = host.slice(0, close + 1)
  }
  else {
    const colon = host.indexOf(':')
    if (colon !== -1)
      host = host.slice(0, colon)
  }

  return host.replace(/\.+$/, '')
}

/** `config.sites` with every field resolved to a concrete value. */
export function sitesOptions(): ResolvedSitesOptions {
  const raw = (config as { sites?: Partial<ResolvedSitesOptions> }).sites ?? {}
  return {
    enabled: raw.enabled ?? false,
    baseDomain: normalizeHost(raw.baseDomain ?? ''),
    platformHosts: (raw.platformHosts ?? []).map(normalizeHost),
    strict: raw.strict ?? false,
    // Fail closed by default: only trust X-Forwarded-Host when explicitly opted in
    // behind a reverse proxy that strips/overwrites client-supplied headers.
    trustProxyHost: raw.trustProxyHost ?? false,
    trustedProxies: raw.trustedProxies ?? [],
    trustedProxyHops: raw.trustedProxyHops ?? 1,
    cacheTtlSeconds: raw.cacheTtlSeconds ?? 60,
  }
}

/**
 * Pure classification of a normalized host. Platform wins over subdomain so
 * the app's own hosts (`www.<baseDomain>`, the apex itself) can never resolve
 * as tenants even when they syntactically look like one.
 */
export function classifyHost(host: string, options: Pick<ResolvedSitesOptions, 'baseDomain' | 'platformHosts'>): HostKind {
  if (!host || options.platformHosts.includes(host))
    return { kind: 'platform' }

  const base = options.baseDomain
  if (base && host === base)
    return { kind: 'platform' }

  if (base && host.endsWith(`.${base}`)) {
    const sub = host.slice(0, -(base.length + 1))
    // Only one label deep: `a.b.campushq.com` is not a site slug, and `www`
    // belongs to the platform.
    if (sub && !sub.includes('.') && sub !== 'www')
      return { kind: 'subdomain', subdomain: sub }
    return { kind: 'platform' }
  }

  return { kind: 'custom', domain: host }
}

function normalizeIp(ip: string): string {
  const trimmed = ip.trim().toLowerCase()
  if (trimmed.startsWith('::ffff:'))
    return trimmed.slice(7)
  return trimmed
}

function parseIpv4(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4)
    return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part))
      return null
    const octet = Number(part)
    if (octet < 0 || octet > 255)
      return null
    value = ((value << 8) | octet) >>> 0
  }
  return value
}

function matchesTrustedProxy(remoteAddress: string, entry: string): boolean {
  const peer = normalizeIp(remoteAddress)
  const target = normalizeIp(entry)
  if (!peer || !target)
    return false
  if (peer === target)
    return true

  const slash = target.indexOf('/')
  if (slash !== -1) {
    const netIp = parseIpv4(target.slice(0, slash))
    const peerIp = parseIpv4(peer)
    const prefix = Number(target.slice(slash + 1))
    if (netIp !== null && peerIp !== null && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
      const mask = prefix === 0 ? 0 : (0xFFFFFFFF << (32 - prefix)) >>> 0
      return (peerIp & mask) === (netIp & mask)
    }
  }

  return false
}

/**
 * The Host header this request should be judged by.
 *
 * Only honors `X-Forwarded-Host` when `trustProxyHost` is enabled AND (if
 * `trustedProxies` is configured) `remoteAddress` matches a trusted proxy.
 * When a comma-separated proxy chain is present, selects the rightmost trusted
 * hop (`hops.length - trustedProxyHops`) instead of blindly trusting hop `[0]`
 * which an attacker can prepend.
 */
export function requestHost(
  headers: Headers,
  options: Pick<ResolvedSitesOptions, 'trustProxyHost' | 'trustedProxies' | 'trustedProxyHops'>,
  remoteAddress?: string | null,
): string {
  let allowForwarded = Boolean(options.trustProxyHost)
  if (allowForwarded && options.trustedProxies && options.trustedProxies.length > 0) {
    allowForwarded = Boolean(
      remoteAddress && options.trustedProxies.some(proxy => matchesTrustedProxy(remoteAddress, proxy)),
    )
  }

  if (allowForwarded) {
    const forwarded = headers.get('x-forwarded-host')
    if (forwarded) {
      const hops = forwarded.split(',').map(part => part.trim()).filter(Boolean)
      if (hops.length > 0) {
        const rawHops = options.trustedProxyHops ?? 1
        const trustedHops = Number.isFinite(rawHops) ? Math.max(1, Math.floor(rawHops)) : 1
        const index = Math.max(0, hops.length - trustedHops)
        const picked = normalizeHost(hops[index])
        if (picked)
          return picked
      }
    }
  }

  return normalizeHost(headers.get('host'))
}

function rowToContext(row: Record<string, unknown>, host: string): SiteContext {
  let settings: Record<string, unknown> = {}
  const rawSettings = row.settings
  if (typeof rawSettings === 'string' && rawSettings) {
    try {
      settings = JSON.parse(rawSettings) as Record<string, unknown>
    }
    catch {
      // A malformed settings blob should not take the site down.
    }
  }
  else if (rawSettings && typeof rawSettings === 'object') {
    settings = rawSettings as Record<string, unknown>
  }

  return {
    id: Number(row.id),
    uuid: String(row.uuid ?? ''),
    name: String(row.name ?? ''),
    subdomain: String(row.subdomain ?? ''),
    host,
    teamId: row.team_id == null ? null : Number(row.team_id),
    status: String(row.status ?? 'active'),
    settings,
  }
}

const SITE_COLUMNS = ['id', 'uuid', 'name', 'subdomain', 'team_id', 'status', 'settings'] as const

/** The default store: `sites` + `site_domains` via the query builder. */
export const databaseSiteStore: SiteStore = {
  async byDomain(domain: string): Promise<SiteContext | null> {
    const link = await db
      .selectFrom('site_domains')
      .where('domain', '=', domain)
      .where('verified_at', 'is not', null)
      .select(['site_id'])
      .executeTakeFirst() as { site_id: number } | undefined

    if (!link)
      return null

    const site = await db
      .selectFrom('sites')
      .where('id', '=', link.site_id)
      .where('status', '=', 'active')
      .select([...SITE_COLUMNS])
      .executeTakeFirst() as Record<string, unknown> | undefined

    return site ? rowToContext(site, domain) : null
  },

  async bySubdomain(subdomain: string): Promise<SiteContext | null> {
    const site = await db
      .selectFrom('sites')
      .where('subdomain', '=', subdomain)
      .where('status', '=', 'active')
      .select([...SITE_COLUMNS])
      .executeTakeFirst() as Record<string, unknown> | undefined

    return site ? rowToContext(site, `${subdomain}.${sitesOptions().baseDomain}`) : null
  },
}

// Isolated positive and negative in-process LRU caches keyed by
// `(store, baseDomain, platformHosts, host)`. Keeping negative misses in a
// separate bounded map prevents random-host floods from evicting legitimate
// tenant sites (negative-cache DoS).
const POSITIVE_CACHE_KEY = Symbol.for('stacks.sites.positiveHostCache')
const NEGATIVE_CACHE_KEY = Symbol.for('stacks.sites.negativeHostCache')
const MAX_POSITIVE_CACHE_ENTRIES = 1000
const MAX_NEGATIVE_CACHE_ENTRIES = 500
const MAX_NEGATIVE_TTL_SECONDS = 30

interface PositiveCacheEntry {
  site: SiteContext
  expiresAt: number
}

interface NegativeCacheEntry {
  expiresAt: number
}

const positiveCache = ((globalThis as Record<symbol, unknown>)[POSITIVE_CACHE_KEY]
  ??= new Map<string, PositiveCacheEntry>()) as Map<string, PositiveCacheEntry>
const negativeCache = ((globalThis as Record<symbol, unknown>)[NEGATIVE_CACHE_KEY]
  ??= new Map<string, NegativeCacheEntry>()) as Map<string, NegativeCacheEntry>

// The invalidation generation and store identities must be shared by every
// copy of this package that writes to the process-wide caches.
interface CacheState {
  generation: number
  storeIds: WeakMap<SiteStore, number>
  nextStoreId: number
}

const CACHE_STATE_KEY = Symbol.for('stacks.sites.hostCacheState')
const cacheState = ((globalThis as Record<symbol, unknown>)[CACHE_STATE_KEY]
  ??= { generation: 0, storeIds: new WeakMap(), nextStoreId: 1 }) as CacheState

function storeIdentity(store: SiteStore): number {
  let id = cacheState.storeIds.get(store)
  if (id === undefined) {
    id = cacheState.nextStoreId++
    cacheState.storeIds.set(store, id)
  }
  return id
}

function buildCacheKey(host: string, store: SiteStore, options: Pick<ResolvedSitesOptions, 'baseDomain' | 'platformHosts'>): string {
  const platform = options.platformHosts.length > 0 ? [...options.platformHosts].sort().join(',') : ''
  return `${storeIdentity(store)}\0${options.baseDomain}\0${platform}\0${host}`
}

export function clearSiteCache(): void {
  cacheState.generation++
  positiveCache.clear()
  negativeCache.clear()
}

function evictIfNeeded<V extends { expiresAt: number }>(map: Map<string, V>, maxEntries: number, now: number): void {
  if (map.size < maxEntries)
    return
  for (const [key, entry] of map) {
    if (entry.expiresAt <= now)
      map.delete(key)
  }
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined)
      break
    map.delete(oldest)
  }
}

function setPositiveCache(cacheKey: string, site: SiteContext, ttlSeconds: number): void {
  if (Number.isFinite(ttlSeconds) && ttlSeconds <= 0) {
    positiveCache.delete(cacheKey)
    negativeCache.delete(cacheKey)
    return
  }
  const now = Date.now()
  negativeCache.delete(cacheKey)
  evictIfNeeded(positiveCache, MAX_POSITIVE_CACHE_ENTRIES, now)
  const safeTtl = Number.isFinite(ttlSeconds) ? ttlSeconds : 60
  positiveCache.set(cacheKey, { site, expiresAt: now + safeTtl * 1000 })
}

function setNegativeCache(cacheKey: string, ttlSeconds: number): void {
  if (Number.isFinite(ttlSeconds) && ttlSeconds <= 0) {
    positiveCache.delete(cacheKey)
    negativeCache.delete(cacheKey)
    return
  }
  const now = Date.now()
  positiveCache.delete(cacheKey)
  evictIfNeeded(negativeCache, MAX_NEGATIVE_CACHE_ENTRIES, now)
  const safeTtl = Number.isFinite(ttlSeconds) ? ttlSeconds : 60
  const effectiveTtl = Math.min(safeTtl, MAX_NEGATIVE_TTL_SECONDS)
  negativeCache.set(cacheKey, { expiresAt: now + effectiveTtl * 1000 })
}

/**
 * Host -> site, cached. Null means "no such site": platform hosts, unknown
 * hosts, and disabled multi-site all land there - `strict` decides what the
 * caller does about unknown ones.
 */
export async function resolveSiteByHost(
  rawHost: string,
  store: SiteStore = databaseSiteStore,
  options: ResolvedSitesOptions = sitesOptions(),
): Promise<SiteContext | null> {
  if (!options.enabled)
    return null

  const host = normalizeHost(rawHost)
  if (!host)
    return null

  // Database reads in a transaction can see changes that may still roll back.
  const transactional = store === databaseSiteStore && isInTransaction()
  const cacheEnabled = !transactional && (!Number.isFinite(options.cacheTtlSeconds) || options.cacheTtlSeconds > 0)
  const cacheKey = buildCacheKey(host, store, options)
  const now = Date.now()

  if (cacheEnabled) {
    const pos = positiveCache.get(cacheKey)
    if (pos) {
      if (pos.expiresAt > now) {
        // Refresh LRU recency on hit.
        positiveCache.delete(cacheKey)
        positiveCache.set(cacheKey, pos)
        return structuredClone(pos.site)
      }
      positiveCache.delete(cacheKey)
    }

    const neg = negativeCache.get(cacheKey)
    if (neg) {
      if (neg.expiresAt > now) {
        negativeCache.delete(cacheKey)
        negativeCache.set(cacheKey, neg)
        return null
      }
      negativeCache.delete(cacheKey)
    }
  }
  else if (!transactional) {
    positiveCache.delete(cacheKey)
    negativeCache.delete(cacheKey)
  }

  const generation = cacheState.generation
  const kind = classifyHost(host, options)
  let site: SiteContext | null = null
  if (kind.kind === 'custom')
    site = await store.byDomain(kind.domain)
  else if (kind.kind === 'subdomain')
    site = await store.bySubdomain(kind.subdomain)

  if (site)
    site = { ...site, host, settings: structuredClone(site.settings) }

  if (cacheEnabled && generation === cacheState.generation) {
    if (site)
      setPositiveCache(cacheKey, structuredClone(site), options.cacheTtlSeconds)
    else
      setNegativeCache(cacheKey, options.cacheTtlSeconds)
  }

  return site
}

/** Is this host the app itself rather than a tenant site? */
export function isPlatformHost(rawHost: string, options: ResolvedSitesOptions = sitesOptions()): boolean {
  return classifyHost(normalizeHost(rawHost), options).kind === 'platform'
}
