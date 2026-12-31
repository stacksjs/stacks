/**
 * Core Translator
 *
 * Handles translation lookups, interpolation, and locale management.
 */

import { intlLocale } from './intl-locale'
import type {
  I18nConfig,
  I18nInstance,
  InterpolationValues,
  InterpolationValuesFor,
  LocaleCode,
  MessageLoader,
  TranslationKey,
  TranslationMessages,
  Translations,
} from './types'
import { selectPluralMessage } from './pluralization'

/**
 * Default configuration
 */
const defaultConfig: I18nConfig = {
  locale: 'en',
  fallbackLocale: 'en',
  availableLocales: ['en'],
  messages: {},
  warnMissing: true,
  escapeValues: false,
  keySeparator: '.',
  pluralSeparator: '|',
}

/**
 * Global i18n state
 */
let currentLocale = 'en'
let fallbackLocale = 'en'
const translations: Translations = {}
let config: I18nConfig = { ...defaultConfig }

/**
 * I18n class for creating isolated instances
 */
export class I18n implements I18nInstance {
  private _locale: string
  private _fallbackLocale: string
  private _messages: Translations
  private _config: I18nConfig
  private readonly listeners = new Set<() => void>()
  private readonly loadedLocales: Set<string>
  private readonly pendingLocales = new Map<string, Promise<boolean>>()

  constructor(options: Partial<I18nConfig> = {}, private readonly track: () => void = () => {}) {
    this._config = { ...defaultConfig, ...options }
    this._locale = this._config.locale
    this._fallbackLocale = this._config.fallbackLocale
    this._messages = { ...this._config.messages }
    this.loadedLocales = new Set(Object.keys(this._messages))
  }

  get locale(): LocaleCode {
    this.track()
    return this._locale
  }

  set locale(value: LocaleCode) {
    this.setLocale(value)
  }

  get fallbackLocale(): LocaleCode {
    return this._fallbackLocale
  }

  get availableLocales(): LocaleCode[] {
    this.track()
    return Object.keys(this._messages)
  }

  /**
   * Translate a key
   */
  t: I18nInstance['t'] = (key: string, values?: InterpolationValues, locale?: string): string => {
    return this.translate(key, values, locale)
  }

  /**
   * Translate with pluralization
   */
  tc: I18nInstance['tc'] = (key: string, count: number, values?: InterpolationValues, locale?: string): string => {
    return this.translatePlural(key, count, values, locale)
  }

  /**
   * Check if translation exists
   */
  te: I18nInstance['te'] = (key: string, locale?: string): boolean => {
    return this.hasTranslation(key, locale)
  }

  /**
   * Get translation message
   */
  tm: I18nInstance['tm'] = (key: string, locale?: string): TranslationMessages | string | undefined => {
    return this.getMessage(key, locale ?? this.locale)
  }

  /**
   * Set the current locale
   */
  setLocale: I18nInstance['setLocale'] = (locale: string): void => {
    if (locale === this._locale) return

    this._locale = locale
    this.notify()
  }

