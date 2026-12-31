/**
 * Internationalized Formatting
 *
 * Provides locale-aware formatting for dates, numbers, currencies, and more.
 */

import { intlLocale } from './intl-locale'
import { getLocale } from './translator'
import type { LocaleCode, TextDirection } from './types'

// =============================================================================
// Date Formatting
// =============================================================================

export type DateStyle = 'full' | 'long' | 'medium' | 'short'
export type TimeStyle = 'full' | 'long' | 'medium' | 'short'
export type RelativeTimeStyle = 'long' | 'short' | 'narrow'
export type DisplayNameStyle = 'long' | 'short' | 'narrow'

/** Common ISO 4217 currency codes with literal autocomplete while accepting any currency code. */
export type CurrencyCode =
  | 'USD'
  | 'EUR'
  | 'GBP'
  | 'JPY'
  | 'CAD'
  | 'AUD'
  | 'CHF'
  | 'CNY'
  | 'INR'
  | 'BRL'
  | 'MXN'
  | 'KRW'
  | 'SEK'
  | 'NOK'
  | 'DKK'
  | 'PLN'
  | 'TRY'
  | 'ZAR'
  | 'SGD'
  | 'HKD'
  | 'NZD'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

/** Common ECMA-402 sanctioned units with literal autocomplete while accepting any unit identifier. */
export type IntlUnit =
  | 'second'
  | 'minute'
  | 'hour'
  | 'day'
  | 'week'
  | 'month'
  | 'year'
  | 'byte'
  | 'kilobyte'
  | 'megabyte'
  | 'gigabyte'
  | 'terabyte'
  | 'meter'
  | 'kilometer'
  | 'centimeter'
  | 'millimeter'
  | 'mile'
  | 'foot'
  | 'inch'
  | 'gram'
  | 'kilogram'
  | 'pound'
  | 'ounce'
  | 'celsius'
  | 'fahrenheit'
  | 'percent'
  | 'liter'
  | 'milliliter'
  | 'gallon'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export interface DateFormatOptions extends Intl.DateTimeFormatOptions {
  dateStyle?: DateStyle
  timeStyle?: TimeStyle
}

/**
 * Format a date
 */
export function formatDate(
  date: Date | number | string,
  style: DateStyle | DateFormatOptions = 'medium',
  locale?: LocaleCode,
): string {
  const targetLocale = intlLocale(locale || getLocale())
  const dateObj = toDate(date)

  const options: Intl.DateTimeFormatOptions = typeof style === 'string'
    ? { dateStyle: style }
    : style

  return new Intl.DateTimeFormat(targetLocale, inCalendarZone(date, options)).format(dateObj)
}

/**
 * Format a time
 */
export function formatTime(
  date: Date | number | string,
  style: TimeStyle | DateFormatOptions = 'short',
  locale?: LocaleCode,
): string {
  const targetLocale = intlLocale(locale || getLocale())
  const dateObj = toDate(date)

  const options: Intl.DateTimeFormatOptions = typeof style === 'string'
    ? { timeStyle: style }
    : style

  return new Intl.DateTimeFormat(targetLocale, inCalendarZone(date, options)).format(dateObj)
}

/**
 * Format a date and time
 */
export function formatDateTime(
  date: Date | number | string,
  dateStyle: DateStyle = 'medium',
  timeStyle: TimeStyle = 'short',
  locale?: LocaleCode,
): string {
  const targetLocale = intlLocale(locale || getLocale())
  const dateObj = toDate(date)

  return new Intl.DateTimeFormat(targetLocale, inCalendarZone(date, { dateStyle, timeStyle })).format(dateObj)
}

/**
 * Format relative time (e.g., "2 days ago", "in 3 hours")
 */
export function formatRelativeTime(
  date: Date | number | string,
  baseDate: Date | number | string = new Date(),
  style: RelativeTimeStyle = 'long',
  locale?: LocaleCode,
): string {
  const targetLocale = intlLocale(locale || getLocale())
  const dateObj = toMoment(date)
  const baseDateObj = toMoment(baseDate)

  const diffMs = dateObj.getTime() - baseDateObj.getTime()
  // Round the magnitude, not the signed value: Math.round(-1.5) is -1 but
  // Math.round(1.5) is 2, so 90 seconds ago read "1 minute ago" while 90
  // seconds ahead read "in 2 minutes".
  const round = (value: number): number => {
    const rounded = Math.sign(value) * Math.round(Math.abs(value))
    return rounded === 0 ? 0 : rounded
  }
  const diffSeconds = round(diffMs / 1000)
  const diffMinutes = round(diffSeconds / 60)
  const diffHours = round(diffMinutes / 60)
  const diffDays = round(diffHours / 24)
  const diffWeeks = round(diffDays / 7)
  const diffMonths = round(diffDays / 30)
  const diffYears = round(diffDays / 365)

  const rtf = new Intl.RelativeTimeFormat(targetLocale, { style })

  // Choose appropriate unit
  if (Math.abs(diffSeconds) < 60) {
    return rtf.format(diffSeconds, 'second')
  }

  if (Math.abs(diffMinutes) < 60) {
    return rtf.format(diffMinutes, 'minute')
  }

  if (Math.abs(diffHours) < 24) {
    return rtf.format(diffHours, 'hour')
  }

  if (Math.abs(diffDays) < 7) {
    return rtf.format(diffDays, 'day')
  }

  if (Math.abs(diffWeeks) < 4) {
    return rtf.format(diffWeeks, 'week')
  }

  if (Math.abs(diffMonths) < 12) {
    return rtf.format(diffMonths, 'month')
  }

  return rtf.format(diffYears, 'year')
}

