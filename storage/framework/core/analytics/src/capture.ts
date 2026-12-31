/**
 * First-party server-side pageview & custom event capture.
 *
 * The stx servers see every page GET; when `config.analytics.capturePageviews`
 * is on, each qualifying request becomes an `analytics_events` row
 * (name `pageview`, category `web`) - the data source the native
 * /analytics/pages, /referrers and /devices dashboards were built for.
 * No script, no cookies, no fingerprinting: path, UTM attribution params,
 * referrer host, coarse device/browser classification, and optional daily
 * rotating visitor hash.
 */

import type { HttpMethod } from '@stacksjs/types'
import { createHmac } from 'node:crypto'
import { db, sqlDateTime } from '@stacksjs/database/runtime'

const ASSET_EXT = /\.(?:css|js|mjs|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|txt|xml|json|webmanifest|mp[34]|webm|pdf|zip)$/i

export const UTM_PARAM_KEYS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
] as const

export type UtmParamKey = typeof UTM_PARAM_KEYS[number]
export type UtmParams = Partial<Record<UtmParamKey, string>>

/**
 * Extract standard UTM attribution parameters from a URL while discarding all
 * other query parameters (OAuth codes, session tokens, search terms).
 */
export function extractUtmParams(url: URL | string): UtmParams {
  let parsed: URL

  if (url instanceof URL) {
    parsed = url
  }
  else {
    try {
      parsed = new URL(url, 'http://localhost')
    }
    catch {
      return {}
    }
  }

  const out: UtmParams = {}

  for (const key of UTM_PARAM_KEYS) {
    const raw = parsed.searchParams.get(key)?.trim()
    if (raw)
      out[key] = raw.slice(0, 255)
  }

  return out
}

function utcDayKey(date: Date | string = new Date()): string {
  const parsed = date instanceof Date ? date : new Date(date)
  const effective = Number.isFinite(parsed.getTime()) ? parsed : new Date()
  return effective.toISOString().slice(0, 10)
}

/**
 * Compute a privacy-preserving daily rotating visitor hash using HMAC-SHA256.
 *
 * - Zero cookies, zero cross-day tracking, zero reversible PII.
 * - Deterministic within a single UTC day for the same IP + User-Agent + salt.
 * - Rotates automatically on the next UTC day or whenever `dailySalt` rotates.
 */
export function dailyVisitorHash(
  ip: string,
  userAgent: string,
  dailySalt: string,
  date: Date | string = new Date(),
): string {
  if (!dailySalt || typeof dailySalt !== 'string')
    throw new Error('[analytics] dailyVisitorHash() requires a non-empty dailySalt')

  const day = utcDayKey(date)
  return createHmac('sha256', dailySalt)
    .update(`${day}|${ip.trim()}|${userAgent.trim()}`)
    .digest('hex')
}

/** Should this request count as a pageview? Pure, testable. */
// eslint-disable-next-line ts/no-empty-object-type
export function isPageviewRequest(method: HttpMethod | (string & {}), pathname: string, headers: Headers): boolean {
  if (method !== 'GET')
    return false
  if (ASSET_EXT.test(pathname))
    return false
  if (pathname.startsWith('/api/') || pathname.startsWith('/__') || pathname.startsWith('/_'))
    return false

  // Browsers navigating send Accept: text/html; fetch()/monitors mostly don't.
  const accept = headers.get('accept') ?? ''
  if (accept && !accept.includes('text/html') && !accept.includes('*/*'))
    return false

  const agent = (headers.get('user-agent') ?? '').toLowerCase()
  if (!agent)
    return false
  if (/bot|crawler|spider|preview|monitor|curl|wget|python-requests|headless/.test(agent))
    return false

  return true
}

export type AgentDevice = 'desktop' | 'mobile' | 'tablet'
export type AgentBrowser = 'edge' | 'opera' | 'firefox' | 'chrome' | 'safari' | 'other'

