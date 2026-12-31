/**
 * i18n Type Definitions
 */

import type { I18nMessages } from './index'

/**
 * Extract `{placeholder}` names from a translation message string literal.
 */
export type ExtractPlaceholders<S extends string> =
  S extends `${string}{${infer Param}}${infer Rest}`
    ? Param | ExtractPlaceholders<Rest>
    : never

/**
 * Known translation key (autocompletes from augmented `I18nMessages` while
 * still accepting dynamic keys).
 */
// eslint-disable-next-line ts/no-empty-object-type
export type TranslationKey = keyof I18nMessages extends never ? string : (keyof I18nMessages & string) | (string & {})

/**
 * Interpolation values narrowed to require the `{placeholders}` declared by
 * `I18nMessages[K]` when `K` is a known message key.
 */
export type InterpolationValuesFor<K extends string> =
  K extends keyof I18nMessages
    ? I18nMessages[K] extends string
      ? [ExtractPlaceholders<I18nMessages[K]>] extends [never]
          ? InterpolationValues
          : { [P in ExtractPlaceholders<I18nMessages[K]>]: string | number | boolean } & InterpolationValues
      : InterpolationValues
    : InterpolationValues

/** Built-in BCP-47 locale literals with metadata in {@link LOCALE_INFO}. */
export type KnownLocaleCode =
  | 'en'
  | 'en-US'
  | 'en-GB'
  | 'es'
  | 'fr'
  | 'de'
  | 'it'
  | 'pt'
  | 'pt-BR'
  | 'zh'
  | 'zh-CN'
  | 'zh-TW'
  | 'ja'
  | 'ko'
  | 'ar'
  | 'he'
  | 'ru'
  | 'nl'
  | 'pl'
  | 'tr'
  | 'vi'
  | 'th'
  | 'hi'

/** Known BCP-47 locale codes with literal autocomplete while accepting any locale string. */
// eslint-disable-next-line ts/no-empty-object-type
export type LocaleCode = KnownLocaleCode | (string & {})

export type TextDirection = 'ltr' | 'rtl'

/**
 * Translation messages - can be nested objects or strings
 */
export type TranslationMessages = {
  [key: string]: string | TranslationMessages
}

/**
 * All translations keyed by locale
 */
export type Translations = {
  [locale: string]: TranslationMessages
}

/** Resolves to a locale's messages, or to nothing when the app does not have that language. */
export type MessageLoader = (locale: LocaleCode) => Promise<TranslationMessages | null | undefined>

/**
 * Interpolation values for translations
 */
export type InterpolationValues = Record<string, string | number | boolean | null | undefined>

/**
 * Plural forms for a translation
 */
export interface PluralForms {
  zero?: string
  one: string
  two?: string
  few?: string
  many?: string
  other: string
}

/**
 * i18n configuration options
 */
export interface I18nConfig {
  /**
   * Default locale
   * @default 'en'
   */
  locale: LocaleCode

  /**
   * Fallback locale when translation is not found
   * @default 'en'
   */
  fallbackLocale: LocaleCode

  /**
   * Available locales
   */
  availableLocales?: readonly LocaleCode[]

  /**
   * Initial translations
   */
  messages?: Translations

  /**
   * Fetch the catalog of a locale that `messages` does not include. Called by
   * `loadLocale()`, once per locale.
   */
  loadMessages?: MessageLoader

  /**
   * Missing translation handler
   */
  missingHandler?: (locale: LocaleCode, key: string) => string | undefined

  /**
   * Whether to warn about missing translations
   * @default true
   */
  warnMissing?: boolean

  /**
   * Escape interpolation values
   * @default false
   */
  escapeValues?: boolean

  /**
   * Separator for nested keys
   * @default '.'
   */
  keySeparator?: string

  /**
   * Plural separator
   * @default '|'
   */
  pluralSeparator?: string

  /**
   * Date/time formatting options
   */
  dateTimeFormats?: DateTimeFormats

  /**
   * Number formatting options
   */
  numberFormats?: NumberFormats
}

/**
 * Date/time format configurations per locale
 */
export type DateTimeFormats = {
  [locale: string]: {
    [formatName: string]: Intl.DateTimeFormatOptions
  }
}

/**
 * Number format configurations per locale
 */
export type NumberFormats = {
  [locale: string]: {
    [formatName: string]: Intl.NumberFormatOptions
  }
}

/**
 * Translation function
 */
export type TranslateFunction = <K extends TranslationKey>(
  key: K,
  values?: InterpolationValuesFor<K>,
  locale?: LocaleCode,
) => string

/**
 * Plural translation function
 */
export type TranslatePluralFunction = <K extends TranslationKey>(
  key: K,
  count: number,
  values?: InterpolationValuesFor<K>,
  locale?: LocaleCode,
) => string

/**
 * i18n instance interface
 */
