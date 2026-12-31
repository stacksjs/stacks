/**
 * Recurring subscription and scheduled fulfillment cadence calendar.
 *
 * Computes timezone-aware calendar dates, next fulfillment weekday dates,
 * weekly/biweekly/monthly (same nth-weekday-of-month) cycles, and exact
 * DST-safe local midnight Unix timestamps for payment provider billing pauses.
 *
 * Pure and runtime-agnostic: safe on server, web storefront, and native Craft.
 */

export type FulfillmentCadence = 'weekly' | 'biweekly' | 'monthly'

export interface ZonedCalendarDate {
  /** YYYY-MM-DD in the target timezone. */
  date: string
  /** Local 24-hour clock hour (0-23). */
  hour: number
}

/** Format an instant as a YYYY-MM-DD calendar date and 24-hour clock hour in `timezone`. */
export function zonedCalendarDate(at: Date, timezone?: string): ZonedCalendarDate {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at)
  const value = (type: string) => parts.find(part => part.type === type)?.value
  return {
    date: `${value('year')}-${value('month')}-${value('day')}`,
    hour: Number(value('hour')),
  }
}

/** Add a whole number of calendar days to an ISO YYYY-MM-DD date string. */
export function addCalendarDays(day: string, days: number): string {
  const date = new Date(`${day}T12:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

/** Return the next occurrence of `dayOfWeek` (0 = Sun .. 6 = Sat) strictly after `after` (YYYY-MM-DD). */
export function nextWeekdayAfter(dayOfWeek: number, after: string): string {
  const date = new Date(`${after}T12:00:00Z`)
  const ahead = (dayOfWeek - date.getUTCDay() + 7) % 7
  return addCalendarDays(after, ahead || 7)
}

/** Return the next occurrence of `dayOfWeek` after the local calendar date of `from` in `timezone`. */
export function nextWeekday(dayOfWeek: number, from: Date = new Date(), timezone?: string): string {
  return nextWeekdayAfter(dayOfWeek, zonedCalendarDate(from, timezone).date)
}

/**
 * Advance a fulfillment date by one cycle:
 * - weekly: +7 days
 * - biweekly: +14 days
 * - monthly: same nth weekday of the following month (clamping a 5th weekday back to the 4th when needed)
 */
export function nextCadenceDate(day: string, cadence: FulfillmentCadence): string {
  if (cadence !== 'monthly')
    return addCalendarDays(day, cadence === 'biweekly' ? 14 : 7)

  const current = new Date(`${day}T12:00:00Z`)
  const first = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 1, 12))
  const month = first.getUTCMonth()
  const weeks = Math.floor((current.getUTCDate() - 1) / 7)
  const weekdayOffset = (current.getUTCDay() - first.getUTCDay() + 7) % 7
  first.setUTCDate(1 + weekdayOffset + 7 * weeks)
  if (first.getUTCMonth() !== month)
    first.setUTCDate(first.getUTCDate() - 7)
  return first.toISOString().slice(0, 10)
}

/**
 * Convert a local YYYY-MM-DD calendar date in an IANA timezone to the exact
 * Unix timestamp (in seconds) of that date's local midnight, accounting for DST.
 * Useful for Stripe `pause_collection.resumes_at` and scheduled billing cutovers.
 */
export function localMidnightUnixSeconds(date: string, timezone: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
    return null

  const utcMidnight = Date.parse(`${date}T00:00:00Z`)
  if (!Number.isFinite(utcMidnight) || new Date(utcMidnight).toISOString().slice(0, 10) !== date)
    return null

  const offsetFormat = new Intl.DateTimeFormat('en', { timeZone: timezone, timeZoneName: 'longOffset' })
  let localMidnight = utcMidnight

  for (let attempt = 0; attempt < 2; attempt++) {
    const zone = offsetFormat.formatToParts(localMidnight).find(part => part.type === 'timeZoneName')?.value
    const offset = /^GMT([+-])(\d{2}):(\d{2})$/.exec(zone ?? '')
    const minutes = offset ? (Number(offset[2]) * 60 + Number(offset[3])) * (offset[1] === '-' ? -1 : 1) : 0
    localMidnight = utcMidnight - minutes * 60_000
  }

  return localMidnight / 1000
}
