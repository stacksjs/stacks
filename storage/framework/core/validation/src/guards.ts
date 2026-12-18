/**
 * Fail-closed scalar, numeric, enum, ISO-8601 timestamp, and bounded-array
 * validation guards for actions, API boundaries, and domain engines.
 */

export interface NumericBounds {
  min?: number
  max?: number
}

const STRICT_ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

function parseNumericScalar(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function coerceFiniteNumber(
  raw: unknown,
  fallback: number,
  bounds?: NumericBounds,
): number {
  const safeFallback = Number.isFinite(fallback) ? fallback : 0
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return safeFallback
  }
  const parsed = parseNumericScalar(raw)
  if (parsed === null) {
    return safeFallback
  }
  let out = parsed
  if (bounds?.min !== undefined && out < bounds.min)
    out = bounds.min
  if (bounds?.max !== undefined && out > bounds.max)
    out = bounds.max
  return out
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
  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed))
    return false
  // Verify calendar date roundtrip (rejects 2026-02-31)
  const [datePart] = trimmed.split(/[T ]/)
  const [yStr, mStr, dStr] = datePart!.split('-')
  const d = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr)))
  return d.getUTCFullYear() === Number(yStr) && d.getUTCMonth() === Number(mStr) - 1 && d.getUTCDate() === Number(dStr)
}