export interface I18nInstance {
  /**
   * Current locale
   */
  locale: LocaleCode

  /**
   * Fallback locale
   */
  fallbackLocale: LocaleCode

  /**
   * Available locales
   */
  availableLocales: LocaleCode[]

  /**
   * Translate a key
   */
  t: TranslateFunction

  /**
   * Translate with pluralization
   */
  tc: TranslatePluralFunction

  /**
   * Check if translation exists
   */
  te: (key: TranslationKey, locale?: LocaleCode) => boolean

  /**
   * Get translation message object
   */
  tm: (key: TranslationKey, locale?: LocaleCode) => TranslationMessages | string | undefined

  /**
   * Set locale
   */
  setLocale: (locale: LocaleCode) => void

  /** Subscribe to locale or message changes; call the return value to unsubscribe. */
  subscribe: (listener: () => void) => () => void

  /**
   * Add translations for a locale
   */
  addTranslations: (locale: LocaleCode, messages: TranslationMessages) => void

  /**
   * Fetch a locale's catalog through `loadMessages`, once. Resolves to whether
   * the catalog is available; a failed load can be tried again.
   */
  loadLocale: (locale: LocaleCode) => Promise<boolean>

  /**
   * Format a date
   */
  d: (value: Date | number, format?: string) => string

  /**
   * Format a number
   */
  n: (value: number, format?: string) => string
}

/**
 * Locale metadata
 */
export interface LocaleInfo {
  code: LocaleCode
  name: string
  nativeName: string
  direction: TextDirection
  region?: string
  script?: string
}

/**
 * Common locales with metadata
 */
export const LOCALE_INFO: Record<string, LocaleInfo> = {
  en: { code: 'en', name: 'English', nativeName: 'English', direction: 'ltr' },
  'en-US': { code: 'en-US', name: 'English (US)', nativeName: 'English (US)', direction: 'ltr', region: 'US' },
  'en-GB': { code: 'en-GB', name: 'English (UK)', nativeName: 'English (UK)', direction: 'ltr', region: 'GB' },
  es: { code: 'es', name: 'Spanish', nativeName: 'Espa\u00f1ol', direction: 'ltr' },
  fr: { code: 'fr', name: 'French', nativeName: 'Fran\u00e7ais', direction: 'ltr' },
  de: { code: 'de', name: 'German', nativeName: 'Deutsch', direction: 'ltr' },
  it: { code: 'it', name: 'Italian', nativeName: 'Italiano', direction: 'ltr' },
  pt: { code: 'pt', name: 'Portuguese', nativeName: 'Portugu\u00eas', direction: 'ltr' },
  'pt-BR': { code: 'pt-BR', name: 'Portuguese (Brazil)', nativeName: 'Portugu\u00eas (Brasil)', direction: 'ltr', region: 'BR' },
  zh: { code: 'zh', name: 'Chinese', nativeName: '\u4e2d\u6587', direction: 'ltr' },
  'zh-CN': { code: 'zh-CN', name: 'Chinese (Simplified)', nativeName: '\u7b80\u4f53\u4e2d\u6587', direction: 'ltr', region: 'CN' },
  'zh-TW': { code: 'zh-TW', name: 'Chinese (Traditional)', nativeName: '\u7e41\u9ad4\u4e2d\u6587', direction: 'ltr', region: 'TW' },
  ja: { code: 'ja', name: 'Japanese', nativeName: '\u65e5\u672c\u8a9e', direction: 'ltr' },
  ko: { code: 'ko', name: 'Korean', nativeName: '\ud55c\uad6d\uc5b4', direction: 'ltr' },
  ar: { code: 'ar', name: 'Arabic', nativeName: '\u0627\u0644\u0639\u0631\u0628\u064a\u0629', direction: 'rtl' },
  he: { code: 'he', name: 'Hebrew', nativeName: '\u05e2\u05d1\u05e8\u05d9\u05ea', direction: 'rtl' },
  ru: { code: 'ru', name: 'Russian', nativeName: '\u0420\u0443\u0441\u0441\u043a\u0438\u0439', direction: 'ltr' },
  nl: { code: 'nl', name: 'Dutch', nativeName: 'Nederlands', direction: 'ltr' },
  pl: { code: 'pl', name: 'Polish', nativeName: 'Polski', direction: 'ltr' },
  tr: { code: 'tr', name: 'Turkish', nativeName: 'T\u00fcrk\u00e7e', direction: 'ltr' },
  vi: { code: 'vi', name: 'Vietnamese', nativeName: 'Ti\u1ebfng Vi\u1ec7t', direction: 'ltr' },
  th: { code: 'th', name: 'Thai', nativeName: '\u0e44\u0e17\u0e22', direction: 'ltr' },
  hi: { code: 'hi', name: 'Hindi', nativeName: '\u0939\u093f\u0928\u094d\u0926\u0940', direction: 'ltr' },
}
