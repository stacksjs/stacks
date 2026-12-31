import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Laravel 11/12 `Number` helper (exported as `NumberHelper` and `Num` so it
 * never shadows the global JavaScript `Number` constructor).
 */

const ONES = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
]

const TENS = [
  '', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety',
]

const SCALES: ReadonlyArray<[number, string]> = [
  [1_000_000_000_000_000, 'quadrillion'],
  [1_000_000_000_000, 'trillion'],
  [1_000_000_000, 'billion'],
  [1_000_000, 'million'],
  [1_000, 'thousand'],
]

const ORDINAL_EXCEPTIONS: Record<string, string> = {
  one: 'first',
  two: 'second',
  three: 'third',
  five: 'fifth',
  eight: 'eighth',
  nine: 'ninth',
  twelve: 'twelfth',
}

function spellIntegerBelowThousand(n: number): string {
  if (n < 20)
    return ONES[n]!

  if (n < 100) {
    const tens = Math.floor(n / 10)
    const rem = n % 10
    return rem === 0 ? TENS[tens]! : `${TENS[tens]}-${ONES[rem]}`
  }

  const hundreds = Math.floor(n / 100)
  const rem = n % 100
  return rem === 0
    ? `${ONES[hundreds]} hundred`
    : `${ONES[hundreds]} hundred ${spellIntegerBelowThousand(rem)}`
}

function spellInteger(n: number): string {
  if (n === 0)
    return 'zero'

  if (n < 0)
    return `minus ${spellInteger(Math.abs(n))}`

  const parts: string[] = []
  let remaining = Math.floor(n)

  for (const [scaleValue, scaleName] of SCALES) {
    if (remaining >= scaleValue) {
      const count = Math.floor(remaining / scaleValue)
      remaining = remaining % scaleValue
      parts.push(`${spellInteger(count)} ${scaleName}`)
    }
  }

  if (remaining > 0) {
    parts.push(spellIntegerBelowThousand(remaining))
  }

  return parts.join(' ')
}

function wordToOrdinal(word: string): string {
  if (ORDINAL_EXCEPTIONS[word])
    return ORDINAL_EXCEPTIONS[word]!
  if (word.endsWith('y'))
    return `${word.slice(0, -1)}ieth`

  return `${word}th`
}

function spellNumberEnglish(value: number): string {
  if (!Number.isFinite(value))
    return String(value)

  if (value < 0)
    return `minus ${spellNumberEnglish(Math.abs(value))}`

  const str = String(value)
  if (!str.includes('.') || str.includes('e')) {
    return spellInteger(Math.trunc(value))
  }

  const [intPart, decPart] = str.split('.')
  const intWords = spellInteger(Number(intPart))
  const decWords = decPart!.split('').map(d => ONES[Number(d)]!).join(' ')
  return `${intWords} point ${decWords}`
}

function spellOrdinalEnglish(value: number): string {
  if (!Number.isFinite(value))
    return String(value)

  const truncated = Math.trunc(value)
  const cardinal = spellInteger(truncated)

  // Convert the final word (or hyphenated suffix) to ordinal form.
  const spaceIdx = cardinal.lastIndexOf(' ')
  const prefix = spaceIdx === -1 ? '' : cardinal.slice(0, spaceIdx + 1)
  const lastToken = spaceIdx === -1 ? cardinal : cardinal.slice(spaceIdx + 1)

  const hyphenIdx = lastToken.lastIndexOf('-')

  if (hyphenIdx !== -1) {
    const lead = lastToken.slice(0, hyphenIdx + 1)
    const tail = lastToken.slice(hyphenIdx + 1)
    return `${prefix}${lead}${wordToOrdinal(tail)}`
  }

  return `${prefix}${wordToOrdinal(lastToken)}`
}

