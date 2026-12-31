import type { BackupResourceKind, JsonValue } from '@stacksjs/ts-cloud'

export const RECOVERY_KINDS: BackupResourceKind[] = [
  'managed_database',
  'logical_database',
  'volume',
  'files',
  'control_plane',
  'infrastructure',
]

export function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map(stringValue).filter(Boolean)
    : typeof value === 'string'
      ? value.split(',').map(entry => entry.trim()).filter(Boolean)
      : []
}

export function positiveNumber(value: unknown, fallback: number, maximum = Number.MAX_SAFE_INTEGER): number {
  const number = wholeNumber(value)
  return Number.isSafeInteger(number) && number > 0 ? Math.min(maximum, number) : fallback
}

export function jsonObject(value: unknown): Record<string, JsonValue> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return {}

  return value as Record<string, JsonValue>
}

function wholeNumber(value: unknown): number {
  if (typeof value === 'number')
    return value

  return typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : Number.NaN
}

export function recoveryLockDays(value: unknown): number | null {
  const days = value === undefined ? 0 : wholeNumber(value)
  return Number.isSafeInteger(days) && days >= 0 && days <= 36_500 ? days : null
}

export function recoveryRetention(input: Record<string, unknown>): { keepLast: number, expireAfterDays: number } | null {
  const keepLast = input.keepLast === undefined ? 7 : wholeNumber(input.keepLast)
  const expireAfterDays = input.expireAfterDays === undefined ? 30 : wholeNumber(input.expireAfterDays)
  if (!Number.isSafeInteger(keepLast) || keepLast < 1 || keepLast > 10_000)
    return null
  if (!Number.isSafeInteger(expireAfterDays) || expireAfterDays < 1 || expireAfterDays > 36_500)
    return null

  return { keepLast, expireAfterDays }
}
