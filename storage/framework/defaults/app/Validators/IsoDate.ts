import { defineValidator } from '@stacksjs/validation'

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const RELATIVE_MODES = new Set(['past', 'future', 'not-past', 'not-future'])

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

function daysInMonth(year: number, month: number): number {
  if (month === 2)
    return isLeapYear(year) ? 29 : 28

  if (month === 4 || month === 6 || month === 9 || month === 11)
    return 30

  return 31
}

function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_PATTERN.exec(value)
  if (!match)
    return false

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12)
    return false

  if (day < 1 || day > daysInMonth(year, month))
    return false

  return true
}

function todayUtcIsoDate(): string {
  return new Date().toISOString().slice(0, 10)
}

/**
 * Built-in strict ISO 8601 calendar date validator (`date: 'IsoDate'`,
 * `'iso-date'`, `'IsoDate:future'`, `'IsoDate:past'`, `'IsoDate:not-past'`,
 * `'IsoDate:not-future'`, or `'IsoDate:2020-01-01,2030-12-31'`).
 *
 * Trims whitespace, enforces `YYYY-MM-DD`, and checks real Gregorian calendar
 * bounds including leap years (rejecting dates like `2025-02-29` or
 * `2026-04-31`). Optional positional arguments enforce relative UTC-today
 * bounds or an inclusive `min,max` ISO date range.
 */
export default defineValidator({
  name: 'IsoDate',
  description: 'ISO 8601 calendar date (YYYY-MM-DD)',
  example: '2026-04-15',
  rule: schema => schema.string().required(),

  transform: value => value.trim(),

  validate(value, { field, args }) {
    const first = args[0]?.trim().toLowerCase()
    const second = args[1]?.trim()

    let mode: string | undefined
    let minDate: string | undefined
    let maxDate: string | undefined

    if (first && RELATIVE_MODES.has(first)) {
      if (second)
        throw new Error(`[validation] IsoDate validator mode "${first}" does not accept a second argument.`)

      mode = first
    }
    else {
      const rawMin = args[0]?.trim()

      if (rawMin) {
        if (!isValidIsoDate(rawMin))
          throw new Error(`[validation] IsoDate validator received invalid minimum date or mode "${rawMin}".`)

        minDate = rawMin
      }

      if (second) {
        if (!isValidIsoDate(second))
          throw new Error(`[validation] IsoDate validator received invalid maximum date "${second}".`)

        maxDate = second
      }

      if (minDate && maxDate && minDate > maxDate)
        throw new Error(`[validation] IsoDate validator minimum date (${minDate}) cannot be after maximum date (${maxDate}).`)
    }

    if (!isValidIsoDate(value))
      return `The ${field} must be a valid ISO date in YYYY-MM-DD format.`

    if (mode) {
      const today = todayUtcIsoDate()
      if (mode === 'past' && value >= today)
        return `The ${field} must be a date before today.`

      if (mode === 'future' && value <= today)
        return `The ${field} must be a date after today.`

      if (mode === 'not-past' && value < today)
        return `The ${field} must be today or a future date.`

      if (mode === 'not-future' && value > today)
        return `The ${field} must be today or a past date.`
    }

    if (minDate && value < minDate)
      return `The ${field} must be on or after ${minDate}.`

    if (maxDate && value > maxDate)
      return `The ${field} must be on or before ${maxDate}.`

    return true
  },
})
