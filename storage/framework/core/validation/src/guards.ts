/**
 * Fail-closed scalar, numeric, enum, ISO-8601 timestamp, and bounded-array
 * validation guards for actions, API boundaries, and domain engines.
 */

export interface NumericBounds {
  min?: number
  max?: number
}

const STRICT_ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

const DECIMAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i

function parseNumericScalar(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    // Decimal only: Number() also reads 0x10, 0b101 and 0o17, which no form
    // field means. input.ts's parsers refuse them the same way.
    if (!DECIMAL_RE.test(trimmed)) return null

    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }

  return null
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function clampToBounds(value: number, bounds?: NumericBounds): number {
  let out = value
  if (bounds?.min !== undefined && Number.isFinite(bounds.min) && out < bounds.min)
    out = bounds.min
  if (bounds?.max !== undefined && Number.isFinite(bounds.max) && out > bounds.max)
    out = bounds.max
  return out
}

export function coerceFiniteNumber(
  raw: unknown,
  fallback: number,
  bounds?: NumericBounds,
): number {
  const safeFallback = clampToBounds(Number.isFinite(fallback) ? fallback : 0, bounds)

  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return safeFallback
  }

  const parsed = parseNumericScalar(raw)
  if (parsed === null) {
    return safeFallback
  }

  return clampToBounds(parsed, bounds)
}

export function parseStrictFiniteNumber(
  raw: unknown,
  bounds?: NumericBounds,
): number | null {
  const parsed = parseNumericScalar(raw)
  if (parsed === null)
    return null
  if (bounds?.min !== undefined && parsed < bounds.min)
    return null
  if (bounds?.max !== undefined && parsed > bounds.max)
    return null

  return parsed
}

export function parseEnumValue<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  fallback?: T,
): T | null {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === ''))
    return fallback ?? null
  if (typeof raw !== 'string')
    return null

  const str = raw.trim()
  if ((allowed as readonly string[]).includes(str))
    return str as T

  return null
}

export function clampArray<T>(raw: unknown, maxLength: number): T[] {
  if (!Array.isArray(raw))
    return []

  const cap = Number.isFinite(maxLength) ? Math.max(0, Math.floor(maxLength)) : 0
  return raw.slice(0, cap) as T[]
}

export function isValidIsoTimestamp(raw: unknown): boolean {
  if (typeof raw !== 'string')
    return false

  const trimmed = raw.trim()
  if (!STRICT_ISO_TIMESTAMP_RE.test(trimmed))
    return false

  const [datePart, timeAndTz] = trimmed.split(/[T ]/)
  const [yStr, mStr, dStr] = datePart!.split('-')
  const year = Number(yStr)
  const month = Number(mStr)
  const day = Number(dStr)
  if (month < 1 || month > 12 || day < 1 || day > 31)
    return false

  if (timeAndTz) {
    const timeMatch = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|([+-])(\d{2}):?(\d{2}))?$/.exec(timeAndTz)
    if (!timeMatch)
      return false

    const hh = Number(timeMatch[1])
    const mm = Number(timeMatch[2])
    const ss = timeMatch[3] !== undefined ? Number(timeMatch[3]) : 0
    if (hh > 23 || mm > 59 || ss > 59)
      return false

    if (timeMatch[5] !== undefined && timeMatch[6] !== undefined) {
      const tzH = Number(timeMatch[5])
      const tzM = Number(timeMatch[6])
      if (tzH > 23 || tzM > 59)
        return false
    }
  }

  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed))
    return false
  // Verify calendar date roundtrip (handles years < 100 and rejects 2026-02-31)
  const d = new Date(0)
  d.setUTCFullYear(year, month - 1, day)
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day
}
