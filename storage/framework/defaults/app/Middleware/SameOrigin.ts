import { HttpError } from '@stacksjs/error-handling/http-error'
import { Middleware, parseBearerToken } from '@stacksjs/router/middleware'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'] as const)

export type SameOriginDecision
  = | { readonly allowed: true, readonly reason: 'safe-method' | 'bearer-auth' | 'same-origin' | 'no-browser-origin' }
    | { readonly allowed: false, readonly reason: 'cross-site-fetch-metadata' | 'null-origin' | 'origin-mismatch' | 'referer-mismatch' | 'malformed-origin' | 'missing-origin' }

function normalizeHost(raw: string): string {
  const lower = raw.trim().toLowerCase()

  if (lower.startsWith('[')) {
    const close = lower.indexOf(']')

    if (close !== -1) {
      const host = lower.slice(0, close + 1)
      const port = lower.slice(close + 1)
      if (port === ':80' || port === ':443' || port === '')
        return host

      return `${host}${port}`
    }
  }

  const idx = lower.lastIndexOf(':')

  if (idx > 0) {
    const port = lower.slice(idx + 1)
    if (port === '80' || port === '443')
      return lower.slice(0, idx)
  }

  return lower
}

function normalizedOrigin(url: URL): string {
  return `${url.protocol}//${normalizeHost(url.host)}`
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '')
  return host === 'localhost'
    || host.endsWith('.localhost')
    || host === '127.0.0.1'
    || host === '0.0.0.0'
    || host === '::1'
}

function isProductionEnv(): boolean {
  const env = (process.env.APP_ENV ?? '').trim().toLowerCase()
  return ['production', 'prod', 'live', 'staging', 'stage'].includes(env)
}

function parseConfiguredOrigin(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed)
    return null

  const candidate = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `${isLoopbackHost(trimmed.split('/')[0]!.split(':')[0]!) ? 'http' : 'https'}://${trimmed}`

  try {
    const parsed = new URL(candidate)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      return normalizedOrigin(parsed)
  }
  catch {
    // Ignore malformed env URLs
  }

  return null
}

function trustedConfiguredOrigins(): { origins: Set<string>, httpsHosts: Set<string> } {
  const origins = new Set<string>()
  const httpsHosts = new Set<string>()

  for (const raw of [process.env.APP_URL, process.env.FRONTEND_APP_URL, process.env.APP_DOMAIN]) {
    if (!raw)
      continue

    const origin = parseConfiguredOrigin(raw)
    if (!origin)
      continue

    origins.add(origin)

    try {
      const parsed = new URL(origin)
      if (parsed.protocol === 'https:')
        httpsHosts.add(normalizeHost(parsed.host))

      if (!isLoopbackHost(parsed.hostname)) {
        const alt = new URL(parsed.toString())
        alt.hostname = parsed.hostname.startsWith('www.') ? parsed.hostname.slice(4) : `www.${parsed.hostname}`
        const altOrigin = normalizedOrigin(alt)
        origins.add(altOrigin)
        if (alt.protocol === 'https:')
          httpsHosts.add(normalizeHost(alt.host))
      }
    }
    catch {
      // Already parsed by parseConfiguredOrigin
    }
  }

  return { origins, httpsHosts }
}

function requestAllowedOrigins(request: Request): ReadonlySet<string> {
  const { origins: configured, httpsHosts } = trustedConfiguredOrigins()
  const allowed = new Set<string>(configured)
  // Behind a TLS-terminating proxy in production, request.url and Host can be
  // loopback HTTP or untrusted; trust only explicitly configured origins.
  if (isProductionEnv() && configured.size > 0)
    return allowed

  let requestProtocol: 'http:' | 'https:' = 'https:'

  try {
    const url = new URL(request.url)

    if (url.protocol === 'http:' || url.protocol === 'https:') {
      requestProtocol = url.protocol
      const host = normalizeHost(url.host)
      // Never downgrade an explicitly configured HTTPS host to HTTP.
      if (!(url.protocol === 'http:' && httpsHosts.has(host)))
        allowed.add(normalizedOrigin(url))
    }
  }
  catch {
    // Request URL may be relative in unit harnesses
  }

  const hostHeader = request.headers.get('host')

  if (hostHeader) {
    const normalizedHost = normalizeHost(hostHeader)
    if (!(requestProtocol === 'http:' && httpsHosts.has(normalizedHost)))
      allowed.add(`${requestProtocol}//${normalizedHost}`)
  }

  return allowed
}

/**
 * Verify that a browser state-changing request originated from the same origin
 * using Fetch Metadata (`Sec-Fetch-Site`) and `Origin` / `Referer` checks.
 *
 * Designed for progressive-enhancement HTML forms (such as storefront cart &
 * checkout) that intentionally opt out of JS-minted CSRF tokens while still
 * needing defense against cross-site form POSTs carrying HttpOnly cookies.
 */
export function evaluateSameOriginRequest(request: Request): SameOriginDecision {
  const method = request.method.toUpperCase()
  if (SAFE_METHODS.has(method as 'GET' | 'HEAD' | 'OPTIONS'))
    return { allowed: true, reason: 'safe-method' }

  const authHeader = request.headers.get('authorization')
  if (parseBearerToken(authHeader))
    return { allowed: true, reason: 'bearer-auth' }

  const fetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase()
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none')
    return { allowed: false, reason: 'cross-site-fetch-metadata' }

  const allowedOrigins = requestAllowedOrigins(request)

  const originHeader = request.headers.get('origin')?.trim()

  if (originHeader !== undefined) {
    if (originHeader === '' || originHeader.toLowerCase() === 'null')
      return { allowed: false, reason: 'null-origin' }

    let parsedOrigin: URL

    try {
      parsedOrigin = new URL(originHeader)
    }
    catch {
      return { allowed: false, reason: 'malformed-origin' }
    }

    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:')
      return { allowed: false, reason: 'malformed-origin' }
    if (!allowedOrigins.has(normalizedOrigin(parsedOrigin)))
      return { allowed: false, reason: 'origin-mismatch' }

    return { allowed: true, reason: 'same-origin' }
  }

  const refererHeader = request.headers.get('referer')?.trim()

  if (refererHeader) {
    let parsedReferer: URL

    try {
      parsedReferer = new URL(refererHeader)
    }
    catch {
      return { allowed: false, reason: 'referer-mismatch' }
    }

    if (parsedReferer.protocol !== 'http:' && parsedReferer.protocol !== 'https:')
      return { allowed: false, reason: 'referer-mismatch' }
    if (!allowedOrigins.has(normalizedOrigin(parsedReferer)))
      return { allowed: false, reason: 'referer-mismatch' }

    return { allowed: true, reason: 'same-origin' }
  }

  if (!fetchSite && request.headers.get('cookie')?.trim())
    return { allowed: false, reason: 'missing-origin' }

  return { allowed: true, reason: 'no-browser-origin' }
}

export default new Middleware({
  name: 'SameOrigin',
  priority: 1,

  handle(request) {
    const decision = evaluateSameOriginRequest(request as unknown as Request)
    if (!decision.allowed)
      throw new HttpError(403, `Cross-site request blocked (${decision.reason}).`)
  },
})
