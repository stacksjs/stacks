/**
 * Pure UTC date-time helpers local to `@stacksjs/cms`.
 *
 * Kept dependency-free so importing `@stacksjs/cms` does not eagerly load
 * `@stacksjs/database` or `@stacksjs/orm` at module evaluation time
 * (stacksjs/stacks#3710). Formats match `@stacksjs/orm`'s `formatDate` and
 * `@stacksjs/database`'s `sqlDateTime` / `parseSqlDateTime` verbatim.
 */

let lastSqlTimestampMs = -1
let lastSqlTimestamp = ''

/** Format a Date, Unix ms timestamp, or date string as UTC `YYYY-MM-DD HH:MM:SS`. */
export function formatDate(date: Date | number | string): string {
  const d = typeof date === 'number'
    ? new Date(date)
    : typeof date === 'string'
      ? new Date(date)
      : date
  if (!(d instanceof Date) || Number.isNaN(d.getTime()))
    throw new Error(`Invalid date value: ${String(date)}`)
  return d.toISOString().replace('T', ' ').split('.')[0] ?? ''
}

/** Format a UTC timestamp as `YYYY-MM-DDTHH:MM:SS.mmm` (matches `@stacksjs/database`'s `sqlDateTime`). */
export function sqlDateTime(value?: Date): string {
  if (value !== undefined)
    return value.toISOString().slice(0, -1)

  const now = Date.now()
  if (now !== lastSqlTimestampMs) {
    lastSqlTimestamp = new Date(now).toISOString().slice(0, -1)
    lastSqlTimestampMs = now
  }
  return lastSqlTimestamp
}

/** Parse a framework SQL timestamp back to a UTC `Date` (matches `@stacksjs/database`'s `parseSqlDateTime`). */
export function parseSqlDateTime(value: unknown): Date | null {
  if (value === null || value === undefined)
    return null
  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? null : value
  if (typeof value === 'number') {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }
  if (typeof value !== 'string')
    return null

  const trimmed = value.trim()
  if (!trimmed)
    return null

  let normalized = trimmed
    .replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T')
    .replace(/(T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s+([+-]\d{2}(?::?\d{2})?)$/i, '$1$2')
    .replace(/(T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)([+-]\d{2})$/i, '$1$2:00')

  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized))
    normalized += /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? 'T00:00:00Z' : 'Z'

  const parsed = new Date(normalized)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}
