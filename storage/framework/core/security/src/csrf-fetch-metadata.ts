/**
 * Fetch-Metadata (`Sec-Fetch-Site`) + `Origin` / `Referer` Same-Origin CSRF Guard.
 *
 * Protects cookie-backed mutating endpoints even on server-rendered forms without
 * JS CSRF tokens: rejects `cross-site` browser fetches, rejects cookie-bearing
 * browser requests missing both `Origin` and `Referer`, and allows explicit
 * non-cookie Bearer API clients.
 */

export interface SameOriginCheckOptions {
  allowedOrigins?: readonly string[]
  allowNonCookieApiClients?: boolean
  allowBearerWithCookie?: boolean
  allowWwwSibling?: boolean
}

export type SameOriginFailureReason =
  | `cross_site_fetch_metadata:${string}`
  | 'null_origin'
  | 'invalid_origin'
  | 'missing_allowed_origins'
  | 'origin_mismatch'
  | 'invalid_referer'
  | 'referer_mismatch'
  | 'missing_origin_with_cookie'
  | 'missing_origin_non_cookie_disallowed'

export type SameOriginCheckResult =
  | { allowed: true, reason?: undefined }
  | { allowed: false, reason: SameOriginFailureReason }

function normalizeOrigin(raw: string): string | null {
  try {
    return new URL(raw.trim()).origin.toLowerCase()
  }
  catch {
    return null
  }
}

function addWithOptionalWwwSibling(set: Set<string>, rawOrigin: string, allowWwwSibling: boolean): void {
  const norm = normalizeOrigin(rawOrigin)
  if (!norm) return

  set.add(norm)
  if (!allowWwwSibling) return

  try {
    const u = new URL(norm)
    const host = u.hostname.toLowerCase()
    const labels = host.split('.')
    // Restrict www. sibling equivalence strictly to apex domains (2 labels) or www.<apex> (3 labels).
    let siblingHost = ''

    if (host.startsWith('www.') && labels.length === 3) {
      siblingHost = host.slice(4)
    }
    else if (!host.startsWith('www.') && labels.length === 2) {
      siblingHost = `www.${host}`
    }

    if (siblingHost && siblingHost !== host && siblingHost.includes('.')) {
      u.hostname = siblingHost
      set.add(u.origin.toLowerCase())
    }
  }
  catch {}
}

function readHeader(headers: Headers | Readonly<Record<string, string | undefined>> | null | undefined, name: string): string {
  if (!headers)
    return ''
  if (typeof (headers as Headers).get === 'function')
    return ((headers as Headers).get(name) ?? '').trim()

  const rec = headers as Readonly<Record<string, string | undefined>>
  const key = Object.keys(rec).find(k => k.toLowerCase() === name.toLowerCase())
  return key ? String(rec[key] ?? '').trim() : ''
}

export function verifySameOriginRequest(
  request: { headers?: Headers | Readonly<Record<string, string | undefined>> | null, url?: string },
  options: SameOriginCheckOptions = {},
): SameOriginCheckResult {
  const secFetchSite = readHeader(request.headers, 'sec-fetch-site').toLowerCase()
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none')
    return { allowed: false, reason: `cross_site_fetch_metadata:${secFetchSite}` }

  const origin = readHeader(request.headers, 'origin')
  const referer = readHeader(request.headers, 'referer')
  const cookie = readHeader(request.headers, 'cookie')
  const auth = readHeader(request.headers, 'authorization')
  const allowWww = Boolean(options.allowWwwSibling)

  const allowedSet = new Set<string>()

  for (const o of (options.allowedOrigins ?? [])) {
    addWithOptionalWwwSibling(allowedSet, o, allowWww)
  }

  if (request.url) {
    addWithOptionalWwwSibling(allowedSet, request.url, allowWww)
  }

  // Cookie-bearing requests are always CSRF-relevant unless caller explicitly opts into allowBearerWithCookie.
  const isCookieBacked = Boolean(cookie) && !(options.allowBearerWithCookie === true && /^bearer\s+\S+/i.test(auth))

  if (origin) {
    if (origin.toLowerCase() === 'null')
      return { allowed: false, reason: 'null_origin' }

    const norm = normalizeOrigin(origin)
    if (!norm)
      return { allowed: false, reason: 'invalid_origin' }
    if (allowedSet.size === 0)
      return { allowed: false, reason: 'missing_allowed_origins' }
    if (!allowedSet.has(norm))
      return { allowed: false, reason: 'origin_mismatch' }

    return { allowed: true }
  }

  if (referer) {
    const refOrigin = normalizeOrigin(referer)
    if (!refOrigin)
      return { allowed: false, reason: 'invalid_referer' }
    if (allowedSet.size === 0)
      return { allowed: false, reason: 'missing_allowed_origins' }
    if (!allowedSet.has(refOrigin))
      return { allowed: false, reason: 'referer_mismatch' }

    return { allowed: true }
  }

  if (isCookieBacked)
    return { allowed: false, reason: 'missing_origin_with_cookie' }

  if (options.allowNonCookieApiClients === false)
    return { allowed: false, reason: 'missing_origin_non_cookie_disallowed' }

  return { allowed: true }
}