// =============================================================================
// Number Formatting
// =============================================================================

export interface NumberFormatOptions extends Intl.NumberFormatOptions {
  compact?: boolean
  precision?: number
}

function buildIntlNumberOptions(options: NumberFormatOptions): Intl.NumberFormatOptions {
  const { compact, precision, ...rest } = options
  const formatOptions: Intl.NumberFormatOptions = { ...rest }

  if (compact) {
    formatOptions.notation = 'compact'
    formatOptions.compactDisplay = 'short'
  }

  if (precision !== undefined) {
    formatOptions.minimumFractionDigits = precision
    formatOptions.maximumFractionDigits = precision
  }

  return formatOptions
}

/**
 * Format a number
 */
export function formatNumber(
  value: number,
  options: NumberFormatOptions = {},
  locale?: LocaleCode,
): string {
  const targetLocale = intlLocale(locale || getLocale())
  return new Intl.NumberFormat(targetLocale, buildIntlNumberOptions(options)).format(value)
}

/**
 * Format a currency value
 */
export function formatCurrency(
  value: number,
  currency: CurrencyCode = 'USD',
  options: Omit<NumberFormatOptions, 'style' | 'currency'> = {},
  locale?: LocaleCode,
): string {
  const targetLocale = intlLocale(locale || getLocale())

  return new Intl.NumberFormat(targetLocale, {
    style: 'currency',
    currency,
    ...buildIntlNumberOptions(options),
  }).format(value)
}

/**
 * Format a percentage
 */
export function formatPercent(
  value: number,
  options: Omit<NumberFormatOptions, 'style'> = {},
  locale?: LocaleCode,
): string {
  const targetLocale = intlLocale(locale || getLocale())

  return new Intl.NumberFormat(targetLocale, {
    style: 'percent',
    ...buildIntlNumberOptions(options),
  }).format(value)
}

/**
 * Format a number with units (e.g., "5 kilograms", "10 miles")
 */
export function formatUnit(
  value: number,
  unit: IntlUnit,
  unitDisplay: DisplayNameStyle = 'short',
  locale?: LocaleCode,
): string {
  const targetLocale = intlLocale(locale || getLocale())

  return new Intl.NumberFormat(targetLocale, {
    style: 'unit',
    unit,
    unitDisplay,
  }).format(value)
}

/**
 * Format bytes to human-readable format
 */
export function formatBytes(
  bytes: number,
  decimals = 2,
  locale?: LocaleCode,
): string {
  const targetLocale = intlLocale(locale || getLocale())

  if (!Number.isFinite(bytes) || bytes === 0) return '0 B'

  const sign = bytes < 0 ? '-' : ''
  const absBytes = Math.abs(bytes)
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB']
  let i = absBytes < 1 ? 0 : Math.min(sizes.length - 1, Math.floor(Math.log(absBytes) / Math.log(k)))

  let value = absBytes / k ** i
  const maxDecimals = Number.isFinite(decimals) ? Math.max(0, Math.min(20, Math.floor(decimals))) : 2
  // The unit is picked before rounding, so 1,048,575 bytes printed "1,024 KB".
  // Step up once rounding reaches the next unit.
  if (i < sizes.length - 1 && Number(value.toFixed(maxDecimals)) >= k) {
    i++
    value /= k
  }

  const formatted = new Intl.NumberFormat(targetLocale, {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxDecimals,
  }).format(value)

  return `${sign}${formatted} ${sizes[i]}`
}

// =============================================================================
// List Formatting
// =============================================================================

export type ListType = 'conjunction' | 'disjunction' | 'unit'
export type ListStyle = 'long' | 'short' | 'narrow'

/**
 * Format a list of items
 */
