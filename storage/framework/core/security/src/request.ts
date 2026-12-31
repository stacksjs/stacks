import process from 'node:process'
import { config } from '@stacksjs/config/core-runtime'

export interface HeaderReadable {
  headers?: {
    get?: (name: string) => string | null | undefined
  }
  ip?: string | null
  method?: string
}

export interface SameOriginOptions {
  /**
   * Explicit allowed origins or hostnames (e.g. `['https://app.example.com']`).
   * When omitted, hosts are derived from `config.app.url`, `APP_URL`, and `APP_DOMAIN`.
   */
  allowedOrigins?: readonly string[]
  /**
   * Accept the `www.` apex sibling for every configured host (default `true`),
   * because apex redirects happen after CORS preflight and browsers can send
   * either `www.example.com` or `example.com`.
   */
  allowWwwSibling?: boolean
  /**
   * Allow requests that carry no `Origin` header (default `true`, matching
   * same-origin GETs, server-to-server calls, and CLI requests).
   */
  allowMissingOrigin?: boolean
}

export interface SameOriginRequestOptions extends SameOriginOptions {
  /**
   * Require at least one browser same-origin signal (`Origin`, `Referer`, or
   * `Sec-Fetch-Site: same-origin`) on cookie-authenticated state-changing
   * requests that do not carry an `Authorization: Bearer` header. Default `true`.
   */
  failClosedCookieMutations?: boolean
}

export interface SafeExternalUrlOptions {
  /** Allow `mailto:` links in addition to `https:`. Default `false`. */
  allowMailto?: boolean
  /** Allow `http:` only for loopback hosts (`localhost`, `127.0.0.1`, `[::1]`). Default `false`. */
  allowLoopbackHttp?: boolean
}

export interface ClientIpOptions {
  /**
   * Number of trusted reverse-proxy / load-balancer hops in front of the app.
   * `X-Forwarded-For` is built left-to-right (`client, proxy1, proxy2`), so
   * counting from the right (`length - trustedProxyHops`) prevents clients from
   * spoofing their IP by prepending forged entries.
   *
   * Set to `0` if the app is exposed directly (ignores `X-Forwarded-For`).
   * Defaults to `TRUSTED_PROXY_HOPS` env var, else `1`.
   */
  trustedProxyHops?: number
  /**
   * When `true` (and `trustedProxyHops > 0`), prefer `CF-Connecting-IP` from
   * Cloudflare before walking `X-Forwarded-For`. Default `false`.
   */
  trustCloudflare?: boolean
  /**
   * Whether to fall back to `X-Real-IP`. Set to `false` when directly exposed
   * without a trusted reverse proxy so clients cannot spoof their IP.
   * Default `true` for backward compatibility.
   */
  trustRealIpHeader?: boolean
}

