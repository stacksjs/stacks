import { parseSqlDateTime, sqlDateTime } from '@stacksjs/database/runtime'

export function textValue(value: unknown, fallback = ''): string {
  if (value === null || value === undefined)
    return fallback

  const result = String(value).trim()
  return result || fallback
}

export function numberValue(value: unknown): number {
  const result = Number(value)
  return Number.isFinite(result) ? result : 0
}

export function dateValue(value: unknown): string {
  return parseSqlDateTime(value)?.toISOString() ?? ''
}

export function createdWithinDays(value: string, days: number, now = Date.now()): boolean {
  const timestamp = parseSqlDateTime(value)?.getTime()
  return timestamp !== undefined && timestamp <= now && timestamp >= now - days * 24 * 60 * 60 * 1000
}

export function daysAgoIso(days: number, now = Date.now()): string {
  return new Date(now - days * 24 * 60 * 60 * 1000).toISOString()
}

export function daysAgoSql(days: number, now = Date.now()): string {
  return sqlDateTime(new Date(now - days * 24 * 60 * 60 * 1000))
}

/**
 * Whether a data endpoint was asked for its numbers alone (`?only=stats`).
 *
 * Users, Teams and Subscribers are listed by the model browser, which pages
 * and searches every row. Their pages still open with a row of stats, and
 * those come from here: without this each page load would also read a
 * hundred rows it never draws.
 */
export function statsOnly(request: { get?: (key: string) => unknown } | null | undefined): boolean {
  return request?.get?.('only') === 'stats'
}

/** Calendar periods for the "New This Week" and "New This Month" cards. */
export function recordWindow(period: 'week' | 'month', now = Date.now()): [string, string] {
  const start = new Date(now)
  start.setUTCHours(0, 0, 0, 0)
  if (period === 'month')
    start.setUTCDate(1)
  else
    start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7)
  return [sqlDateTime(start), sqlDateTime(new Date(now))]
}