  /** Subscribe to locale or catalog changes. Returns an unsubscribe function. */
  subscribe: I18nInstance['subscribe'] = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }

  /**
   * Add translations for a locale
   */
  addTranslations: I18nInstance['addTranslations'] = (locale: string, messages: TranslationMessages): void => {
    if (UNSAFE_TRANSLATION_KEYS.has(locale)) return

    const existing = Object.hasOwn(this._messages, locale) ? this._messages[locale] : undefined
    this._messages[locale] = deepMerge(existing ?? {}, messages)
    this.notify()
  }

  /**
   * Fetch a locale's catalog through `loadMessages`. Concurrent calls share one
   * request. Until it arrives, text falls back as for any missing message.
   */
  loadLocale: I18nInstance['loadLocale'] = (locale: string): Promise<boolean> => {
    if (this.loadedLocales.has(locale)) return Promise.resolve(true)

    const load = this._config.loadMessages
    if (!load || UNSAFE_TRANSLATION_KEYS.has(locale)) return Promise.resolve(false)

    const pending = this.pendingLocales.get(locale)
    if (pending) return pending

    const request = this.fetchLocale(locale, load).finally(() => { this.pendingLocales.delete(locale) })
    this.pendingLocales.set(locale, request)
    return request
  }

  private async fetchLocale(locale: string, load: MessageLoader): Promise<boolean> {
    let messages: TranslationMessages | null | undefined

    try {
      messages = await load(locale)
    }
    catch (error) {
      console.warn(`[i18n] Could not load the "${locale}" translations:`, error)
      return false
    }

    if (!messages) return false

    this.loadedLocales.add(locale)
    this.addTranslations(locale, messages)
    return true
  }

  private readonly _dateFormatCache = new Map<string, Intl.DateTimeFormat>()
  private readonly _numberFormatCache = new Map<string, Intl.NumberFormat>()

  private getDateTimeFormatter(locale: string, key: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
    const cacheKey = `${locale}\0${key}\0${JSON.stringify(options)}`
    let fmt = this._dateFormatCache.get(cacheKey)

    if (!fmt) {
      if (this._dateFormatCache.size >= 128)
        this._dateFormatCache.clear()
      fmt = new Intl.DateTimeFormat(intlLocale(locale), options)
      this._dateFormatCache.set(cacheKey, fmt)
    }

    return fmt
  }

  private getNumberFormatter(locale: string, key: string, options: Intl.NumberFormatOptions): Intl.NumberFormat {
    const cacheKey = `${locale}\0${key}\0${JSON.stringify(options)}`
    let fmt = this._numberFormatCache.get(cacheKey)

    if (!fmt) {
      if (this._numberFormatCache.size >= 128)
        this._numberFormatCache.clear()
      fmt = new Intl.NumberFormat(intlLocale(locale), options)
      this._numberFormatCache.set(cacheKey, fmt)
    }

    return fmt
  }

  /**
   * Format a date
   */
  d: I18nInstance['d'] = (value: Date | number, format?: string): string => {
    const date = typeof value === 'number' ? new Date(value) : value
    const localeFormats = this._config.dateTimeFormats && Object.hasOwn(this._config.dateTimeFormats, this.locale)
      ? this._config.dateTimeFormats[this.locale]
      : undefined
    const key = format || 'short'
    const options = localeFormats && Object.hasOwn(localeFormats, key) ? localeFormats[key] || {} : {}
    return this.getDateTimeFormatter(this.locale, key, options).format(date)
  }

  /**
   * Format a number
   */
  n: I18nInstance['n'] = (value: number, format?: string): string => {
    const localeFormats = this._config.numberFormats && Object.hasOwn(this._config.numberFormats, this.locale)
      ? this._config.numberFormats[this.locale]
      : undefined
    const key = format || 'decimal'
    const options = localeFormats && Object.hasOwn(localeFormats, key) ? localeFormats[key] || {} : {}
    return this.getNumberFormatter(this.locale, key, options).format(value)
  }

  /**
   * Core translation logic.
   *
   * Locale fallback chain (BCP-47 aware):
   *   1. Exact requested locale (`en-GB`)
   *   2. Language part only (`en`) — so a missing British English key
   *      falls back to American English before going to the
   *      framework's default locale, which matches user intuition
   *   3. Configured fallback locale
   *
   * Without step 2, an `en-GB` request that lacks a key would skip
   * straight to (e.g.) `en-US` defaults — which on a Spanish app
   * would mean the user gets Spanish for one missing string but English
   * for the rest. The intermediate language fallback closes that gap.
   */
  private translate(key: string, values?: InterpolationValues, locale?: string): string {
    const targetLocale = locale || this.locale
    const message = this.resolveMessage(key, targetLocale)?.message

    // Handle missing translation
    if (message === undefined) {
      if (this._config.warnMissing) {
        console.warn(`[i18n] Missing translation: "${key}" for locale "${targetLocale}"`)
      }

      if (this._config.missingHandler) {
        const result = this._config.missingHandler(targetLocale, key)
        if (result !== undefined) return result
      }

      return key
    }

    // Handle object messages (return key path)
    if (typeof message !== 'string') {
      return key
    }

    // Interpolate values
    return this.interpolate(message, values)
  }

  /**
   * Translate with pluralization
   */
  private translatePlural(
    key: string,
    count: number,
    values?: InterpolationValues,
    locale?: string,
  ): string {
    const targetLocale = locale || this.locale
    const resolved = this.resolveMessage(key, targetLocale)
    const message = resolved?.message

    if (message === undefined || typeof message !== 'string') {
      if (this._config.warnMissing) {
        console.warn(`[i18n] Missing plural translation: "${key}" for locale "${targetLocale}"`)
      }

      if (message === undefined && this._config.missingHandler) {
        const result = this._config.missingHandler(targetLocale, key)
        if (result !== undefined) return result
      }

      return key
    }

    const selectedForm = selectPluralMessage(message, count, resolved?.locale ?? targetLocale, this._config.pluralSeparator)

    // Interpolate with count and other values
    const allValues = { count, n: count, ...values }
    return this.interpolate(selectedForm, allValues)
  }

  /**
   * Resolve a message across the BCP-47 fallback chain:
   * exact locale -> parent subtags (e.g. en-GB -> en) -> fallbackLocale.
   */
  private resolveMessage(key: string, targetLocale: string): ResolvedMessage | undefined {
    this.track()
    return resolveMessage(this._messages, key, targetLocale, this._fallbackLocale, this._config.keySeparator || '.')
  }

  /**
   * Check if a translation exists
   */
  private hasTranslation(key: string, locale?: string): boolean {
    const targetLocale = locale || this.locale
    return this.getMessage(key, targetLocale) !== undefined
  }

  /**
   * Get a message by key (checks direct flat key first, then nested dot keys)
   */
  private getMessage(key: string, locale: string): TranslationMessages | string | undefined {
    this.track()
    return lookupMessage(this._messages, locale, key, this._config.keySeparator || '.')
  }

  /**
   * Interpolate values into a message
   */
  private interpolate(message: string, values?: InterpolationValues): string {
    return interpolateMessage(message, values, Boolean(this._config.escapeValues))
  }
}

