/**
 * Locale switch redirect — mirrors STX `buildLangPickerScript` path logic
 * (`/<code>/…` prefixes) so cookie-based fallbacks and `/locale/{code}`
 * redirects stay consistent with stx-serve i18n routing.
 */

export interface LocaleSwitchConfig {
  locales: string[]
  defaultLocale: string
}

function normalizedTag(tag: string): string {
  return tag.toLowerCase().replace(/_/g, '-')
}

/** Match case-insensitively, but return the actual catalog key. */
export function matchLocale(code: string, locales: string[]): string | null {
  const tag = normalizedTag(code.trim())
  if (!tag) return null

  let best: string | null = null

  for (const locale of locales) {
    const candidate = normalizedTag(locale)
    if (candidate === tag) return locale

    if (tag.startsWith(`${candidate}-`) && candidate.length > (best?.length ?? 0))
      best = locale
  }

  return best
}

export function stripLocalePrefix(path: string, locales: string[]): { locale: string | null, path: string } {
  if (path.startsWith('/')) {
    const segment = path.slice(1).split('/', 1)[0] ?? ''
    const locale = locales.find(loc => normalizedTag(loc) === normalizedTag(segment))
    if (locale)
      return { locale, path: path.slice(segment.length + 1) || '/' }
  }

  return { locale: null, path }
}

export function localizePath(path: string, locale: string, defaultLocale: string): string {
  if (locale === defaultLocale)
    return path
  if (path === '/')
    return `/${locale}/`
  if (path === '/404.html')
    return `/${locale}/404.html`

  return `/${locale}${path}`
}

/**
 * The hosts and scheme the visitor may be using. Behind the framework's proxy
 * `request.url` is the API process's own address, and the visitor's is in the
 * forwarded headers. Only fit for what `createLocaleSwitchResponse` decides
 * with it, a path on this site and the cookie's `Secure`: a client that makes
 * these headers up changes nothing but its own answer.
 */
function visitorAddress(request: Request, requestUrl: URL): { hosts: Set<string>, secure: boolean } {
  const forwarded = (name: string) => request.headers.get(name)?.split(',')[0]?.trim().toLowerCase()
  const host = forwarded('x-forwarded-host')
  return {
    hosts: new Set(host ? [requestUrl.host, host] : [requestUrl.host]),
    secure: (forwarded('x-forwarded-proto') ?? requestUrl.protocol.replace(':', '')) === 'https',
  }
}

/** A redirect to a path, so the browser stays on the origin it asked. */
function redirectToPath(path: string): Response {
  return new Response(null, { status: 302, headers: { Location: path } })
}

/**
 * Build a redirect Response that sets the `locale` cookie and sends the
 * visitor to the equivalent path in the requested locale (STX-style).
 */
export function createLocaleSwitchResponse(
  request: Request,
  localeCode: string,
  config: LocaleSwitchConfig,
): Response {
  const requestUrl = new URL(request.url)
  const locale = matchLocale(localeCode, config.locales)
  if (!locale) {
    return redirectToPath('/')
  }

  const { hosts, secure } = visitorAddress(request, requestUrl)
  const referer = request.headers.get('referer')
  let basePath = '/'

  if (referer) {
    try {
      const ref = new URL(referer)

      if (hosts.has(ref.host) && !ref.pathname.startsWith('/locale/')) {
        const stripped = stripLocalePrefix(ref.pathname, config.locales)
        const candidate = stripped.path || '/'
        if (candidate.startsWith('/') && !candidate.startsWith('//') && !candidate.includes('\\'))
          basePath = candidate
      }
    }
    catch {
      basePath = '/'
    }
  }

  const targetPath = localizePath(basePath, locale, config.defaultLocale)
  const resolved = new URL(targetPath, requestUrl)
  const target = resolved.origin === requestUrl.origin ? resolved.pathname : '/'

  const secureFlag = secure ? '; Secure' : ''
  const res = redirectToPath(target)
  res.headers.append(
    'Set-Cookie',
    `locale=${locale}; Path=/; Max-Age=31536000; SameSite=Lax${secureFlag}`,
  )
  return res
}
