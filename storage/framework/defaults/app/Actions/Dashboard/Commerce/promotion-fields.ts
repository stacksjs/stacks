import { commerceBoolean, commerceOptionalTimestamp } from './commerce-record'

/** Promotion forms send integer values as numbers or decimal text. */
export function promotionInteger(value: unknown): number {
  if (typeof value === 'number')
    return value

  return typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value) : Number.NaN
}

/** Dropping an invalid restriction could make the promotion apply to every order. */
export function promotionIds(value: unknown, field: string, errors: Record<string, string>): number[] {
  if (value == null)
    return []

  const ids = Array.isArray(value) ? Array.from(value, promotionInteger) : null

  if (!ids || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
    errors[field] = 'must contain only positive whole number IDs'
    return []
  }

  return [...new Set(ids)]
}

export function promotionFlag(value: unknown, field: string, errors: Record<string, string>, fallback = false): boolean {
  if (value === undefined)
    return fallback

  try {
    return commerceBoolean(value, 'Promotion', field)
  }
  catch {
    errors[field] = 'must be a boolean'
    return false
  }
}

export function optionalWhole(value: unknown, field: string, errors: Record<string, string>, min = 0, max = Number.MAX_SAFE_INTEGER): number | null {
  if (value === undefined || value === null || value === '')
    return null

  const n = promotionInteger(value)

  if (!Number.isSafeInteger(n) || n < min || n > max) {
    errors[field] = max === Number.MAX_SAFE_INTEGER ? `must be a whole number of at least ${min}` : `must be a whole number from ${min} to ${max}`
    return null
  }

  return n
}

/** Match the database's UTC second precision for both text and native timestamps. */
export function promotionTimestamp(value: unknown, field: string): string {
  return commerceOptionalTimestamp(value, 'Promotion', field).slice(0, 19).replace('T', ' ')
}

export function promotionText(value: unknown, field: string, errors: Record<string, string>): string {
  if (value == null)
    return ''
  if (typeof value === 'string')
    return value.trim()

  errors[field] = 'must be text'
  return ''
}

export function dateColumn(value: unknown, field: string, endOfDay: boolean, errors: Record<string, string>): string | null {
  const text = promotionText(value, field, errors)
  if (!text)
    return null

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  const parsed = match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : null
  const validDay = Boolean(
    match
    && parsed
    && !Number.isNaN(parsed.getTime())
    && parsed.getUTCFullYear() === Number(match[1])
    && parsed.getUTCMonth() === Number(match[2]) - 1
    && parsed.getUTCDate() === Number(match[3]),
  )

  if (!validDay) {
    errors[field] = 'must be a date'
    return null
  }
  // Stored like every timestamp here (UTC, `formatDate`): from the first
  // second of the start day through the last second of the end day.
  return `${text} ${endOfDay ? '23:59:59' : '00:00:00'}`
}