function buildNumberFormatOptions(
  precision?: number,
  maxPrecision?: number,
): Intl.NumberFormatOptions {
  // A value that rounds to zero is zero: without this, -0.0001 at two digits
  // printed as `-0.00`, and a -0.001 percentage as `-0%`.
  const options: Intl.NumberFormatOptions = { signDisplay: 'negative' }

  if (maxPrecision !== undefined) {
    options.minimumFractionDigits = precision ?? 0
    options.maximumFractionDigits = Math.max(options.minimumFractionDigits, maxPrecision)
  }
  else if (precision !== undefined) {
    options.minimumFractionDigits = precision
    options.maximumFractionDigits = precision
  }

  return options
}

let currentLocale = 'en'
const localeStorage = new AsyncLocalStorage<string>()

function activeLocale(): string {
  return localeStorage.getStore() ?? currentLocale
}

export class NumberHelper {
  /** Set the default locale used by `NumberHelper` formatting methods. */
  static useLocale(locale: string): void {
    currentLocale = locale
  }

  /** Get the currently active default locale. */
  static defaultLocale(): string {
    return activeLocale()
  }

  /**
   * Execute `callback` using a temporary locale isolated via `AsyncLocalStorage`,
   * so concurrent async scopes never clobber one another.
   */
  static withLocale<T>(locale: string, callback: () => T): T {
    return localeStorage.run(locale, callback)
  }

  /** Format a number using `Intl.NumberFormat` with optional precision & locale. */
  static format(
    number: number,
    precision?: number,
    maxPrecision?: number,
    locale?: string,
  ): string {
    const options = buildNumberFormatOptions(precision, maxPrecision)
    return new Intl.NumberFormat(locale ?? activeLocale(), options).format(number)
  }

  /** Format a number as a percentage (e.g. `10` -> `'10%'`, `10.123, 0, 2` -> `'10.12%'`). */
  static percentage(
    number: number,
    precision = 0,
    maxPrecision?: number,
    locale?: string,
  ): string {
    const options: Intl.NumberFormatOptions = {
      style: 'percent',
      ...buildNumberFormatOptions(precision, maxPrecision),
    }
    return new Intl.NumberFormat(locale ?? activeLocale(), options).format(number / 100)
  }

  /** Format a number as currency (default `'USD'`). */
  static currency(
    number: number,
    inCurrency = 'USD',
    locale?: string,
    precision?: number,
  ): string {
    const options: Intl.NumberFormatOptions = {
      style: 'currency',
      currency: inCurrency,
      // -0.004 is $0.00, not -$0.00.
      signDisplay: 'negative',
    }

    if (precision !== undefined) {
      options.minimumFractionDigits = precision
      options.maximumFractionDigits = precision
    }

    return new Intl.NumberFormat(locale ?? activeLocale(), options).format(number)
  }

  /** Format a byte count into a human-readable file size (1024-based units). */
  static fileSize(
    bytes: number,
    precision = 0,
    maxPrecision?: number,
  ): string {
    const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB']
    const negative = bytes < 0
    let value = Math.abs(bytes)
    let unitIndex = 0

    while (value >= 1024 && unitIndex < units.length - 1) {
      value /= 1024
      unitIndex++
    }

    const formatted = NumberHelper.format(negative ? -value : value, precision, maxPrecision)
    return `${formatted} ${units[unitIndex]}`
  }

  /** Abbreviate a large number (e.g. `1000` -> `'1K'`, `1_500_000` -> `'1.5M'`). */
  static abbreviate(
    number: number,
    precision = 0,
    maxPrecision?: number,
  ): string {
    return NumberHelper.forHumans(number, precision, maxPrecision, true)
  }