// =============================================================================
// Global API
// =============================================================================

/**
 * Set the current locale
 */
export function setLocale(locale: LocaleCode): void {
  currentLocale = locale
}

/**
 * Get the current locale
 */
export function getLocale(): LocaleCode {
  return currentLocale
}

/**
 * Set the fallback locale
 */
export function setFallbackLocale(locale: LocaleCode): void {
  fallbackLocale = locale
}

/**
 * Get available locales
 */
export function getAvailableLocales(): LocaleCode[] {
  return Object.keys(translations)
}

/**
 * Add translations for a locale
 */
export function addTranslations(locale: LocaleCode, messages: TranslationMessages): void {
  if (UNSAFE_TRANSLATION_KEYS.has(locale)) return

  const existing = Object.hasOwn(translations, locale) ? translations[locale] : undefined
  translations[locale] = deepMerge(existing ?? {}, messages)
}

/**
 * Load translations (alias for addTranslations for multiple locales)
 */
export function loadTranslations(messages: Translations): void {
  for (const [locale, localeMessages] of Object.entries(messages)) {
    addTranslations(locale, localeMessages)
  }
}

/**
 * Check if a translation exists
 */
export function hasTranslation(key: TranslationKey, locale?: LocaleCode): boolean {
  const targetLocale = locale || currentLocale
  return getMessage(key, targetLocale) !== undefined
}

/**
 * Get a message by key (checks direct flat key first, then nested dot keys)
 */
function getMessage(key: string, locale: string): TranslationMessages | string | undefined {
  return lookupMessage(translations, locale, key, config.keySeparator || '.')
}

/**
 * Resolve a message from global translations using BCP-47 fallback chain.
 */
function resolveGlobalMessage(key: string, targetLocale: string): ResolvedMessage | undefined {
  return resolveMessage(translations, key, targetLocale, fallbackLocale, config.keySeparator || '.')
}

interface ResolvedMessage {
  message: TranslationMessages | string
  locale: string
}

