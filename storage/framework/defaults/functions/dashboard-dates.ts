/** Today, as a date field holds it. `toISOString()` gives UTC's day: tomorrow, on a Los Angeles evening. */
export function localDay(now: Date = new Date()): string {
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
}

/**
 * Read a date value from a dashboard row.
 *
 * A calendar date (`2026-10-01`) is a day, not an instant, so it is read as
 * local midnight. `new Date('2026-10-01')` reads it as UTC midnight instead,
 * which every zone west of UTC renders as the day before: a coupon starting
 * on October 1st showed September 30th in Los Angeles.
 *
 * A database timestamp written without an offset is UTC, which is how the
 * framework writes it, so it gains the `Z` it lacks: `2026-10-01 14:30:00`,
 * and `2026-10-01T14:30:00.000` as `sqlDateTime()` writes it on SQLite (read
 * as local time, it put a stamp hours off in any zone but UTC). Anything
 * else, ISO strings with an offset among them, is left to `Date`.
 */
export function parseDashboardDate(value: unknown): Date {
  if (value instanceof Date)
    return value
  if (typeof value === 'number' && Number.isFinite(value))
    return new Date(Math.abs(value) < 1e12 ? value * 1000 : value)

  const text = String(value).trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(text))
    return new Date(`${text}T00:00:00`)

  if (/^\d{4}-\d{2}-\d{2}[ T]\d/.test(text)) {
    const normalized = text.replace(' ', 'T')
    return /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(normalized)
      ? new Date(normalized)
      : new Date(`${normalized}Z`)
  }

  return new Date(text)
}
