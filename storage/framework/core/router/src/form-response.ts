/**
 * Dual HTML/JSON form response negotiation and safe locale-preserving redirect helpers.
 */

export interface FormLocaleOptions {
  locales?: readonly string[]
  defaultLocale?: string
  allowedOrigins?: readonly string[]
}

function readHeaderCaseInsensitive(request: unknown, name: string): string {
  const req = request as {
    header?: (key: string) => string | undefined
    headers?: Headers | Record<string, unknown> | null
  } | null | undefined

  if (!req) return ''

  if (typeof req.header === 'function') {
    const val = req.header(name)
    if (val !== undefined && val !== null) return String(val)
  }

  const headers = req.headers
  if (!headers) return ''

  if (typeof (headers as Headers).get === 'function') {
    return String((headers as Headers).get(name) ?? '')
  }

  const target = name.toLowerCase()

  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === target && value !== undefined && value !== null) {
      return String(value)
    }
  }

  return ''
}

function acceptQuality(acceptHeader: string, mediaType: string): number {
  const target = mediaType.toLowerCase()
  let best = -1

  for (const rawPart of acceptHeader.split(',')) {
    const segments = rawPart.split(';').map(s => s.trim().toLowerCase()).filter(Boolean)
    if (segments.length === 0) continue
    if (segments[0] !== target) continue

    let q = 1

    for (let i = 1; i < segments.length; i++) {
      const m = /^q=(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?)$/.exec(segments[i]!)

      if (m) {
        q = Number(segments[i]!.slice(2))
      }
    }

    if (q > best) best = q
  }

  return best
}

/**
 * Determine whether a request prefers an HTML page redirect over a JSON response,
 * respecting case-insensitive headers and RFC 9110 `Accept` quality weights (`q=`).
 */
export function wantsHtml(request: unknown): boolean {
  const accept = readHeaderCaseInsensitive(request, 'accept').trim()
  if (!accept) return false

  const htmlQ = acceptQuality(accept, 'text/html')
  if (htmlQ <= 0) return false

  const jsonQ = acceptQuality(accept, 'application/json')
  if (jsonQ < 0) return true

  return htmlQ > jsonQ
}

function allowedOriginSet(request: unknown, options?: FormLocaleOptions): Set<string> {
  const origins = new Set<string>()

  for (const origin of (options?.allowedOrigins ?? [])) {
    try {
      origins.add(new URL(origin).origin.toLowerCase())
    }
    catch {}
  }

  const reqUrl = (request as { url?: unknown } | null | undefined)?.url

  if (typeof reqUrl === 'string' && /^https?:\/\//i.test(reqUrl)) {
    try {
      origins.add(new URL(reqUrl).origin.toLowerCase())
    }
    catch {}
  }

  return origins
}

/**
 * Derive a non-default locale prefix (`''`, `'/de'`, `'/nl'`) from a same-origin
 * `Referer` or locale cookie so server-rendered form redirects stay in-locale
 * without permitting cross-origin Referer spoofing.
 */
export function localePrefixFromRequest(request: unknown, options?: FormLocaleOptions): string {
  const defaultLocale = (options?.defaultLocale ?? 'en').toLowerCase()
  const nonDefault = (options?.locales ?? ['en'])
    .map(l => l.trim().toLowerCase())
    .filter(l => l && l !== defaultLocale)

  if (!request || nonDefault.length === 0)
    return ''

  const referer = readHeaderCaseInsensitive(request, 'referer').trim()

  if (referer) {
    try {
      const parsed = new URL(referer)
      const allowed = allowedOriginSet(request, options)

      if (allowed.size > 0 && allowed.has(parsed.origin.toLowerCase())) {
        const pathname = parsed.pathname

        for (const locale of nonDefault) {
          if (pathname === `/${locale}` || pathname.startsWith(`/${locale}/`))
            return `/${locale}`
        }
      }
    }
    catch {}
  }

  const cookie = readHeaderCaseInsensitive(request, 'cookie')

  if (cookie) {
    for (const part of cookie.split(';')) {
      const idx = part.indexOf('=')
      if (idx === -1) continue

      const key = part.slice(0, idx).trim()
      if (key !== 'locale' && key !== 'stx_locale') continue

      const val = part.slice(idx + 1).trim().toLowerCase()
      if (nonDefault.includes(val))
        return `/${val}`
    }
  }

  return ''
}

export function isSafeRelativeRedirectPath(location: string): boolean {
  if (typeof location !== 'string' || !location.startsWith('/'))
    return false
  if (location.startsWith('//') || location.startsWith('/\\'))
    return false
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1F\x7F\\]/.test(location))
    return false

  return true
}

export function localizedLocation(location: string, request?: unknown, options?: FormLocaleOptions): string {
  if (!isSafeRelativeRedirectPath(location))
    return '/'
  if (!request || location.startsWith('/api/'))
    return location

  const prefix = localePrefixFromRequest(request, options)
  if (!prefix)
    return location

  if (location === prefix || location.startsWith(`${prefix}/`) || location.startsWith(`${prefix}?`) || location.startsWith(`${prefix}#`))
    return location

  return location === '/' ? `${prefix}/` : `${prefix}${location}`
}

export function normalizedAppUrl(raw?: string | null, fallback = 'https://localhost'): string {
  const clean = String(raw ?? '').trim().replace(/\/+$/, '')
  if (!clean)
    return fallback
  if (/^https?:\/\//i.test(clean))
    return clean

  return `https://${clean}`
}

export function seeOther(location: string, request?: unknown, options?: FormLocaleOptions): Response {
  return new Response(null, {
    status: 303,
    headers: {
      'Location': localizedLocation(location, request, options),
      'Cache-Control': 'private, no-store',
    },
  })
}
