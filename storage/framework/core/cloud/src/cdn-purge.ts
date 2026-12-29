/**
 * Purge a CDN's cache at runtime (stacksjs/stacks#3567): when the data behind
 * cached responses changes, rather than only everything at deploy time.
 *
 * ```ts
 * import { purgeCdn } from '@stacksjs/cloud'
 *
 * await purgeCdn({ tags: ['suggest'] })              // what `.cache({ tags })` tagged (#3566)
 * await purgeCdn({ urls: ['https://example.com/v1/suggest?q=ber'] })
 * await purgeCdn({ everything: true })
 * ```
 *
 * The provider comes from `config/cloud.ts`: the Cloudflare proxy CDN the
 * deploy manages (`infrastructure.compute.proxy.cdn`), a Cloudflare DNS zone
 * with proxied records (`infrastructure.dns`, using `CLOUDFLARE_API_TOKEN`),
 * or a CloudFront distribution (`CLOUDFRONT_DISTRIBUTION_ID`). Calls
 * are batched to each provider's limit and spaced to its rate limit, and every
 * batch reports its own outcome: a failure is in the result, never swallowed.
 *
 * Token scopes: Cloudflare needs `Zone > Cache Purge > Purge` on the zone;
 * CloudFront needs `cloudfront:CreateInvalidation` on the distribution.
 */

import { existsSync } from 'node:fs'
import { createFastlyCdnClient, fastlyPurger } from './drivers/fastly'

export interface CdnPurgeRequest {
  /** Full URLs to drop. */
  urls?: string[]
  /** Cache tags (`Cache-Tag`) to drop. Cloudflare only. */
  tags?: string[]
  /** Path prefixes to drop, e.g. `/v1/suggest`. CloudFront only (as `prefix*`). */
  prefixes?: string[]
  /** Every cached response for the zone or distribution. */
  everything?: boolean
}

export type CdnPurgeKind = 'url' | 'tag' | 'prefix' | 'everything'

/** One provider call and what came of it. */
export interface CdnPurgeBatchResult {
  kind: CdnPurgeKind
  items: string[]
  ok: boolean
  error?: string
  /** CloudFront's invalidation id. */
  id?: string
}

export interface CdnPurgeResult {
  provider: string
  ok: boolean
  results: CdnPurgeBatchResult[]
}