export interface AgentClassification {
  device: AgentDevice
  browser: AgentBrowser
}

/** Coarse classification - enough for the devices/browsers dashboards, nothing identifying. */
export function classifyAgent(userAgent: string): AgentClassification {
  const agent = userAgent.toLowerCase()

  const device: AgentDevice = /ipad|tablet|android(?!.*mobi)/.test(agent)
    ? 'tablet'
    : /mobi|iphone|android/.test(agent)
      ? 'mobile'
      : 'desktop'

  const browser: AgentBrowser = /\bedg(?:e|a|ios)?\//.test(agent)
    ? 'edge'
    : agent.includes('opr/') || agent.includes('opera')
      ? 'opera'
      : /firefox\/|fxios\//.test(agent)
        ? 'firefox'
        : agent.includes('chrome/') || agent.includes('crios/')
          ? 'chrome'
          : agent.includes('safari/')
            ? 'safari'
            : 'other'

  return { device, browser }
}

/** The referrer's host, or null for direct/self traffic. */
export function referrerHost(referrer: null, ownHost: string): null
export function referrerHost(referrer: string | null, ownHost: string): string | null

export function referrerHost(referrer: string | null, ownHost: string): string | null {
  if (!referrer)
    return null

  try {
    const host = new URL(referrer).host.toLowerCase()
    return host && host !== ownHost.toLowerCase() ? host : null
  }
  catch {
    return null
  }
}

export interface ClientIpResolutionOptions {
  /**
   * Trusted reverse proxy IP addresses, IPv4 CIDR ranges (e.g. `'10.0.0.0/8'`),
   * or predicate function. When provided, `X-Forwarded-For` is walked from
   * right to left and the rightmost untrusted hop is returned.
   */
  trustedProxies?: readonly string[] | ((ip: string) => boolean)
  /**
   * Number of trusted proxy hops appending to `X-Forwarded-For` (default 1,
   * meaning the rightmost entry is the peer observed by the edge proxy).
   */
  trustedProxyHops?: number
}

function parseIpv4Uint32(ip: string): number | null {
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

    value = (value * 256) + octet
  }

  return value >>> 0
}

function matchesTrustedProxyRule(ip: string, rule: string): boolean {
  const normalizedIp = ip.trim().toLowerCase()
  const normalizedRule = rule.trim().toLowerCase()
  if (!normalizedRule)
    return false
  if (normalizedRule === '*')
    return true
  if (!normalizedRule.includes('/'))
    return normalizedIp === normalizedRule

  const [network, prefixStr] = normalizedRule.split('/')
  if (!network || !prefixStr || !/^\d{1,2}$/.test(prefixStr))
    return false

  const prefix = Number(prefixStr)
  if (prefix < 0 || prefix > 32)
    return false

  const ipInt = parseIpv4Uint32(normalizedIp)
  const netInt = parseIpv4Uint32(network)
  if (ipInt === null || netInt === null)
    return false

  const mask = prefix === 0 ? 0 : ((0xFFFFFFFF << (32 - prefix)) >>> 0)
  return (ipInt & mask) === (netInt & mask)
}

const DEFAULT_PRIVATE_PROXY_RULES = [
  '127.0.0.0/8',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '::1',
]

/**
 * Extract the client IP from request headers using the rightmost untrusted hop
 * of `X-Forwarded-For` so clients cannot spoof their IP by prepending entries.
 */
