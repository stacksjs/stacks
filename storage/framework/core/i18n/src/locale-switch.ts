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
    return Response.redirect(new URL('/', requestUrl).href, 302)
  }

  const referer = request.headers.get('referer')
  let basePath = '/'

  if (referer) {
    try {
      const ref = new URL(referer)
      if (ref.origin === requestUrl.origin && !ref.pathname.startsWith('/locale/')) {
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
  const target = resolved.origin === requestUrl.origin ? resolved : new URL('/', requestUrl)

  const secureFlag = requestUrl.protocol === 'https:' ? '; Secure' : ''
  const res = Response.redirect(target.href, 302)
  res.headers.append(
    'Set-Cookie',
    `locale=${locale}; Path=/; Max-Age=31536000; SameSite=Lax${secureFlag}`,
  )
  return res
}
