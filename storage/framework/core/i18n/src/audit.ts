import type { TranslationMessages, Translations } from './types'
import { loadFromDirectorySync } from './loader'

export interface TranslationAuditOptions {
  /** Reference locale to compare all other locales against. Defaults to `'en'` (or the first locale alphabetically). */
  baseLocale?: string
  /** When true, empty/whitespace-only string values are not flagged as issues. Default: `false`. */
  ignoreEmpty?: boolean
  /** File extensions when `source` is a directory path. Default: `['.json', '.yaml', '.yml']`. */
  extensions?: string[]
  /** Load nested namespace directories recursively when `source` is a directory path. Default: `true`. */
  recursive?: boolean
}

export interface PlaceholderMismatch {
  key: string
  expected: string[]
  actual: string[]
}

export interface LocaleAuditEntry {
  locale: string
  missing: string[]
  extra: string[]
  empty: string[]
  placeholderMismatches: PlaceholderMismatch[]
}

export interface TranslationAuditReport {
  baseLocale: string
  locales: string[]
  totalBaseKeys: number
  entries: Record<string, LocaleAuditEntry>
  hasIssues: boolean
}

function flattenMessages(messages: TranslationMessages, prefix = '', out: Map<string, string> = new Map()): Map<string, string> {
  for (const [key, value] of Object.entries(messages)) {
    const fullKey = prefix ? `${prefix}.${key}` : key

    if (typeof value === 'string') {
      out.set(fullKey, value)
    }
    else if (value && typeof value === 'object' && !Array.isArray(value)) {
      flattenMessages(value as TranslationMessages, fullKey, out)
    }
  }

  return out
}

function extractPlaceholders(template: string): string[] {
  const names = new Set<string>()

  for (const match of template.matchAll(/\{([a-zA-Z0-9_.-]+)\}/g)) {
    if (match[1])
      names.add(match[1])
  }

  return [...names].sort()
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length)
    return false

  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i])
      return false
  }

  return true
}

/**
 * Audit translation parity across locales against a base locale.
 *
 * Accepts either an in-memory `Translations` map or a directory path (loaded
 * synchronously via `loadFromDirectorySync`). Reports missing keys, extra keys,
 * empty values, and `{placeholder}` mismatches per locale.
 */
export function auditTranslations(
  source: Translations | string,
  options: TranslationAuditOptions = {},
): TranslationAuditReport {
  const translations: Translations = typeof source === 'string'
    ? loadFromDirectorySync({
        directory: source,
        extensions: options.extensions ?? ['.json', '.yaml', '.yml'],
        recursive: options.recursive ?? true,
        register: false,
      })
    : source

  const locales = Object.keys(translations).sort()
  if (locales.length === 0) {
    return {
      baseLocale: options.baseLocale ?? 'en',
      locales: [],
      totalBaseKeys: 0,
      entries: {},
      hasIssues: false,
    }
  }

  const baseLocale = options.baseLocale && Object.hasOwn(translations, options.baseLocale)
    ? options.baseLocale
    : (Object.hasOwn(translations, 'en') ? 'en' : locales[0]!)

  const baseMap = flattenMessages(translations[baseLocale] ?? {})
  const baseKeys = [...baseMap.keys()].sort()
  const basePlaceholders = new Map<string, string[]>()
  for (const [key, value] of baseMap.entries())
    basePlaceholders.set(key, extractPlaceholders(value))

  const entries: Record<string, LocaleAuditEntry> = {}
  let hasIssues = false

  for (const locale of locales) {
    const flat = flattenMessages(translations[locale] ?? {})
    const missing: string[] = []
    const extra: string[] = []
    const empty: string[] = []
    const placeholderMismatches: PlaceholderMismatch[] = []

    if (locale !== baseLocale) {
      for (const key of baseKeys) {
        if (!flat.has(key))
          missing.push(key)
      }

      for (const key of [...flat.keys()].sort()) {
        if (!baseMap.has(key))
          extra.push(key)
      }
    }

    for (const [key, value] of [...flat.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (!options.ignoreEmpty && value.trim().length === 0)
        empty.push(key)

      if (locale !== baseLocale && baseMap.has(key)) {
        const expected = basePlaceholders.get(key) ?? []
        const actual = extractPlaceholders(value)
        if (!arraysEqual(expected, actual))
          placeholderMismatches.push({ key, expected, actual })
      }
    }

    if (missing.length > 0 || extra.length > 0 || empty.length > 0 || placeholderMismatches.length > 0)
      hasIssues = true

    entries[locale] = { locale, missing, extra, empty, placeholderMismatches }
  }

  return {
    baseLocale,
    locales,
    totalBaseKeys: baseKeys.length,
    entries,
    hasIssues,
  }
}