/** A provider the purge can drive. */
export interface CdnPurger {
  readonly name: string
  purge: (request: CdnPurgeRequest) => Promise<CdnPurgeBatchResult[]>
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const step = Number.isFinite(size) && size >= 1 ? Math.floor(size) : 1
  const out: T[][] = []
  for (let i = 0; i < items.length; i += step)
    out.push(items.slice(i, i + step))
  return out
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Space calls to stay under a provider's rate limit. */
function pacer(minIntervalMs: number, sleep: (ms: number) => Promise<void>): () => Promise<void> {
  let nextAllowedAt = 0
  return async () => {
    const now = Date.now()
    const scheduledAt = Math.max(now, nextAllowedAt)
    nextAllowedAt = scheduledAt + minIntervalMs
    const wait = scheduledAt - now
    if (wait > 0)
      await sleep(wait)
  }
}

/** What `cloudflarePurger` needs: ts-cloud's `CloudflareProvider` or its shape. */
export interface CloudflarePurgeClient {
  purgeCache: (domain: string, options?: { purgeEverything?: boolean, files?: string[], tags?: string[], hosts?: string[] }) => Promise<boolean>
}

export interface CloudflarePurgerOptions {
  client: CloudflarePurgeClient
  /** The zone apex. */
  zone: string
  /** Items per call. Cloudflare takes 30 on every plan. @default 30 */
  batchSize?: number
  /** Calls per minute. @default 60 */
  maxCallsPerMinute?: number
  sleep?: (ms: number) => Promise<void>
}

/** Purge through Cloudflare: by URL, by cache tag, or everything. */
export function cloudflarePurger(options: CloudflarePurgerOptions): CdnPurger {
  const size = Number.isFinite(options.batchSize) && options.batchSize! >= 1 ? Math.floor(options.batchSize!) : 30
  const maxPerMinute = Number.isFinite(options.maxCallsPerMinute) && options.maxCallsPerMinute! > 0 ? options.maxCallsPerMinute! : 60
  const pace = pacer(60_000 / maxPerMinute, options.sleep ?? (ms => Bun.sleep(ms)))
  const call = async (kind: CdnPurgeKind, items: string[], body: Parameters<CloudflarePurgeClient['purgeCache']>[1]): Promise<CdnPurgeBatchResult> => {
    try {
      await pace()
      const ok = await options.client.purgeCache(options.zone, body)
      return ok ? { kind, items, ok } : { kind, items, ok, error: 'Cloudflare refused the purge (check the token has Cache Purge on the zone).' }
    }
    catch (error) {
      return { kind, items, ok: false, error: message(error) }
    }
  }
  return {
    name: 'cloudflare',
    async purge(request) {
      const results: CdnPurgeBatchResult[] = []

      if (request.everything) {
        results.push(await call('everything', [], { purgeEverything: true }))
        return results
      }

      for (const batch of chunk(request.urls ?? [], size))
        results.push(await call('url', batch, { files: batch }))
      for (const batch of chunk(request.tags ?? [], size))
        results.push(await call('tag', batch, { tags: batch }))
      if (request.prefixes?.length)
        results.push({ kind: 'prefix', items: request.prefixes, ok: false, error: 'Prefix purge is not available through the Cloudflare client; purge by tag or URL.' })
      return results
    },
  }
}

/** What `cloudfrontPurger` needs: ts-cloud's `CloudFrontClient` or its shape. */
export interface CloudFrontPurgeClient {
  createInvalidation: (options: { distributionId: string, paths: string[], callerReference?: string }) => Promise<{ Id: string, Status: string }>
}

export interface CloudFrontPurgerOptions {
  client: CloudFrontPurgeClient
  distributionId: string
  /** Paths per invalidation. @default 1000 */
  batchSize?: number
  /** Invalidations per minute. @default 30 */
  maxCallsPerMinute?: number
  sleep?: (ms: number) => Promise<void>
}

function pathOf(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.pathname}${parsed.search}`
  }
  catch {
    return url.startsWith('/') ? url : `/${url}`
  }
}

/** Purge through CloudFront invalidations: by URL path, by prefix, or everything. */
export function cloudfrontPurger(options: CloudFrontPurgerOptions): CdnPurger {
  const size = Number.isFinite(options.batchSize) && options.batchSize! >= 1 ? Math.floor(options.batchSize!) : 1000
  const maxPerMinute = Number.isFinite(options.maxCallsPerMinute) && options.maxCallsPerMinute! > 0 ? options.maxCallsPerMinute! : 30
  const pace = pacer(60_000 / maxPerMinute, options.sleep ?? (ms => Bun.sleep(ms)))
  const call = async (kind: CdnPurgeKind, items: string[], paths: string[]): Promise<CdnPurgeBatchResult> => {
    try {
      await pace()
      const invalidation = await options.client.createInvalidation({
        distributionId: options.distributionId,
        paths,
        callerReference: `stacks-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      })
      if (!invalidation.Id?.trim())
        return { kind, items, ok: false, error: 'CloudFront returned no invalidation ID.' }

      return { kind, items, ok: true, id: invalidation.Id }
    }
    catch (error) {
      return { kind, items, ok: false, error: message(error) }
    }
  }
  return {
    name: 'cloudfront',
    async purge(request) {
      const results: CdnPurgeBatchResult[] = []

      if (request.everything) {
        results.push(await call('everything', [], ['/*']))
        return results
      }

      for (const [kind, items] of [['url', request.urls], ['prefix', request.prefixes]] as const) {
        if (!items?.length)
          continue

        const blank = items.filter(item => !item.trim())
        if (blank.length)
          results.push({ kind, items: blank, ok: false, error: 'CloudFront invalidation paths cannot be blank.' })

        for (const batch of chunk(items.filter(item => item.trim()), size)) {
          const paths = batch.map(pathOf)
          results.push(await call(kind, batch, kind === 'prefix' ? paths.map(path => `${path.replace(/\*+$/, '')}*`) : paths))
        }
      }

      if (request.tags?.length)
        results.push({ kind: 'tag', items: request.tags, ok: false, error: 'CloudFront cannot invalidate by cache tag; purge by URL or prefix.' })
      return results
    },
  }
}

export interface CloudflareDnsPurgeTarget {
  zone: string
  hosts: string[]
  apiToken: string
  zoneId?: string
  accountId?: string
}

export interface CloudflareDnsPurgeResolution {
  target: CloudflareDnsPurgeTarget | null
  error: string | null
}

