import type { DashboardOptions } from '@stacksjs/types'
import { config, enterRequestScope, installRequestScope } from '@stacksjs/config'
import { ensureLocalesLoaded } from '@stacksjs/i18n'

const localeCookie = 'stacks_dashboard_locale'

/** Enable language negotiation on the dashboard's unprefixed page URLs. */
export async function prepareDashboardLocale(options: DashboardOptions['i18n']) {
  if (!options?.locales.length)
    return undefined

  const locales = new Map(options.locales.map((code) => {
    const locale = new Intl.Locale(code).baseName
    return [locale.toLowerCase(), locale]
  }))
  const fallback = locales.get((options.defaultLocale ?? config.app?.locale ?? 'en').toLowerCase())
    ?? locales.values().next().value!

  function match(code: string | null | undefined): string | undefined {
    const tag = code?.trim().toLowerCase()
    if (tag)
      return locales.get(tag) ?? locales.get(tag.split('-')[0]!)
  }

  function browserLocale(header: string | null): string | undefined {
    const preferences = (header ?? '').split(',').map((range) => {
      const [tag, quality] = range.split(';')
      return { tag: tag?.trim(), weight: quality === undefined ? 1 : Number(/^q\s*=\s*(.+)$/i.exec(quality.trim())?.[1]) }
    }).filter(({ weight }) => weight > 0 && weight <= 1)
      .sort((left, right) => right.weight - left.weight)

    return preferences.map(({ tag }) => tag === '*' ? fallback : match(tag)).find(Boolean)
  }

  await ensureLocalesLoaded()
  installRequestScope()

  // Enter before either server awaits its gate or dispatches the request.
  // The server decides whether to use this result after its existing checks.
  return (request: Request) => {
    const snapshot = enterRequestScope(request)
    const url = new URL(request.url)
    const selected = request.method === 'GET' ? match(url.searchParams.get('locale')) : undefined

    if (selected) {
      url.searchParams.delete('locale')
      const path = `/${url.pathname.replace(/^\/+/, '')}`
      return new Response(null, {
        status: 303,
        headers: {
          'location': path + url.search,
          'set-cookie': `${localeCookie}=${selected}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${url.protocol === 'https:' ? '; Secure' : ''}`,
          'cache-control': 'private, no-store',
        },
      })
    }

    const locale = match(snapshot.cookies?.[localeCookie])
      ?? browserLocale(request.headers.get('accept-language')) ?? fallback
    snapshot.locale = locale
    return {
      locale,
      responseHeaders: { 'Content-Language': locale, Vary: 'Accept-Language, Cookie' },
    }
  }
}
