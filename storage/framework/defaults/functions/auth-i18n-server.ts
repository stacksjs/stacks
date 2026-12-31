/**
 * Server-side auth message resolution (stacksjs/stacks#3661).
 *
 * Reads the request's locale from `@stacksjs/config` (`useRequestEvent().locale`)
 * or an explicit `locale` prop, loads `locales/<locale>.yml` via `@stacksjs/i18n`,
 * and returns ONLY the active locale's `auth.*` messages (falling back to the
 * English defaults for any key the app did not override) plus its URL prefix.
 */

import type { AuthMessages, AuthSection } from './auth-i18n'
import { config, useRequestEvent } from '@stacksjs/config'
import { ensureLocalesLoaded, getLocale, hasTranslation, t } from '@stacksjs/i18n'
import { AUTH_DEFAULT_MESSAGES } from './auth-i18n'

export interface ResolvedAuthI18n {
  locale: string
  defaultLocale: string
  localePrefix: string
  messages: AuthMessages
}

function normalizeLocale(value: unknown): string {
  if (typeof value !== 'string')
    return ''

  return value.trim().toLowerCase()
}

export async function resolveAuthI18n(explicitLocale?: unknown): Promise<ResolvedAuthI18n> {
  const preloadedLocale = normalizeLocale(getLocale())

  try {
    await ensureLocalesLoaded()
  }
  catch {
    // Missing or unreadable locales directory: fall back to English defaults.
  }

  const appConfig = (config as { app?: { locale?: string } }).app
  const defaultLocale = normalizeLocale(appConfig?.locale) || 'en'
  let requestLocale = ''

  try {
    const event = useRequestEvent()
    if (event.url || event.path || (event.locale && normalizeLocale(event.locale) !== defaultLocale))
      requestLocale = normalizeLocale(event.locale)
  }
  catch {
    requestLocale = ''
  }

  const fallbackActive = (preloadedLocale && preloadedLocale !== defaultLocale)
    ? preloadedLocale
    : normalizeLocale(getLocale())
  const activeLocale = normalizeLocale(explicitLocale) || requestLocale || fallbackActive || defaultLocale
  const shortLocale = activeLocale.includes('-') ? activeLocale.split('-')[0]! : activeLocale
  const defaultShort = defaultLocale.includes('-') ? defaultLocale.split('-')[0]! : defaultLocale
  const localePrefix = shortLocale && shortLocale !== defaultShort ? `/${activeLocale}` : ''

  const messages = {} as Record<string, Record<string, string>>

  for (const section of Object.keys(AUTH_DEFAULT_MESSAGES) as AuthSection[]) {
    const defaults = AUTH_DEFAULT_MESSAGES[section] as Record<string, string>
    const resolved: Record<string, string> = {}

    for (const [field, fallback] of Object.entries(defaults)) {
      const fullKey = `auth.${section}.${field}`
      let value = fallback

      if (hasTranslation(fullKey, activeLocale)) {
        const translated = t(fullKey, undefined, activeLocale)
        if (translated && translated !== fullKey)
          value = translated
      }
      else if (shortLocale !== activeLocale && hasTranslation(fullKey, shortLocale)) {
        const translated = t(fullKey, undefined, shortLocale)
        if (translated && translated !== fullKey)
          value = translated
      }

      resolved[field] = value
    }

    messages[section] = resolved
  }

  return {
    locale: activeLocale,
    defaultLocale,
    localePrefix,
    messages: messages as AuthMessages,
  }
}
