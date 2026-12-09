import process from 'node:process'
import { config } from '@stacksjs/config'

export interface HeaderReadable {
  headers?: {
    get?: (name: string) => string | null | undefined
  }
  ip?: string | null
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

/**
 * Resolve the caller's client IP for rate-limiting and audit logging without
 * trusting spoofable leftmost `X-Forwarded-For` entries.
 */
export function clientIp(request: HeaderReadable, options: ClientIpOptions = {}): string {
  const rawHops = options.trustedProxyHops ?? Number(process.env.TRUSTED_PROXY_HOPS ?? 1)
  const trustedProxyHops = Number.isFinite(rawHops) ? Math.max(0, Math.floor(rawHops)) : 1

  const direct = request.headers?.get?.('x-real-ip')?.trim()
    || (typeof request.ip === 'string' && request.ip.trim())
    || 'unknown'

  if (trustedProxyHops === 0)
    return direct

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