export function resolveClientIpFromHeaders(
  headers: Headers,
  options: ClientIpResolutionOptions = {},
): string {
  const xff = headers.get('x-forwarded-for')

  if (xff) {
    const hops = xff.split(',').map(part => part.trim()).filter(Boolean)

    if (hops.length > 0) {
      if (options.trustedProxies) {
        const isTrusted = typeof options.trustedProxies === 'function'
          ? options.trustedProxies
          : (ip: string) => (options.trustedProxies as readonly string[]).some(rule => matchesTrustedProxyRule(ip, rule))

        for (let i = hops.length - 1; i >= 0; i--) {
          if (!isTrusted(hops[i]!))
            return hops[i]!
        }

        return hops[0]!
      }

      if (typeof options.trustedProxyHops === 'number' && Number.isInteger(options.trustedProxyHops) && options.trustedProxyHops >= 1) {
        return hops[Math.max(0, hops.length - options.trustedProxyHops)]!
      }
      // Default: walk right-to-left skipping private/loopback proxy hops so
      // attacker-spoofed leftmost entries cannot override the real client IP.
      for (let i = hops.length - 1; i >= 0; i--) {
        if (!DEFAULT_PRIVATE_PROXY_RULES.some(rule => matchesTrustedProxyRule(hops[i]!, rule)))
          return hops[i]!
      }

      return hops[hops.length - 1]!
    }
  }

  return headers.get('x-real-ip')?.trim() ?? ''
}

export interface RecordPageviewOptions extends ClientIpResolutionOptions {
  /** Optional daily rotating salt to compute a cookie-free `visitorHash`. */
  dailySalt?: string
  /** Optional client IP override (defaults to rightmost untrusted `x-forwarded-for` / `x-real-ip`). */
  ip?: string
  /** Injectable database client (defaults to `@stacksjs/database/runtime` `db`). */
  db?: typeof db
  /** Injectable clock for testing. */
  now?: Date
}

/**
 * Record one pageview. Fire-and-forget from the serving hot path - callers
 * do `void recordPageview(...)`; a failed insert loses one statistic, never
 * a page render.
 */
export async function recordPageview(req: Request, options: RecordPageviewOptions = {}): Promise<void> {
  try {
    const url = new URL(req.url)
    if (!isPageviewRequest(req.method, url.pathname, req.headers))
      return

    const agent = req.headers.get('user-agent') ?? ''
    const { device, browser } = classifyAgent(agent)
    const nowDate = options.now ?? new Date()
    const now = sqlDateTime(nowDate)
    // The site's own host. Behind rpx the URL carries the upstream address
    // rpx connects to and the site's host arrives on X-Forwarded-Host, so the
    // self-referral check has to use this too: against the upstream address,
    // every click between two of the site's pages was stored as a referral
    // from the site itself (stacksjs/stacks#3154).
    const rawForwardedHost = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim() ?? ''
    const validForwardedHost = /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(rawForwardedHost) ? rawForwardedHost : ''
    const host = (validForwardedHost || url.host).slice(0, 255)
    const path = url.pathname.slice(0, 2048)
    const rawReferrer = referrerHost(req.headers.get('referer'), host)
    const referrer = rawReferrer ? rawReferrer.slice(0, 255) : null
    const utm = extractUtmParams(url)

    let visitorHash: string | undefined

    if (options.dailySalt) {
      const clientIp = options.ip
        ?? resolveClientIpFromHeaders(req.headers, {
          trustedProxies: options.trustedProxies,
          trustedProxyHops: options.trustedProxyHops,
        })
      if (clientIp)
        visitorHash = dailyVisitorHash(clientIp, agent, options.dailySalt, nowDate)
    }

    const properties: Record<string, unknown> = {
      host,
      referrer,
      device,
      browser,
      ...utm,
      ...(visitorHash ? { visitorHash } : {}),
    }

    const targetDb = options.db ?? db
    await targetDb
      .insertInto('analytics_events')
      .values({
        name: 'pageview',
        category: 'web',
        path,
        properties: JSON.stringify(properties),
        created_at: now,
        updated_at: now,
      } as never)
      .execute()
  }
  catch {
    // Analytics must never take a page down.
  }
}