function resolveMessage(
  catalog: Translations,
  key: string,
  targetLocale: string,
  fallback: string,
  separator: string,
): ResolvedMessage | undefined {
  // Parent catalogs retain the regional grammar of the requested or fallback locale.
  const locales = fallback && fallback !== targetLocale ? [targetLocale, fallback] : [targetLocale]

  for (const locale of locales) {
    for (const candidate of buildLocaleFallbackChain(locale)) {
      const message = lookupMessage(catalog, candidate, key, separator)
      if (message !== undefined) return { message, locale: locale.replace(/_/g, '-') }
    }
  }

  return undefined
}

/**
 * Interpolate values into a message
 */
function interpolate(message: string, values?: InterpolationValues): string {
  return interpolateMessage(message, values, Boolean(config.escapeValues))
}

/**
 * Translate a key. A supplied default marks an optional message and is used
 * only after locale fallback and the configured missing handler.
 */
export function t<K extends TranslationKey>(
  key: K,
  values?: InterpolationValuesFor<K>,
  locale?: LocaleCode,
  defaultMessage?: string,
): string {
  const targetLocale = locale || currentLocale
  const message = resolveGlobalMessage(key, targetLocale)?.message

  // Handle missing translation
  if (message === undefined) {
    if (defaultMessage === undefined && config.warnMissing) {
      console.warn(`[i18n] Missing translation: "${key}" for locale "${targetLocale}"`)
    }

    if (config.missingHandler) {
      const result = config.missingHandler(targetLocale, key)
      if (result !== undefined) return result
    }

    return defaultMessage ?? key
  }

  if (typeof message !== 'string') {
    return defaultMessage ?? key
  }

  return interpolate(message, values)
}

/**
 * Alias for t()
 */
export const trans: typeof t = t

/**
 * Translate with pluralization
 */
export function tc<K extends TranslationKey>(
  key: K,
  count: number,
  values?: InterpolationValuesFor<K>,
  locale?: LocaleCode,
): string {
  const targetLocale = locale || currentLocale
  const resolved = resolveGlobalMessage(key, targetLocale)
  const message = resolved?.message

  if (message === undefined || typeof message !== 'string') {
    if (config.warnMissing) {
      console.warn(`[i18n] Missing plural translation: "${key}" for locale "${targetLocale}"`)
    }

    if (message === undefined && config.missingHandler) {
      const result = config.missingHandler(targetLocale, key)
      if (result !== undefined) return result
    }

    return key
  }

  const selectedForm = selectPluralMessage(message, count, resolved?.locale ?? targetLocale, config.pluralSeparator)
  const allValues = { count, n: count, ...values }

  return interpolate(selectedForm, allValues)
}

/**
 * Check if translation exists
 */
export function te(key: TranslationKey, locale?: LocaleCode): boolean {
  return hasTranslation(key, locale)
}

/**
 * Get translation message object
 */
export function tm(key: TranslationKey, locale?: LocaleCode): TranslationMessages | string | undefined {
  return getMessage(key, locale || currentLocale)
}

/**
 * Create a new i18n instance
 */
export function createI18n(options: Partial<I18nConfig> = {}): I18n {
  return new I18n(options)
}

/**
 * Configure the global i18n instance
 */
export function configure(options: Partial<I18nConfig>): void {
  config = { ...config, ...options }

  if (options.locale) currentLocale = options.locale
  if (options.fallbackLocale) fallbackLocale = options.fallbackLocale
  if (options.messages) loadTranslations(options.messages)
}

// =============================================================================
// Helpers
// =============================================================================

/**
 * Walk one BCP-47 locale from the exact catalog name to its base language.
 */
function buildLocaleFallbackChain(targetLocale: string): string[] {
  const chain: string[] = [targetLocale]

  const normalized = targetLocale.replace(/_/g, '-')

  if (normalized !== targetLocale && !chain.includes(normalized)) {
    chain.push(normalized)
  }

  let cursor = normalized
  let dash = cursor.lastIndexOf('-')

  while (dash > 0) {
    cursor = cursor.slice(0, dash)

    if (!chain.includes(cursor)) {
      chain.push(cursor)
    }

    dash = cursor.lastIndexOf('-')
  }

  return chain
}