export interface ResolveCloudflareDnsPurgeOptions {
  /**
   * When `true` (default), require proxied DNS hosts or explicit opt-in and
   * honour `infrastructure.dns.purgeOnDeploy === false`. When `false` (manual
   * `purgeCdn` / `buddy cdn:purge`), any Cloudflare DNS zone with a token is
   * purgeable.
   */
  forDeploy?: boolean
}

/**
 * Resolve a Cloudflare cache purge target from `infrastructure.dns` for apps
 * that proxy hosts through Cloudflare DNS (e.g. `registrar.proxied` or
 * `dns.proxied`) without declaring `infrastructure.compute.proxy.cdn`.
 */
export function resolveCloudflareDnsPurgeTarget(
  tsCloud: unknown,
  env: Record<string, string | undefined> = process.env,
  options: ResolveCloudflareDnsPurgeOptions = {},
): CloudflareDnsPurgeResolution {
  const forDeploy = options.forDeploy ?? true
  const dns = (tsCloud as { infrastructure?: { dns?: Record<string, unknown> } } | null | undefined)?.infrastructure?.dns
  if (!dns || dns.provider !== 'cloudflare')
    return { target: null, error: null }

  const zone = typeof dns.domain === 'string' ? dns.domain.trim().replace(/\.$/, '') : ''
  if (!zone)
    return { target: null, error: null }

  const registrar = dns.registrar as { proxied?: unknown } | undefined
  const rawProxied = registrar?.proxied !== undefined ? registrar.proxied : dns.proxied
  const proxiedHosts = Array.isArray(rawProxied)
    ? rawProxied.map(host => String(host ?? '').trim().replace(/\.$/, '')).filter(Boolean)
    : []

  if (forDeploy) {
    if (dns.purgeOnDeploy === false)
      return { target: null, error: null }

    const explicitlyProxied = rawProxied === true || proxiedHosts.length > 0
    const explicitlyUnproxied = rawProxied === false || (Array.isArray(rawProxied) && proxiedHosts.length === 0)
    const hasZoneSettings = Boolean(dns.zone && typeof dns.zone === 'object' && !Array.isArray(dns.zone) && Object.keys(dns.zone as Record<string, unknown>).length > 0)
    const shouldPurge = dns.purgeOnDeploy === true || explicitlyProxied || (!explicitlyUnproxied && rawProxied === undefined && hasZoneSettings)

    if (!shouldPurge)
      return { target: null, error: null }
  }

  const apiToken = (typeof dns.apiToken === 'string' ? dns.apiToken.trim() : '') || (env.CLOUDFLARE_API_TOKEN ?? '').trim()
  if (!apiToken) {
    return {
      target: null,
      error: `CLOUDFLARE_API_TOKEN is not set; skipping Cloudflare edge cache purge for ${zone}.`,
    }
  }

  const zoneId = (typeof dns.zoneId === 'string' ? dns.zoneId.trim() : '') || (env.CLOUDFLARE_ZONE_ID ?? '').trim() || undefined
  const accountId = (typeof dns.accountId === 'string' ? dns.accountId.trim() : '') || (env.CLOUDFLARE_ACCOUNT_ID ?? '').trim() || undefined

  return {
    target: {
      zone,
      hosts: proxiedHosts.length > 0 ? proxiedHosts : [zone],
      apiToken,
      zoneId,
      accountId,
    },
    error: null,
  }
}

export interface PurgeCloudflareDnsCacheOptions extends ResolveCloudflareDnsPurgeOptions {
  env?: Record<string, string | undefined>
  createClient?: (target: CloudflareDnsPurgeTarget) => CloudflarePurgeClient
}

export interface PurgeCloudflareDnsCacheResult {
  attempted: boolean
  purged: boolean
  zone?: string
  hosts?: string[]
  error?: string
}

/**
 * Purge the entire Cloudflare edge cache for a proxied `infrastructure.dns`
 * zone. Intended for deploy cutover when `infrastructure.compute.proxy.cdn` is
 * not declared, so fresh HTML and assets become visible immediately.
 */
