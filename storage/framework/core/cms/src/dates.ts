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

/**
 * A date-time string with no zone, read as UTC. That is the form this function
 * writes, so text it produced came back shifted by the server's offset from
 * UTC when passed through again: a stored timestamp re-saved on a server in
 * Los Angeles moved eight hours.
 */
function utcIfZoneless(value: string): string {
  const text = value.trim()
  return /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(text) ? `${text.replace(' ', 'T')}Z` : value
}

/** Format a Date, Unix ms timestamp, or date string as UTC `YYYY-MM-DD HH:MM:SS`. */
export function formatDate(date: Date | number | string): string {
  const d = typeof date === 'number'
    ? new Date(date)
    : typeof date === 'string'
      ? new Date(utcIfZoneless(date))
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

/**
 * A post date for display (`March 4, 2026`), read and printed in UTC.
 *
 * Stored dates are UTC (`2026-03-04 10:00:00`, or a bare `2026-03-04`).
 * `new Date()` reads the SQL form as LOCAL time and `toLocaleDateString`
 * prints in the build machine's zone, so a build west of UTC dated every
 * date-only post a day early. Unparseable input is returned unchanged.
 */
export function formatDisplayDate(value: string): string {
  const date = parseSqlDateTime(value)
  if (!date)
    return value

  return date.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
}

/** A post date as an RFC 822 RSS `pubDate`, read as UTC. Unparseable input is returned unchanged. */
export function formatRssDate(value: string): string {
  return parseSqlDateTime(value)?.toUTCString() ?? value
}