export function formatList(
  items: readonly string[],
  type: ListType = 'conjunction',
  style: ListStyle = 'long',
  locale?: LocaleCode,
): string {
  const targetLocale = intlLocale(locale || getLocale())

  return new Intl.ListFormat(targetLocale, { type, style }).format(items)
}

// =============================================================================
// Plural Formatting
// =============================================================================

/**
 * Get the plural category for a number
 */
export function formatPlural(
  value: number,
  locale?: LocaleCode,
): Intl.LDMLPluralRule {
  const targetLocale = intlLocale(locale || getLocale())
  const pr = new Intl.PluralRules(targetLocale)
  return pr.select(value)
}

/**
 * Select from plural options based on a number
 */
export function selectPlural<T>(
  value: number,
  options: Partial<Record<Intl.LDMLPluralRule, T>> & { other: T },
  locale?: LocaleCode,
): T {
  const category = formatPlural(value, locale)
  return options[category] ?? options.other
}

// =============================================================================
// Display Names
// =============================================================================

export type DisplayNameType = 'language' | 'region' | 'script' | 'currency' | 'calendar' | 'dateTimeField'

/**
 * Get display name for a code
 */
export function getDisplayName(
  code: string,
  type: DisplayNameType = 'language',
  style: DisplayNameStyle = 'long',
  locale?: LocaleCode,
): string | undefined {
  const targetLocale = intlLocale(locale || getLocale())

  try {
    const dn = new Intl.DisplayNames(targetLocale, { type, style })
    return dn.of(code)
  }
  catch {
    return undefined
  }
}

/**
 * Get language name
 */
export function getLanguageName(
  languageCode: LocaleCode,
  locale?: LocaleCode,
): string | undefined {
  return getDisplayName(languageCode, 'language', 'long', locale)
}

/**
 * Get region/country name
 */
export function getRegionName(
  regionCode: string,
  locale?: LocaleCode,
): string | undefined {
  return getDisplayName(regionCode, 'region', 'long', locale)
}

/**
 * Get currency name
 */
export function getCurrencyName(
  currencyCode: CurrencyCode,
  locale?: LocaleCode,
): string | undefined {
  return getDisplayName(currencyCode, 'currency', 'long', locale)
}

// =============================================================================
// Collation
// =============================================================================

/**
 * Compare strings in a locale-aware manner
 */
export function compareStrings(
  a: string,
  b: string,
  options: Intl.CollatorOptions = {},
  locale?: LocaleCode,
): number {
  const targetLocale = intlLocale(locale || getLocale())
  const collator = new Intl.Collator(targetLocale, options)
  return collator.compare(a, b)
}

/**
 * Sort an array of strings in locale-aware order
 */
export function sortStrings(
  strings: readonly string[],
  options: Intl.CollatorOptions = {},
  locale?: LocaleCode,
): string[] {
  const targetLocale = intlLocale(locale || getLocale())
  const collator = new Intl.Collator(targetLocale, options)
  return [...strings].sort((a, b) => collator.compare(a, b))
}

// =============================================================================
// Helpers
// =============================================================================

const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/

function isCalendarDate(date: Date | number | string): date is string {
  return typeof date === 'string' && CALENDAR_DATE.test(date)
}

/**
 * A date with no time (`2026-12-22`) is a day, not a moment. It parses as
 * midnight UTC, so formatting it in a zone west of there printed the day
 * before. It is formatted in UTC, whatever zone the reader is in.
 */
function inCalendarZone(date: Date | number | string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormatOptions {
  return isCalendarDate(date) ? { ...options, timeZone: 'UTC' } : options
}

/** Where a date falls on the clock: a day with no time starts at local midnight. */
function toMoment(date: Date | number | string): Date {
  return isCalendarDate(date) ? new Date(`${date}T00:00:00`) : toDate(date)
}

/**
 * Convert various date formats to Date object
 */
function toDate(date: Date | number | string): Date {
  if (date instanceof Date) return date
  if (typeof date === 'number') return new Date(date)

  return new Date(date)
}

/**
 * Get the text direction for a locale
 */
export function getTextDirection(locale?: LocaleCode): TextDirection {
  const targetLocale = intlLocale(locale || getLocale())
  // `ar_SA` as well as `ar-SA`: the translator accepts both spellings.
  const lang = (targetLocale.split(/[-_]/)[0] ?? targetLocale).toLowerCase()

  // RTL languages
  const rtlLanguages = ['ar', 'he', 'fa', 'ur', 'yi', 'ps', 'sd', 'ug', 'ku', 'ckb']

  return rtlLanguages.includes(lang) ? 'rtl' : 'ltr'
}

/**
 * Check if a locale uses RTL text direction
 */
export function isRTL(locale?: LocaleCode): boolean {
  return getTextDirection(locale) === 'rtl'
}
