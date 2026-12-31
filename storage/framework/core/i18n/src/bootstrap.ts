import type { DateFormatOptions, DateStyle, NumberFormatOptions } from './formatter'
import type { InterpolationValuesFor, LocaleCode, TranslationKey } from './types'
import { existsSync } from 'node:fs'
import { config } from '@stacksjs/config'
import { projectPath } from '@stacksjs/path'
import { matchLocale, stripLocalePrefix } from './locale-switch'
import { loadFromDirectory } from './loader'
import { formatDate, formatNumber } from './formatter'
import { configure, getAvailableLocales, setLocale, t, tc } from './translator'

let localesLoaded = false

/**
 * Load translation files from the project `locales/` directory once.
 * Locale subdirectories (`locales/de.yml`, `locales/en.yml`, …) are detected
 * automatically by `loadFromDirectory`.
 */
export async function ensureLocalesLoaded(): Promise<void> {
  if (localesLoaded)
    return

  const directory = projectPath('locales')

  if (existsSync(directory)) {
    await loadFromDirectory({
      directory,
      extensions: ['.yaml', '.yml', '.json'],
    })
  }

  const app = (config as { app?: { locale?: string, fallbackLocale?: string, env?: string } }).app
  const defaultLocale = app?.locale ?? 'en'
  const fallback = app?.fallbackLocale ?? defaultLocale
  const available = getAvailableLocales()
  configure({
    locale: defaultLocale,
    fallbackLocale: fallback,
    availableLocales: available.length > 0 ? available : [defaultLocale],
    warnMissing: (app?.env ?? process.env.APP_ENV) !== 'production',
  })

  localesLoaded = true
}

/**
 * Resolve the active locale for an HTTP request.
 * Order: STX locale prefix (`/en/...`), `?locale=`, `locale` cookie,
 * Accept-Language, then `config.app.locale`.
 */
export function resolveRequestLocale(request?: Request): string {
  const app = (config as { app?: { locale?: string, fallbackLocale?: string } }).app
  const defaultLocale = app?.locale ?? 'en'
  const available = getAvailableLocales()
  if (!available.length)
    available.push(defaultLocale)

  const matchAvailable = (code: string): string | null => matchLocale(code, available)
  const pick = (code: string): string => matchAvailable(code) ?? defaultLocale

  if (!request)
    return defaultLocale

  const url = new URL(request.url)
  const pathname = url.pathname

  const fromStx = request.headers.get('x-stx-locale')
  if (fromStx)
    return pick(fromStx)

  // Non-default locales are served under `/<code>/…` by stx-serve i18n routing.
  const prefix = stripLocalePrefix(pathname, available).locale
  if (prefix && prefix !== defaultLocale)
    return prefix

  const fromQuery = url.searchParams.get('locale')
  if (fromQuery)
    return pick(fromQuery)

  const cookie = request.headers.get('cookie') ?? ''
  const match = cookie.match(/(?:^|;\s*)locale=([a-z]{2,8}(?:[-_][a-z0-9]{1,8})*)(?:;|$)/i)
  if (match?.[1])
    return pick(match[1])

  const accept = request.headers.get('accept-language') ?? ''

  if (accept) {
    const weighted = accept
      .split(',')
      .map((part, index) => {
        const segments = part.split(';').map(s => s.trim())
        const tag = segments[0] ?? ''
        let q = 1

        for (const param of segments.slice(1)) {
          const qMatch = /^q\s*=\s*([0-9.]+)$/i.exec(param)

          if (qMatch?.[1]) {
            const parsed = Number(qMatch[1])
            q = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0
          }
        }

        return { tag, q, index }
      })
      .filter(entry => entry.tag && entry.q > 0)
      .sort((a, b) => (b.q - a.q) || (a.index - b.index))

    for (const entry of weighted) {
      const matched = matchAvailable(entry.tag)
      if (matched)
        return matched
    }
  }

  return defaultLocale
}

/** Load `locales/` and activate the global translator for this request. */
export async function applyRequestLocale(request?: Request): Promise<string> {
  await ensureLocalesLoaded()
  const locale = resolveRequestLocale(request)
  setLocale(locale)
  return locale
}

/** `t` and the formatters bound to one reader's language. */
export interface LocaleTranslator {
  /** The language in use: the reader's when the app has it, else the app's default. */
  locale: LocaleCode
  t: <K extends TranslationKey>(key: K, values?: InterpolationValuesFor<K>) => string
  tc: <K extends TranslationKey>(key: K, count: number, values?: InterpolationValuesFor<K>) => string
  formatNumber: (value: number, options?: NumberFormatOptions) => string
  formatDate: (date: Date | number | string, style?: DateStyle | DateFormatOptions) => string
}

/**
 * A translator for one person, from the language stored with their account.
 *
 * A job, listener or email writes to many readers in one process, where the
 * global `setLocale()` would leak one reader's language into the next. `de-AT`
 * is written in `de`; a language the app does not have, in its default.
 */
export async function translatorFor(reader?: string | null): Promise<LocaleTranslator> {
  await ensureLocalesLoaded()
  const defaultLocale = (config as { app?: { locale?: string } }).app?.locale ?? 'en'
  const locale = matchLocale(reader ?? '', getAvailableLocales()) ?? defaultLocale

  return {
    locale,
    t: (key, values) => t(key, values, locale),
    tc: (key, count, values) => tc(key, count, values, locale),
    formatNumber: (value, options) => formatNumber(value, options, locale),
    formatDate: (date, style) => formatDate(date, style, locale),
  }
}