export async function purgeCloudflareDnsCache(
  tsCloud: unknown,
  options: PurgeCloudflareDnsCacheOptions = {},
): Promise<PurgeCloudflareDnsCacheResult> {
  const { target, error } = resolveCloudflareDnsPurgeTarget(tsCloud, options.env ?? process.env, { forDeploy: options.forDeploy ?? true })
  if (error)
    return { attempted: false, purged: false, error }
  if (!target)
    return { attempted: false, purged: false }

  let attempted = false

  try {
    let client: CloudflarePurgeClient | undefined = options.createClient?.(target)

    if (!client) {
      const cloud = await import('@stacksjs/ts-cloud') as CdnPurgeProviders
      if (typeof cloud.CloudflareProvider !== 'function')
        return { attempted: false, purged: false, zone: target.zone, hosts: target.hosts, error: 'Installed @stacksjs/ts-cloud does not export CloudflareProvider.' }

      client = new cloud.CloudflareProvider(target.apiToken, { zoneId: target.zoneId, accountId: target.accountId })
    }

    attempted = true
    const ok = await client.purgeCache(target.zone, { purgeEverything: true })
    if (!ok) {
      return {
        attempted: true,
        purged: false,
        zone: target.zone,
        hosts: target.hosts,
        error: 'Cloudflare refused the purge (check that CLOUDFLARE_API_TOKEN has Zone > Cache Purge > Purge).',
      }
    }

    return { attempted: true, purged: true, zone: target.zone, hosts: target.hosts }
  }
  catch (err) {
    return { attempted, purged: false, zone: target.zone, hosts: target.hosts, error: message(err) }
  }
}

let configured: CdnPurger | null | undefined
/** Why `configured` is null, when the config asked for a CDN this process cannot reach. */
let unavailable: string | undefined

const NO_CDN = 'No CDN is configured: set up Cloudflare CDN or proxied Cloudflare DNS in config/cloud.ts, CLOUDFRONT_DISTRIBUTION_ID, or FASTLY_API_KEY + FASTLY_SERVICE_ID.'

/** Use this purger for `purgeCdn` (tests, or an app wiring its own). `null` resets to config. */
export function useCdnPurger(purger: CdnPurger | null): void {
  configured = purger ?? undefined
  unavailable = undefined
}

/** What {@link cdnPurgerFromConfig} needs from `@stacksjs/ts-cloud`. */
export interface CdnPurgeProviders {
  resolveCloudflareCdnPlan?(config: unknown, options?: { env?: (key: string) => string | undefined }): { plan: { apiToken: string, zone: string, zoneId?: string, accountId?: string } | null, errors: string[] }
  CloudflareProvider?: new (apiToken: string, options: { zoneId?: string, accountId?: string }) => CloudflarePurgeClient
  CloudFrontClient?: new () => CloudFrontPurgeClient
}

export interface CdnPurgerResolution {
  purger: CdnPurger | null
  /**
   * Set when `config/cloud.ts` puts the app behind a CDN and this process
   * still cannot purge it: what is missing, in words a log line can carry.
   * Null when no CDN is configured at all.
   */
  reason: string | null
}

/**
 * The purger `tsCloud` describes for a process with `env`, or why there is
 * none.
 *
 * Telling the two apart is the point. An app fronted by Cloudflare that calls
 * `purgeCdn` from its running process has no `CLOUDFLARE_API_TOKEN` there by
 * default, because `buddy deploy` keeps it off the server as a deploy-only
 * key. Both Cloudflare paths then resolved to nothing, and the purge said "No
 * CDN is configured" about an app whose every response carries `cf-ray`.
 */
