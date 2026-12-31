/**
 * Pluralization Rules
 *
 * Implements CLDR plural rules for various languages.
 * @see https://cldr.unicode.org/index/cldr-spec/plural-rules
 */

import { intlLocale } from './intl-locale'

export type PluralCategory = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other'

export type PluralRule = (_n: number) => PluralCategory

/**
 * Get the plural category for a number in a given locale
 */
export function getPluralCategory(n: number, locale: string): PluralCategory {
  const rule = getPluralRule(locale)
  return rule(n)
}

/** Rules given with {@link addPluralRule}, by base language. They win over the runtime's. */
const customRules: Record<string, PluralRule> = Object.create(null) as Record<string, PluralRule>

/** `Intl.PluralRules` per locale, or null where the runtime has no plural data for it. */
const runtimeRules = new Map<string, Intl.PluralRules | null>()
const MAX_RUNTIME_RULES = 512

function baseLanguage(locale: string): string {
  return locale.split(/[-_]/)[0]?.toLowerCase() ?? locale.toLowerCase()
}

/**
 * The runtime's CLDR rules for `locale`. Only for a locale it has plural data
 * for: any other falls back to CLDR's root rules, which say `other` for
 * everything, and that would hide an unknown language behind a working one.
 */
function runtimeRule(name: string): Intl.PluralRules | null {
  const locale = intlLocale(name)

  if (!runtimeRules.has(locale)) {
    let rules: Intl.PluralRules | null = null

    try {
      if (Intl.PluralRules.supportedLocalesOf([locale]).length)
        rules = new Intl.PluralRules(locale)
    }
    catch {
      // Not a well-formed locale tag.
    }

    if (runtimeRules.size >= MAX_RUNTIME_RULES) {
      const oldest = runtimeRules.keys().next().value
      if (oldest !== undefined)
        runtimeRules.delete(oldest)
    }

    runtimeRules.set(locale, rules)
  }

  return runtimeRules.get(locale) ?? null
}

/**
 * Get the plural rule function for a locale: one added with
 * {@link addPluralRule}, else the runtime's CLDR rules (`Intl.PluralRules`)
 * for the full locale (`pt` and `pt-PT` differ), else `other` for everything.
 *
 * The rules used to be a hand-written table of 33 languages. 19 others were
 * missing from it and said `other` even for 1 (Catalan, Croatian, Serbian,
 * Bulgarian, `nb` for Norwegian...), and several it had disagreed with CLDR
 * (Hebrew's `two`, Latvian's `zero`, Portuguese 0, most fractions).
 */
export function getPluralRule(locale: string): PluralRule {
  const custom = customRules[baseLanguage(locale)]
  if (custom)
    return custom

  const rules = runtimeRule(locale) ?? runtimeRule(baseLanguage(locale))
  if (rules)
    return n => rules.select(n) as PluralCategory

  // Default to 'other' for unknown locales
  return () => 'other'
}

/**
 * The categories a three-part string names in a language that has one, few
 * and a third integer form but no zero or two: `one | few | many` (Russian,
 * Polish, Ukrainian, Czech) or `one | few | other` (Croatian, Serbian).
 * Null for every other language, where three parts are zero | one | other.
 */
function threeFormCategories(locale: string): [PluralCategory, PluralCategory, PluralCategory] | null {
  if (customRules[baseLanguage(locale)])
    return null

  const rules = runtimeRule(locale) ?? runtimeRule(baseLanguage(locale))
  const categories = new Set(rules?.resolvedOptions().pluralCategories ?? [])
  if (!categories.has('one') || !categories.has('few') || categories.has('zero') || categories.has('two'))
    return null

  return ['one', 'few', categories.has('many') ? 'many' : 'other']
}

/**
 * Parse a plural string into its forms
 *
 * Supports formats:
 * - "one | other" (simple)
 * - "zero | one | other" (with zero)
 * - "{0} item | {0} items" (with placeholders)
 * - "no items | one item | {n} items" (with special forms)
 *
 * Given a `locale` whose plural rules have one, few and many (or other) but
 * no zero, three parts are read as those three forms instead.
 */
export function parsePluralForms(
  str: string,
  separator = '|',
  locale?: string,
): Map<PluralCategory, string> {
  const parts = str.split(separator).map(s => s.trim())
  const forms = new Map<PluralCategory, string>()

  if (parts.length === 1) {
    forms.set('other', parts[0] ?? '')
  }
  else if (parts.length === 2) {
    forms.set('one', parts[0] ?? '')
    forms.set('other', parts[1] ?? '')
  }
  else if (parts.length === 3 && locale && threeFormCategories(locale)) {
    // In Russian, Ukrainian, Polish, Croatian... three forms are the
    // language's own one | few | many (Laravel indexes them that way), not
    // zero | one | other: "файл | файла | файлов" read 1 as "файла".
    const [one, few, third] = threeFormCategories(locale)!
    forms.set(one, parts[0] ?? '')
    forms.set(few, parts[1] ?? '')
    forms.set(third, parts[2] ?? '')
    forms.set('other', parts[2] ?? '')
  }
  else if (parts.length === 3) {
    forms.set('zero', parts[0] ?? '')
    forms.set('one', parts[1] ?? '')
    forms.set('other', parts[2] ?? '')
  }
  else if (parts.length === 4) {
    // 4-part Slavic / extended format: one | few | many | other
    const categories: PluralCategory[] = ['one', 'few', 'many', 'other']

    for (let i = 0; i < categories.length; i++) {
      forms.set(categories[i]!, parts[i] ?? '')
    }
  }
  else if (parts.length === 5) {
    // 5-part extended format: zero | one | few | many | other
    const categories: PluralCategory[] = ['zero', 'one', 'few', 'many', 'other']

    for (let i = 0; i < categories.length; i++) {
      forms.set(categories[i]!, parts[i] ?? '')
    }
  }
  else if (parts.length >= 6) {
    // 6-part full CLDR format: zero | one | two | few | many | other
    const categories: PluralCategory[] = ['zero', 'one', 'two', 'few', 'many', 'other']

    for (let i = 0; i < categories.length; i++) {
      forms.set(categories[i]!, parts[i] ?? '')
    }
  }

  return forms
}

