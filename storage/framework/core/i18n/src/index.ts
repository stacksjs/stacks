/**
 * Stacks i18n - Internationalization System
 *
 * A comprehensive internationalization system with support for:
 * - Translation loading from JSON/YAML files
 * - Plural forms
 * - Variable interpolation
 * - Nested translations
 * - Date/time formatting
 * - Number formatting
 * - Currency formatting
 * - Relative time formatting
 *
 * @example
 * ```ts
 * import { t, setLocale, addTranslations } from '@stacksjs/i18n'
 *
 * // Add translations
 * addTranslations('en', {
 *   greeting: 'Hello, {name}!',
 *   items: '{count} item | {count} items',
 * })
 *
 * // Use translations
 * t('greeting', { name: 'World' }) // "Hello, World!"
 * t('items', { count: 1 }) // "1 item"
 * t('items', { count: 5 }) // "5 items"
 *
 * // Format dates and numbers
 * formatDate(new Date(), 'long') // "January 8, 2026"
 * formatNumber(1234567.89) // "1,234,567.89"
 * formatCurrency(99.99, 'USD') // "$99.99"
 * ```
 */

/**
 * Userland-augmentable map of flat translation keys to their template strings.
 *
 * Declared at the package entry so `declare module '@stacksjs/i18n'` merges
 * into the exact interface `TranslationKey` and `InterpolationValuesFor` read.
 */
// eslint-disable-next-line ts/no-empty-object-type
export interface I18nMessages {}

export * from './translator'
export * from './formatter'
export * from './pluralization'
export * from './loader'
export * from './audit'
export * from './publish'
export * from './fetch-messages'
export * from './types'
export { useI18n } from './stx'

// Re-export the file-loading and type-generation surface from
// `@stacksjs/ts-i18n`. The library handles disk loading (YAML / TS /
// JSON), namespace resolution, and `.d.ts` codegen for translation
// keys; the Stacks-side translator/formatter sits on top of that
// data with locale management, ICU pluralization, and Intl-backed
// formatters. Importing both names from `@stacksjs/i18n` keeps the
// app side from caring which symbol comes from which package.
export {
  loadTranslations as loadTranslationsFromDisk,
  generateTypes as generateI18nTypes,
  generateTypesFromModule as generateI18nTypesFromModule,
  generateSampleConfig as generateI18nSampleConfig,
  writeOutputs as writeI18nOutputs,
  createTranslator as createSimpleTranslator,
} from '@stacksjs/ts-i18n'
export type { I18nConfig as TsI18nConfig, TranslationTree, TranslationValue } from '@stacksjs/ts-i18n'

// Re-export main functions for convenience
export {
  t,
  trans,
  tc,
  te,
  tm,
  setLocale,
  getLocale,
  addTranslations,
  loadTranslations,
  getAvailableLocales,
  hasTranslation,
  I18n,
  createI18n,
} from './translator'

export {
  ensureLocalesLoaded,
  resolveRequestLocale,
  applyRequestLocale,
  translatorFor,
  type LocaleTranslator,
} from './bootstrap'

export {
  createLocaleSwitchResponse,
  localizePath,
  matchLocale,
  stripLocalePrefix,
  type LocaleSwitchConfig,
} from './locale-switch'

export {
  formatDate,
  formatTime,
  formatDateTime,
  formatNumber,
  formatCurrency,
  formatPercent,
  formatRelativeTime,
  formatList,
  formatPlural,
} from './formatter'
