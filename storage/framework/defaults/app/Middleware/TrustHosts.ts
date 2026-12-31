import { config } from '@stacksjs/config'
import { HttpError } from '@stacksjs/error-handling'
import { Middleware } from '@stacksjs/router'

export type TrustedHostPattern = string | RegExp

export interface TrustHostsOptions {
  /** Allowed host patterns (exact host, `*.example.com`, or RegExp). */
  hosts?: readonly TrustedHostPattern[]
  /** Always allow loopback hosts (`localhost`, `127.0.0.1`, `[::1]`). Defaults to true in non-production. */
  allowLocalhost?: boolean
}

const LOCALHOST_PATTERNS: readonly string[] = ['localhost', '*.localhost', '127.0.0.1', '::1']

function extractHostname(rawHost: string): string | null {
  const trimmed = rawHost.trim().toLowerCase()
  if (!trimmed || /[\s/\\@#?]/.test(trimmed))
    return null

  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']')
    if (closeIdx === -1)
      return null

    const remainder = trimmed.slice(closeIdx + 1)
    if (remainder && !/^:\d{1,5}$/.test(remainder))
      return null

    return trimmed.slice(1, closeIdx)
  }

  const colonIdx = trimmed.indexOf(':')

  if (colonIdx !== -1) {
    const port = trimmed.slice(colonIdx + 1)
    if (!/^\d{1,5}$/.test(port))
      return null

    return trimmed.slice(0, colonIdx)
  }

  return trimmed
}

function matchesPattern(hostname: string, pattern: TrustedHostPattern): boolean {
  if (pattern instanceof RegExp)
    return pattern.test(hostname)

  const normalized = pattern.trim().toLowerCase()
  if (!normalized)
    return false

  if (normalized === '*')
    return true

  // Regex literal string form `/.../`
  if (normalized.length > 2 && normalized.startsWith('/') && normalized.endsWith('/')) {
    try {
      return new RegExp(normalized.slice(1, -1), 'i').test(hostname)
    }
    catch {
      return false
    }
  }

  // Wildcard subdomain: `*.example.com` matches `sub.example.com` and `a.b.example.com`
  if (normalized.startsWith('*.')) {
    const suffix = normalized.slice(1) // `.example.com`
    return hostname.length > suffix.length && hostname.endsWith(suffix)
  }

  // Strip port if someone configured `example.com:3000`
  const patternHost = extractHostname(normalized) ?? normalized
  return hostname === patternHost
}

/**
 * Resolve trusted host patterns from explicit options, `config.security.trustedHosts`,
 * and `config.app.url`.
 */
export function resolveTrustedHostPatterns(options: TrustHostsOptions = {}): TrustedHostPattern[] {
  const patterns: TrustedHostPattern[] = []

  if (options.hosts && options.hosts.length > 0) {
    patterns.push(...options.hosts)
  }
  else {
    const configured = (config.security as { trustedHosts?: TrustedHostPattern[] } | undefined)?.trustedHosts

    if (Array.isArray(configured) && configured.length > 0) {
      patterns.push(...configured)
    }
    else {
      const appUrl = (config.app?.url || process.env.APP_URL || '').trim()

      if (appUrl) {
        try {
          const withScheme = /^https?:\/\//i.test(appUrl) ? appUrl : `https://${appUrl}`
          const parsed = new URL(withScheme)

          if (parsed.hostname) {
            patterns.push(parsed.hostname)
            patterns.push(`*.${parsed.hostname}`)
          }
        }
        catch {
          // Ignore malformed APP_URL
        }
      }
    }
  }

  const isProd = ['production', 'prod', 'live'].includes((process.env.APP_ENV || config.app?.env || '').toLowerCase())
  const allowLocal = options.allowLocalhost ?? !isProd
  if (allowLocal)
    patterns.push(...LOCALHOST_PATTERNS)

  return patterns
}

/**
 * Check whether an incoming `Host` header value matches any trusted pattern.
 */
export function isTrustedHost(
  hostHeader: string | null | undefined,
  patterns: readonly TrustedHostPattern[],
): boolean {
  if (!hostHeader)
    return false

  const hostname = extractHostname(hostHeader)
  if (!hostname)
    return false

  return patterns.some(pattern => matchesPattern(hostname, pattern))
}

export function createTrustHostsMiddleware(options: TrustHostsOptions = {}) {
  return async <TRequest extends Request>(
    request: TRequest,
    next: (req: TRequest) => Promise<Response> | Response,
  ): Promise<Response> => {
    const patterns = resolveTrustedHostPatterns(options)

    if (patterns.length === 0) {
      const isProd = ['production', 'prod', 'live'].includes((process.env.APP_ENV || config.app?.env || '').toLowerCase())
      if (isProd) {
        return Response.json(
          { error: 'Trusted hosts are not configured.' },
          { status: 400, headers: { 'Cache-Control': 'no-store' } },
        )
      }

      return await next(request)
    }

    const hostHeader = request.headers.get('host') ?? (() => {
      try {
        return new URL(request.url).host
      }
      catch {
        return null
      }
    })()

    if (!isTrustedHost(hostHeader, patterns)) {
      return Response.json(
        { error: 'Untrusted Host header.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } },
      )
    }

    return await next(request)
  }
}

/**
 * Trust Hosts Middleware (`trust.hosts`)
 *
 * Validates the incoming `Host` header against configured trusted host patterns
 * (`config.security.trustedHosts` / `config.app.url`) to prevent Host Header Injection.
 */
export default new Middleware({
  name: 'trust.hosts',
  priority: 0,

  handle(request) {
    const param = request._middlewareParams?.['trust.hosts']
    const paramHosts = param
      ? param.split(',').map(item => item.trim()).filter(Boolean)
      : undefined

    const patterns = resolveTrustedHostPatterns(paramHosts ? { hosts: paramHosts } : {})

    if (patterns.length === 0) {
      const isProd = ['production', 'prod', 'live'].includes((process.env.APP_ENV || config.app?.env || '').toLowerCase())
      if (isProd)
        throw new HttpError(400, 'Trusted hosts are not configured.')

      return
    }

    const hostHeader = request.headers.get('host') ?? (() => {
      try {
        return new URL(request.url).host
      }
      catch {
        return null
      }
    })()

    if (!isTrustedHost(hostHeader, patterns)) {
      throw new HttpError(400, 'Untrusted Host header.')
    }
  },
})