/**
 * Select the appropriate plural form for a count.
 *
 * A count of 0 takes the string's zero form when it has one: the first of
 * `"no items | one item | {count} items"`, which is what a three-part string
 * is for. It used to go by CLDR category alone, and English has no `zero`
 * category, so 0 read "0 items" and the zero form was never shown. In a
 * language whose CLDR rules have a `zero` category (Latvian, Arabic, Welsh)
 * 0 is in it anyway, so nothing changes there.
 */
export function selectPluralForm(
  forms: Map<PluralCategory, string>,
  count: number,
  locale: string,
): string {
  if (count === 0 && forms.has('zero'))
    return forms.get('zero')!

  const category = getPluralCategory(count, locale)

  // Try exact category first
  if (forms.has(category)) {
    return forms.get(category)!
  }

  // Fall back to 'other'
  if (forms.has('other')) {
    return forms.get('other')!
  }

  // Last resort: return first available form
  const first = forms.values().next()
  return first.done ? '' : first.value
}

export interface ExplicitPluralRule {
  min: number
  max: number
  template: string
}

const EXPLICIT_EXACT_RE = /^\{(-?\d+(?:\.\d+)?)\}\s*([\s\S]*)$/
const EXPLICIT_RANGE_RE = /^\[(\*|-?\d+(?:\.\d+)?)\s*,\s*(\*|-?\d+(?:\.\d+)?)\]\s*([\s\S]*)$/

/**
 * Parse a single Laravel-style explicit plural condition segment:
 * - `{0} None` (exact match)
 * - `[1,19] Some` (inclusive range)
 * - `[20,*] Many` (open upper bound)
 * - `[*,0] Negative` (open lower bound)
 *
 * Returns `null` when the segment has no explicit condition prefix.
 */
export function parseExplicitPluralRule(segment: string): ExplicitPluralRule | null {
  const trimmed = segment.trim()

  const exactMatch = EXPLICIT_EXACT_RE.exec(trimmed)

  if (exactMatch) {
    const num = Number(exactMatch[1])
    if (Number.isFinite(num)) {
      return { min: num, max: num, template: exactMatch[2]!.trim() }
    }
  }

  const rangeMatch = EXPLICIT_RANGE_RE.exec(trimmed)

  if (rangeMatch) {
    const rawMin = rangeMatch[1]!
    const rawMax = rangeMatch[2]!
    const min = rawMin === '*' ? Number.NEGATIVE_INFINITY : Number(rawMin)
    const max = rawMax === '*' ? Number.POSITIVE_INFINITY : Number(rawMax)
    if (!Number.isNaN(min) && !Number.isNaN(max)) {
      return { min, max, template: rangeMatch[3]!.trim() }
    }
  }

  return null
}

/**
 * Select the appropriate plural template from a full plural message string.
 *
 * Supports both Laravel `trans_choice` explicit count/range expressions
 * (e.g. `{0} None|[1,19] Some|[20,*] Many`, `[*,0] Negative|{1} One|[2,*] Multiple`)
 * and standard CLDR positional pipe syntax (`one | other`, `zero | one | other`).
 */
export function selectPluralMessage(
  message: string,
  count: number,
  locale: string,
  separator = '|',
): string {
  const sep = separator || '|'
  const segments = message.split(sep).map(s => s.trim())
  const explicitRules: ExplicitPluralRule[] = []
  const positionalSegments: string[] = []

  for (const segment of segments) {
    const rule = parseExplicitPluralRule(segment)

    if (rule) {
      explicitRules.push(rule)
    }
    else {
      positionalSegments.push(segment)
    }
  }

  // First check explicit Laravel count/range rules in declaration order.
  for (const rule of explicitRules) {
    if (count >= rule.min && count <= rule.max) {
      return rule.template
    }
  }

  // Fall back to CLDR positional selection for any non-explicit segments.
  if (positionalSegments.length > 0) {
    const forms = parsePluralForms(positionalSegments.join(sep), sep, locale)
    return selectPluralForm(forms, count, locale)
  }

  // All segments had explicit rules and none matched: fall back to the last rule's template.
  return explicitRules.length > 0 ? explicitRules[explicitRules.length - 1]!.template : ''
}

/**
 * Languages given their own rule with {@link addPluralRule}. Every language
 * the runtime has CLDR plural data for is supported as well; ask
 * {@link hasPluralRule} about one.
 */
export function getSupportedPluralLocales(): string[] {
  return Object.keys(customRules)
}

/**
 * Whether `locale` has plural rules: its own from {@link addPluralRule}, or
 * the runtime's CLDR data for its language.
 */
export function hasPluralRule(locale: string): boolean {
  const lang = baseLanguage(locale)
  return lang in customRules || runtimeRule(lang) !== null
}

/**
 * Add a custom plural rule for a locale's language. It wins over the
 * runtime's CLDR rules for every locale of that language.
 */
export function addPluralRule(locale: string, rule: PluralRule): void {
  customRules[baseLanguage(locale)] = rule
}
