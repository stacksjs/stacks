import { lookup as dnsLookup } from 'node:dns/promises'
import { fetchPublicUrl } from './outbound'
import { validateOutboundSsrfUrl } from './ssrf-dns-guard'

export interface RedirectValidationResult {
  safe: boolean
  resolvedUrl?: string
  reason?: string
}

async function checkUrlWithDns(
  rawUrl: string,
  options: { allowHttp?: boolean, resolveHost?: (host: string) => Promise<string[]> },
): Promise<{ safe: boolean, reason?: string }> {
  let u: URL
  try {
    u = new URL(rawUrl)
  }
  catch {
    return { safe: false, reason: 'invalid_url' }
  }
  if (!options.allowHttp && u.protocol !== 'https:') {
    return { safe: false, reason: `https_required:${u.protocol}` }
  }

  const staticCheck = validateOutboundSsrfUrl(rawUrl, [])
  if (!staticCheck.allowed) {
    return { safe: false, reason: staticCheck.reason ?? 'ssrf_blocked' }
  }

  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '')
  let ips: string[] = []
  try {
    ips = options.resolveHost
      ? await options.resolveHost(host)
      : (await dnsLookup(host, { all: true })).map(r => r.address)
  }
  catch {
    return { safe: false, reason: 'dns_resolution_failed' }
  }
  if (!Array.isArray(ips) || ips.length === 0) {
    return { safe: false, reason: 'dns_no_records' }
  }
  const dnsCheck = validateOutboundSsrfUrl(rawUrl, ips)
  if (!dnsCheck.allowed) {
    return { safe: false, reason: dnsCheck.reason ?? 'ssrf_dns_blocked' }
  }
  return { safe: true }
}

export async function validateRedirectHop(
  currentUrl: string,
  locationHeader: string,
  options: { allowHttp?: boolean, resolveHost?: (host: string) => Promise<string[]> } = {},
): Promise<RedirectValidationResult> {
  let targetUrl: string

  try {
    targetUrl = new URL(locationHeader, currentUrl).toString()
  }
  catch {
    return { safe: false, reason: 'malformed_redirect_location' }
  }

  const check = await checkUrlWithDns(targetUrl, options)
  if (!check.safe) {
    return { safe: false, resolvedUrl: targetUrl, reason: check.reason ?? 'ssrf_redirect_blocked' }
  }

  return { safe: true, resolvedUrl: targetUrl }
}

/**
 * Performs an outbound HTTP fetch with `redirect: 'manual'` and validates every
 * 3xx redirect hop against private, loopback, CGNAT, and cloud IMDS networks.
 */
export async function safeGuardedFetch(
  initialUrl: string,
  init: RequestInit = {},
  options: {
    maxRedirects?: number
    allowHttp?: boolean
    resolveHost?: (host: string) => Promise<string[]>
    fetchImpl?: typeof fetch
  } = {},
): Promise<Response> {
  const maxRedirects = Math.max(0, Math.min(10, options.maxRedirects ?? 5))
  // Delegate production transport to the DNS-pinned TLS SNI client in outbound.ts
  // so 0-TTL DNS rebinding cannot substitute a private IP between check and connect.
  if (!options.fetchImpl) {
    return await fetchPublicUrl(initialUrl, init, {
      allowHttp: options.allowHttp,
      maxRedirects,
      resolve: options.resolveHost,
    })
  }

  const fetcher = options.fetchImpl
  let currentUrl = initialUrl

  const firstCheck = await checkUrlWithDns(currentUrl, options)
  if (!firstCheck.safe) {
    throw new Error(`SSRF blocked initial URL: ${firstCheck.reason ?? 'blocked'}`)
  }

  let currentInit: RequestInit = { ...init, redirect: 'manual' }

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetcher(currentUrl, { ...currentInit, redirect: 'manual' })

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location) return res

      await res.body?.cancel().catch(() => {})

      if (hop === maxRedirects) {
        throw new Error(`SSRF fetch exceeded maxRedirects (${maxRedirects})`)
      }

      const hopCheck = await validateRedirectHop(currentUrl, location, options)
      if (!hopCheck.safe || !hopCheck.resolvedUrl) {
        throw new Error(`SSRF blocked redirect hop: ${hopCheck.reason ?? 'blocked'}`)
      }

      const prevOrigin = new URL(currentUrl).origin
      const nextOrigin = new URL(hopCheck.resolvedUrl).origin
      const nextHeaders = new Headers(currentInit.headers)

      if (prevOrigin !== nextOrigin) {
        nextHeaders.delete('authorization')
        nextHeaders.delete('cookie')
        nextHeaders.delete('proxy-authorization')
      }

      const method = (currentInit.method ?? 'GET').toUpperCase()
      const rewriteToGet = (res.status === 303 && method !== 'GET' && method !== 'HEAD') || ((res.status === 301 || res.status === 302) && method === 'POST')

      if (rewriteToGet) {
        nextHeaders.delete('content-length')
        nextHeaders.delete('content-type')
        currentInit = { ...currentInit, method: 'GET', body: undefined, headers: nextHeaders, redirect: 'manual' }
      }
      else {
        currentInit = { ...currentInit, headers: nextHeaders, redirect: 'manual' }
      }

      currentUrl = hopCheck.resolvedUrl
      continue
    }

    return res
  }

  throw new Error('SSRF guarded fetch exhausted redirects')
}
