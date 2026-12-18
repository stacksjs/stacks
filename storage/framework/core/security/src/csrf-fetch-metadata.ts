/**
 * Fetch-Metadata (`Sec-Fetch-Site`) + `Origin` / `Referer` Same-Origin CSRF Guard.
 *
 * Protects cookie-backed mutating endpoints even on server-rendered forms without
 * JS CSRF tokens: rejects `cross-site` browser fetches, rejects cookie-bearing
 * browser requests missing both `Origin` and `Referer`, and allows explicit
 * non-cookie Bearer API clients.
 */

export interface SameOriginCheckOptions {
  allowedOrigins?: string[]
  allowNonCookieApiClients?: boolean
}

export interface SameOriginCheckResult {
  allowed: boolean
  reason?: string
}

function readHeader(headers: Headers | Record<string, string | undefined> | null | undefined, name: string): string {
  if (!headers)
    return ''
  if (typeof (headers as Headers).get === 'function')
    return ((headers as Headers).get(name) ?? '').trim()
  const rec = headers as Record<string, string | undefined>
  const key = Object.keys(rec).find(k => k.toLowerCase() === name.toLowerCase())
  return key ? String(rec[key] ?? '').trim() : ''
}

export function verifySameOriginRequest(
  request: { headers?: Headers | Record<string, string | undefined> | null, url?: string },
  options: SameOriginCheckOptions = {},
): SameOriginCheckResult {
  const secFetchSite = readHeader(request.headers, 'sec-fetch-site').toLowerCase()
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none')
    return { allowed: false, reason: `cross_site_fetch_metadata:${secFetchSite}` }

  const origin = readHeader(request.headers, 'origin')
  const referer = readHeader(request.headers, 'referer')
  const cookie = readHeader(request.headers, 'cookie')
  const auth = readHeader(request.headers, 'authorization')

  const allowedSet = new Set<string>(
    (options.allowedOrigins ?? [])
      .map(o => o.trim().replace(/\/+$/, '').toLowerCase())
      .filter(Boolean),
  )
  if (request.url) {
    try {
      allowedSet.add(new URL(request.url).origin.toLowerCase())
    }
    catch {}
  }

  const isCookieBacked = Boolean(cookie) && !(options.allowNonCookieApiClients !== false && /^bearer\s+/i.test(auth))

  if (origin) {
    if (origin.toLowerCase() === 'null')
      return { allowed: false, reason: 'null_origin' }
    if (allowedSet.size === 0 && isCookieBacked)
      return { allowed: false, reason: 'missing_allowed_origins' }
    const norm = origin.replace(/\/+$/, '').toLowerCase()
    if (allowedSet.size > 0 && !allowedSet.has(norm))
      return { allowed: false, reason: 'origin_mismatch' }
    return { allowed: true }
  }

  if (referer) {
    try {
      const refOrigin = new URL(referer).origin.toLowerCase()
      if (allowedSet.size === 0 && isCookieBacked)
        return { allowed: false, reason: 'missing_allowed_origins' }
      if (allowedSet.size > 0 && !allowedSet.has(refOrigin))
        return { allowed: false, reason: 'referer_mismatch' }
      return { allowed: true }
    }
    catch {
      return { allowed: false, reason: 'invalid_referer' }
    }
  }

  if (isCookieBacked)
    return { allowed: false, reason: 'missing_origin_with_cookie' }

  return { allowed: true }
}