export function cdnPurgerFromConfig(tsCloud: unknown, env: Record<string, string | undefined>, providers: CdnPurgeProviders): CdnPurgerResolution {
  const reasons: string[] = []

  if (tsCloud && typeof providers.resolveCloudflareCdnPlan === 'function' && typeof providers.CloudflareProvider === 'function') {
    const { plan, errors } = providers.resolveCloudflareCdnPlan(tsCloud, { env: key => env[key] })
    if (plan)
      return { purger: cloudflarePurger({ client: new providers.CloudflareProvider(plan.apiToken, { zoneId: plan.zoneId, accountId: plan.accountId }), zone: plan.zone }), reason: null }

    if (errors.length > 0)
      reasons.push(`The Cloudflare CDN in config/cloud.ts (infrastructure.compute.proxy.cdn) cannot be purged from this process: ${errors.join(' ')}`)
  }

  if (tsCloud && typeof providers.CloudflareProvider === 'function') {
    const { target, error } = resolveCloudflareDnsPurgeTarget(tsCloud, env, { forDeploy: false })
    if (target)
      return { purger: cloudflarePurger({ client: new providers.CloudflareProvider(target.apiToken, { zoneId: target.zoneId, accountId: target.accountId }), zone: target.zone }), reason: null }

    if (error && reasons.length === 0)
      reasons.push(`The Cloudflare zone in config/cloud.ts (infrastructure.dns) cannot be purged from this process: ${error}`)
  }

  const distributionId = env.CLOUDFRONT_DISTRIBUTION_ID
  if (distributionId && typeof providers.CloudFrontClient === 'function')
    return { purger: cloudfrontPurger({ client: new providers.CloudFrontClient(), distributionId }), reason: null }

  const fastlyConfig = (tsCloud as { infrastructure?: { cdn?: Record<string, unknown> } } | null | undefined)?.infrastructure?.cdn
  const fastlyDeclared = fastlyConfig?.provider === 'fastly' || fastlyConfig?.driver === 'fastly'
  const fastlyApiKey = (typeof fastlyConfig?.apiKey === 'string' ? fastlyConfig.apiKey.trim() : '') || (env.FASTLY_API_KEY ?? '').trim()
  const fastlyServiceId = (typeof fastlyConfig?.serviceId === 'string' ? fastlyConfig.serviceId.trim() : '') || (env.FASTLY_SERVICE_ID ?? '').trim()

  if (fastlyApiKey && fastlyServiceId) {
    return {
      purger: fastlyPurger({
        client: createFastlyCdnClient({ apiKey: fastlyApiKey }),
        serviceId: fastlyServiceId,
        soft: fastlyConfig?.softPurge === true,
      }),
      reason: null,
    }
  }

  if (fastlyDeclared) {
    const missing = [!fastlyApiKey ? 'FASTLY_API_KEY' : null, !fastlyServiceId ? 'FASTLY_SERVICE_ID' : null].filter(Boolean).join(' and ')
    reasons.push(`The Fastly CDN in config/cloud.ts (infrastructure.cdn) cannot be purged from this process: missing ${missing}.`)
  }

  if (reasons.length === 0)
    return { purger: null, reason: null }

  // The token is missing on the server for a reason, so say what it is
  // rather than leave the next reader to find it in deploy-only-env.ts.
  const hasCloudflareReason = reasons.some(reason => reason.includes('Cloudflare'))
  const tokenMissing = hasCloudflareReason && !(env.CLOUDFLARE_API_TOKEN ?? '').trim()
  const hint = tokenMissing
    ? ' `buddy deploy` keeps CLOUDFLARE_API_TOKEN off the server (a deploy-only key); an app that purges at run time needs a token there, named in `deployOnlyEnv.keep` in config/cloud.ts.'
    : ''
  return { purger: null, reason: `${reasons.join(' ')}${hint}` }
}

/** The purger `config/cloud.ts` describes, or null when it describes none. */
export async function resolveCdnPurger(): Promise<CdnPurger | null> {
  if (configured !== undefined)
    return configured

  const cloud = await import('@stacksjs/ts-cloud') as CdnPurgeProviders
  let tsCloud: unknown
  let loadError: string | undefined
  const { path } = await import('@stacksjs/path')
  const configFile = path.projectPath('config/cloud.ts')

  // No config/cloud.ts is an app without one, not a failure; one that throws
  // on import is, and hides whatever CDN it describes.
  if (existsSync(configFile)) {
    try {
      tsCloud = (await import(configFile)).tsCloud
    }
    catch (error) {
      loadError = `config/cloud.ts could not be loaded, so the CDN it describes is unknown: ${message(error)}`
    }
  }

  const { purger, reason } = cdnPurgerFromConfig(tsCloud, process.env, cloud)
  configured = purger
  unavailable = purger ? undefined : (reason ?? loadError)
  return configured
}

/**
 * Purge the configured CDN. With no CDN configured, answers `ok: false` with
 * one result saying so, rather than pretending a purge happened.
 */
export async function purgeCdn(request: CdnPurgeRequest): Promise<CdnPurgeResult> {
  const purger = await resolveCdnPurger()

  if (!purger) {
    const [kind, items]: [CdnPurgeKind, string[]] = request.everything
      ? ['everything', []]
      : request.urls?.length ? ['url', request.urls] : request.tags?.length ? ['tag', request.tags] : ['prefix', request.prefixes ?? []]
    return { provider: 'none', ok: false, results: [{ kind, items, ok: false, error: unavailable ?? NO_CDN }] }
  }

  const results = await purger.purge(request)
  if (results.length === 0) {
    return {
      provider: purger.name,
      ok: false,
      results: [{ kind: 'url', items: [], ok: false, error: 'Empty purge request: specify everything, urls, tags, or prefixes.' }],
    }
  }

  return { provider: purger.name, ok: results.every(result => result.ok), results }
}