/**
 * Look up a translation key in a locale catalog.
 * Checks direct flat key match (`Object.hasOwn(messages, key)`) FIRST so
 * flat JSON sentence keys containing periods (e.g. `"Welcome back."`) work
 * seamlessly alongside nested dot-separated keys (`"auth.failed"`).
 */
function lookupMessage(
  catalog: Translations,
  locale: string,
  key: string,
  keySeparator: string,
): TranslationMessages | string | undefined {
  if (!Object.hasOwn(catalog, locale)) return undefined

  const messages = catalog[locale]
  if (!messages) return undefined

  // 1. Direct flat key match (supports sentence keys containing periods).
  if (Object.hasOwn(messages, key)) {
    return messages[key] ?? undefined
  }

  // 2. Nested lookup split on keySeparator.
  const parts = key.split(keySeparator)
  let current: TranslationMessages | string | undefined = messages

  for (const part of parts) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, part)) {
      return undefined
    }

    current = current[part]
  }

  return current ?? undefined
}

/**
 * Interpolate `{name}` and Laravel-style `:name` / `:Name` / `:NAME` tokens
 * in a single pass (preventing double-interpolation and prototype key leaks).
 */
function interpolateMessage(
  message: string,
  values: InterpolationValues | undefined,
  shouldEscape: boolean,
): string {
  if (!values) return message

  const format = (raw: string): string => (shouldEscape ? escapeHtml(raw) : raw)

  return message.replace(/\{(\w+)\}|:([A-Za-z_]\w*)/g, (match, braceKey?: string, colonKey?: string) => {
    if (braceKey !== undefined) {
      if (!Object.hasOwn(values, braceKey)) return match

      const value = values[braceKey]
      if (value === undefined || value === null) return match

      return format(String(value))
    }

    if (colonKey !== undefined) {
      // Exact key match takes precedence and uses the value as-is.
      if (Object.hasOwn(values, colonKey)) {
        const value = values[colonKey]
        if (value === undefined || value === null) return match

        return format(String(value))
      }

      // Case-insensitive match for Laravel `:Name` (capitalized) and `:NAME` (uppercase).
      const lower = colonKey.toLowerCase()
      let matchedValue: string | number | boolean | null | undefined

      if (Object.hasOwn(values, lower)) {
        matchedValue = values[lower]
      }
      else {
        for (const k of Object.keys(values)) {
          if (k.toLowerCase() === lower) {
            matchedValue = values[k]
            break
          }
        }
      }

      if (matchedValue === undefined || matchedValue === null) return match

      const str = String(matchedValue)

      const isAllUpper = colonKey === colonKey.toUpperCase() && colonKey !== colonKey.toLowerCase()
      if (isAllUpper) {
        return format(str.toUpperCase())
      }

      const firstChar = colonKey.charAt(0)
      const isCapitalized = firstChar === firstChar.toUpperCase() && firstChar !== firstChar.toLowerCase()
      if (isCapitalized) {
        return format(str.charAt(0).toUpperCase() + str.slice(1))
      }

      return format(str)
    }

    return match
  })
}

const UNSAFE_TRANSLATION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Deep merge two objects without traversing prototype-poisoning keys.
 */
function deepMerge(target: TranslationMessages, source: TranslationMessages): TranslationMessages {
  const result: TranslationMessages = Object.assign(Object.create(null) as TranslationMessages, target)

  for (const key of Object.keys(source)) {
    if (UNSAFE_TRANSLATION_KEYS.has(key))
      continue

    const sourceValue = source[key]
    const targetValue = Object.hasOwn(result, key) ? result[key] : undefined

    if (
      typeof sourceValue === 'object'
      && sourceValue !== null
      && !Array.isArray(sourceValue)
      && typeof targetValue === 'object'
      && targetValue !== null
      && !Array.isArray(targetValue)
    ) {
      result[key] = deepMerge(
        targetValue as TranslationMessages,
        sourceValue as TranslationMessages,
      )
    }
    else {
      if (sourceValue !== undefined)
        result[key] = sourceValue
    }
  }

  return result
}

/**
 * Escape HTML characters
 */
function escapeHtml(str: string): string {
  const htmlEscapes: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    '\'': '&#39;',
  }

  return str.replace(/[&<>"']/g, char => htmlEscapes[char] || char)
}