function parseHost(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed)
    return null

  try {
    return new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`).host.toLowerCase()
  }
  catch {
    return null
  }
}

/**
 * Resolve the set of hosts this application answers to from explicit options
 * or runtime configuration (`APP_URL` / `APP_DOMAIN` / `config.app.url`).
 *
 * Evaluated per call rather than memoized at import time so async config
 * overrides and test env changes always take effect.
 */
export function allowedAppHosts(options: SameOriginOptions = {}): Set<string> {
  const hosts = new Set<string>()
  const sources = options.allowedOrigins
    ?? [
      process.env.APP_URL,
      process.env.APP_DOMAIN,
      (config.app as { url?: string, domain?: string } | undefined)?.url,
      (config.app as { url?: string, domain?: string } | undefined)?.domain,
    ]

  for (const raw of sources) {
    if (typeof raw !== 'string')
      continue

    const host = parseHost(raw)
    if (host)
      hosts.add(host)
  }

  if (options.allowWwwSibling !== false) {
    for (const host of [...hosts])
      hosts.add(host.startsWith('www.') ? host.slice(4) : `www.${host}`)
  }

  return hosts
}

/**
 * Verify that a request's `Origin` header matches this application's configured
 * host(s), rather than trusting the `Host` header (which a local reverse proxy
 * like `rpx` rewrites to `localhost:<port>`).
 */
export function sameOrigin(request: HeaderReadable | Headers, options: SameOriginOptions = {}): boolean {
  const origin = request instanceof Headers
    ? request.get('origin')
    : request.headers?.get?.('origin')

  if (!origin)
    return options.allowMissingOrigin !== false

  let originHost: string

  try {
    originHost = new URL(origin).host.toLowerCase()
  }
  catch {
    return false
  }

  return allowedAppHosts(options).has(originHost)
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

function readRequestHeader(request: HeaderReadable | Headers, name: string): string | null {
  const value = request instanceof Headers
    ? request.get(name)
    : request.headers?.get?.(name)
  return value == null ? null : String(value)
}

/**
 * Full Fetch-Metadata + Origin + Referer same-origin CSRF guard.
 *
 * Unlike checking `Host`, this validates against configured application hosts
 * (`allowedAppHosts()`), rejects cross-site/same-site `Sec-Fetch-Site` headers,
 * rejects `Origin: null`, validates `Referer` when `Origin` is absent, and
 * fails closed on cookie-bearing state-changing requests (without Bearer auth)
 * that omit browser origin signals or send `Sec-Fetch-Site: none`.
 */
export function sameOriginRequest(request: HeaderReadable | Headers, options: SameOriginRequestOptions = {}): boolean {
  const fetchSite = readRequestHeader(request, 'sec-fetch-site')?.trim().toLowerCase() ?? ''
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none')
    return false

  const hosts = allowedAppHosts(options)
  const origin = readRequestHeader(request, 'origin')?.trim()

  if (origin) {
    if (origin === 'null')
      return false

    try {
      return hosts.has(new URL(origin).host.toLowerCase())
    }
    catch {
      return false
    }
  }

  const referer = readRequestHeader(request, 'referer')?.trim()

  if (referer) {
    try {
      return hosts.has(new URL(referer).host.toLowerCase())
    }
    catch {
      return false
    }
  }

  if (options.allowMissingOrigin === false)
    return false

  const method = request instanceof Headers ? 'POST' : String(request.method ?? 'POST').toUpperCase()
  const isStateChanging = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'
  const hasCookie = Boolean(readRequestHeader(request, 'cookie')?.trim())
  const hasBearer = /^bearer\s+\S+/i.test(readRequestHeader(request, 'authorization')?.trim() ?? '')

  if (options.failClosedCookieMutations !== false && isStateChanging && hasCookie && !hasBearer && fetchSite !== 'same-origin')
    return false

  return true
}

/**
 * Verify that a URL is safe to pass to `shell.openExternal`, browser redirects,
 * or native deep-link handlers. Enforces `https:` by default (with opt-in
 * `mailto:` or loopback `http:`) and rejects `javascript:`, `file:`, `smb:`,
 * `ssh:`, embedded credentials, and control characters.
 */
export function isSafeExternalUrl(raw: unknown, options: SafeExternalUrlOptions = {}): boolean {
  if (typeof raw !== 'string')
    return false
  // Reject control characters (including trailing CR/LF) before trimming.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(raw))
    return false

  const trimmed = raw.trim()
  if (!trimmed)
    return false

  let parsed: URL

  try {
    parsed = new URL(trimmed)
  }
  catch {
    return false
  }

  if (parsed.protocol === 'https:')
    return !parsed.username && !parsed.password

  if (parsed.protocol === 'http:' && options.allowLoopbackHttp === true)
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) && !parsed.username && !parsed.password

  if (parsed.protocol === 'mailto:' && options.allowMailto === true)
    return parsed.pathname.includes('@')

  return false
}

/**
 * Resolve the caller's client IP for rate-limiting and audit logging without
 * trusting spoofable leftmost `X-Forwarded-For` entries.
 */
export function clientIp(request: HeaderReadable, options: ClientIpOptions = {}): string {
  const rawHops = options.trustedProxyHops ?? Number(process.env.TRUSTED_PROXY_HOPS ?? 1)
  const trustedProxyHops = Number.isFinite(rawHops) ? Math.max(0, Math.floor(rawHops)) : 1

  const realIp = options.trustRealIpHeader !== false
    ? request.headers?.get?.('x-real-ip')?.trim()
    : undefined
  const direct = realIp
    || (typeof request.ip === 'string' && request.ip.trim())
    || 'unknown'

  if (trustedProxyHops === 0)
    return direct

  if (options.trustCloudflare) {
    const cfIp = request.headers?.get?.('cf-connecting-ip')?.trim()
    if (cfIp)
      return cfIp
  }

  const xff = request.headers?.get?.('x-forwarded-for')

  if (xff) {
    const hops = String(xff)
      .split(',')
      .map(part => part.trim())
      .filter(Boolean)

    if (hops.length > 0) {
      const idx = hops.length - trustedProxyHops
      return hops[idx >= 0 ? idx : 0]!
    }
  }

  return direct
}