export type AnalyticsEventCategory =
  | 'web'
  | 'custom'
  | 'commerce'
  | 'auth'
  | 'billing'
  | 'engagement'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export type AnalyticsCurrencyCode =
  | 'USD'
  | 'EUR'
  | 'GBP'
  | 'JPY'
  | 'CAD'
  | 'AUD'
  | 'CHF'
  | 'CNY'
  | 'INR'
  | 'BRL'
  | 'MXN'
  | 'KRW'
  | 'SEK'
  | 'NOK'
  | 'DKK'
  | 'PLN'
  | 'SGD'
  | 'HKD'
  | 'NZD'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export interface TrackEventInput {
  /** Event name (e.g. `'signup'`, `'checkout_completed'`, `'download'`). */
  name: string
  /** Optional grouping category. Defaults to `'custom'`. */
  category?: AnalyticsEventCategory
  /** Arbitrary JSON-serializable event metadata. */
  properties?: Readonly<Record<string, unknown>>
  /** Page or request URL; path and UTM parameters are extracted automatically. */
  url?: string
  /** Optional referrer URL or host. */
  referrer?: string | null
  /** Optional daily rotating visitor hash (from `dailyVisitorHash()`). */
  visitorHash?: string
  /** Optional numeric value (only written when explicitly provided). */
  value?: number
  /** Optional 3-letter currency code (only written when explicitly provided). */
  currency?: AnalyticsCurrencyCode
  /** Optional event timestamp (defaults to `new Date()`). */
  timestamp?: Date | string
}

export interface TrackEventOptions {
  /** Injectable database client (defaults to `@stacksjs/database/runtime` `db`). */
  db?: typeof db
}

/**
 * Record a server-side custom analytics event in `analytics_events`.
 *
 * Extracts `path` and UTM attribution parameters from `url` (while stripping
 * non-UTM query parameters), merges custom `properties`, `referrer`, and
 * `visitorHash`, and never throws if the database write fails.
 */
export async function trackEvent(input: TrackEventInput, options: TrackEventOptions = {}): Promise<boolean> {
  try {
    const name = typeof input.name === 'string' ? input.name.trim().slice(0, 100) : ''
    if (!name)
      return false

    const category = (typeof input.category === 'string' && input.category.trim() ? input.category.trim() : 'custom').slice(0, 50)
    const eventDate = input.timestamp instanceof Date
      ? input.timestamp
      : input.timestamp
        ? new Date(input.timestamp)
        : new Date()
    const now = sqlDateTime(Number.isFinite(eventDate.getTime()) ? eventDate : new Date())

    let path: string | null = null
    let host: string | undefined
    let utm: UtmParams = {}

    if (input.url) {
      try {
        const parsed = new URL(input.url, 'http://localhost')
        path = parsed.pathname.slice(0, 2048)
        if (/^https?:\/\//i.test(input.url))
          host = parsed.host.slice(0, 255)
        utm = extractUtmParams(parsed)
      }
      catch {
        path = input.url.split('?')[0]?.slice(0, 2048) ?? null
      }
    }

    const source = input.referrer?.trim()
    const referrerUrl = source && /^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?$/i.test(source)
      ? `https://${source}`
      : source
    const referrer = referrerHost(referrerUrl ?? null, host ?? '')?.slice(0, 255)

    const properties: Record<string, unknown> = {
      ...(input.properties ?? {}),
      ...utm,
      ...(host ? { host } : {}),
      ...(referrer !== undefined && referrer !== null ? { referrer } : {}),
      ...(input.visitorHash ? { visitorHash: input.visitorHash } : {}),
    }

    const row: Record<string, unknown> = {
      name,
      category,
      path,
      properties: JSON.stringify(properties),
      created_at: now,
      updated_at: now,
    }
    if (typeof input.value === 'number' && Number.isFinite(input.value))
      row.value = input.value
    if (typeof input.currency === 'string' && input.currency.trim())
      row.currency = input.currency.trim().slice(0, 3).toUpperCase()

    const targetDb = options.db ?? db
    await targetDb
      .insertInto('analytics_events')
      .values(row as never)
      .execute()

    return true
  }
  catch {
    return false
  }
}