  /**
   * Convert a number to a human-readable string (e.g. `'1 thousand'`,
   * `'2.5 million'`, or abbreviated `'1K'`, `'2.5M'`).
   */
  static forHumans(
    number: number,
    precision = 0,
    maxPrecision?: number,
    abbreviate = false,
  ): string {
    const units: ReadonlyArray<[number, string, string]> = [
      [1_000_000_000_000_000, 'Q', 'quadrillion'],
      [1_000_000_000_000, 'T', 'trillion'],
      [1_000_000_000, 'B', 'billion'],
      [1_000_000, 'M', 'million'],
      [1_000, 'K', 'thousand'],
    ]

    const abs = Math.abs(number)

    for (const [threshold, shortUnit, longUnit] of units) {
      if (abs >= threshold) {
        const scaled = number / threshold
        const formatted = NumberHelper.format(scaled, precision, maxPrecision)
        return abbreviate ? `${formatted}${shortUnit}` : `${formatted} ${longUnit}`
      }
    }

    return NumberHelper.format(number, precision, maxPrecision)
  }

  /**
   * Format a number with its English ordinal suffix (e.g. `1 -> '1st'`, `22 -> '22nd'`).
   * The suffix is English in every locale; `locale` is accepted for signature
   * compatibility and does not change it.
   */
  static ordinal(number: number, locale?: string): string {
    if (!Number.isFinite(number))
      return String(number)

    const intVal = Math.trunc(number)
    // The suffixes are English, so the category has to be English too: under
    // German or French rules every number is `other`, which gave `1th`.
    const rules = new Intl.PluralRules('en', { type: 'ordinal' })
    const category = rules.select(Math.abs(intVal))
    const suffixes: Record<string, string> = {
      one: 'st',
      two: 'nd',
      few: 'rd',
      other: 'th',
    }
    const suffix = suffixes[category] ?? 'th'
    return `${intVal}${suffix}`
  }

  /**
   * Spell out a number in words (e.g. `42 -> 'forty-two'`).
   * Optional `after` and `until` bounds fall back to numeric formatting outside
   * the specified range, matching Laravel's `Number::spell()`.
   */
  static spell(
    number: number,
    locale?: string,
    after?: number,
    until?: number,
  ): string {
    if (after !== undefined && number <= after)
      return NumberHelper.format(number, undefined, undefined, locale)

    if (until !== undefined && number >= until)
      return NumberHelper.format(number, undefined, undefined, locale)

    return spellNumberEnglish(number)
  }

  /** Spell out a number as an ordinal word (e.g. `1 -> 'first'`, `21 -> 'twenty-first'`). */
  // eslint-disable-next-line unused-imports/no-unused-vars
  static spellOrdinal(number: number, locale?: string): string {
    return spellOrdinalEnglish(number)
  }

  /** Clamp `number` inclusively between `min` and `max`. */
  static clamp(number: number, min: number, max: number): number {
    return Math.min(Math.max(number, min), max)
  }

  /**
   * Split a range into `[lower, upper]` pairs stepping by `by`.
   *
   * Example: `Num.pairs(25, 10)` -> `[[0, 9], [10, 19], [20, 25]]`.
   */
  static pairs(to: number, by: number, start = 0, offset = 1): Array<[number, number]> {
    if (!Number.isFinite(by) || by <= 0)
      throw new RangeError(`Step "by" must be a positive finite number, got ${by}.`)
    if (!Number.isFinite(to) || !Number.isFinite(start))
      throw new RangeError('Bounds "start" and "to" must be finite numbers.')
    if (!Number.isFinite(offset))
      throw new RangeError(`Offset must be a finite number, got ${offset}.`)

    const output: Array<[number, number]> = []

    for (let lower = start; lower < to;) {
      let upper = lower + by - offset
      if (upper > to)
        upper = to
      output.push([lower, upper])
      const nextLower = lower + by
      if (nextLower <= lower)
        break

      lower = nextLower
    }

    return output
  }

  /** Remove unnecessary trailing decimal zeroes from a number. */
  static trim(number: number): number {
    return Number(String(number))
  }
}

/** Short alias for `NumberHelper` that does not shadow global `Number`. */
export const Num: typeof NumberHelper = NumberHelper
