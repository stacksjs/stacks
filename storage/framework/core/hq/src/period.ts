/**
 * Metering periods, all in UTC (stacksjs/stacks#3558).
 *
 * - month: `YYYY-MM`, the default, and what the HQ usage report carries.
 * - day: `YYYY-MM-DD`, for daily allowances and per-day charts. A unit at
 *   23:59:59 UTC and one at 00:00:00 UTC land in different days.
 * - anchored: `YYYY-MM@DD`, a billing cycle that starts on day `DD` of month
 *   `YYYY-MM` and ends the day before the anchor in the next month. In a month
 *   shorter than the anchor day, the cycle starts on that month's last day
 *   (an anchor of 31 starts on 28 or 29 February and on 30 April).
 */

/** The metering period a moment falls in: `YYYY-MM`, in UTC. */
export function periodOf(at: Date | string = new Date()): string {
  return toDate(at).toISOString().slice(0, 7)
}

/** Whether `value` is a monthly period, `YYYY-MM`. */
export function isPeriod(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(value)
}

/** Whether `value` is any valid metering period: monthly (`YYYY-MM`), daily (`YYYY-MM-DD`), or anchored (`YYYY-MM@DD`). */
export function isAnyPeriod(value: unknown): value is string {
  return isPeriod(value) || isDayPeriod(value) || isAnchoredPeriod(value)
}

/** The day a moment falls in: `YYYY-MM-DD`, in UTC. */
export function dayPeriod(at: Date | string = new Date()): string {
  return toDate(at).toISOString().slice(0, 10)
}

/** Whether `value` is a daily period, `YYYY-MM-DD`. */
export function isDayPeriod(value: unknown): value is string {
  if (typeof value !== 'string')
    return false

  const match = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(value)
  if (!match)
    return false

  return Number(match[3]) <= daysIn(Number(match[1]), Number(match[2]) - 1)
}

function toDate(at: Date | string): Date {
  // A string with no zone is UTC, as everything here is: `new Date()` read
  // `2026-12-31 23:30:00` as local time, which west of UTC is already January.
  const text = typeof at === 'string' ? at.trim() : ''
  const date = typeof at === 'string'
    ? new Date(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(text) ? `${text.replace(' ', 'T')}Z` : text)
    : at
  if (Number.isNaN(date.getTime()))
    throw new RangeError(`Invalid date for a metering period: ${String(at)}`)

  return date
}

function daysIn(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
}

function checkAnchor(anchorDay: number): number {
  if (!Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 31)
    throw new RangeError(`A billing anchor day is 1 to 31, got ${String(anchorDay)}`)

  return anchorDay
}

/** The UTC start of the anchored cycle containing `at`. */
function anchoredStart(at: Date, anchorDay: number): Date {
  const year = at.getUTCFullYear()
  const month = at.getUTCMonth()
  const startThisMonth = Math.min(anchorDay, daysIn(year, month))
  if (at.getUTCDate() >= startThisMonth)
    return new Date(Date.UTC(year, month, startThisMonth))

  const prev = new Date(Date.UTC(year, month - 1, 1))
  return new Date(Date.UTC(prev.getUTCFullYear(), prev.getUTCMonth(), Math.min(anchorDay, daysIn(prev.getUTCFullYear(), prev.getUTCMonth()))))
}

/** The billing cycle a moment falls in: `YYYY-MM@DD`, the cycle's start, in UTC. */
export function anchoredPeriod(at: Date | string, anchorDay: number): string {
  const start = anchoredStart(toDate(at), checkAnchor(anchorDay))
  return `${start.toISOString().slice(0, 7)}@${start.toISOString().slice(8, 10)}`
}

/** Whether `value` is an anchored period, `YYYY-MM@DD`. */
export function isAnchoredPeriod(value: unknown): value is string {
  if (typeof value !== 'string')
    return false

  const match = /^(\d{4})-(0[1-9]|1[0-2])@(0[1-9]|[12]\d|3[01])$/.exec(value)
  if (!match)
    return false

  return Number(match[3]) <= daysIn(Number(match[1]), Number(match[2]) - 1)
}

export type PeriodName = 'month' | 'day'

export interface AnchoredPeriodSpec {
  anchorDay: number
}

export type CustomPeriodFn = (now: Date) => string

/** How a counter divides time. */
export type PeriodSpec = PeriodName | AnchoredPeriodSpec | CustomPeriodFn

/** The period `at` falls in under `spec`. */
export function periodFor(spec: PeriodSpec | undefined, at: Date = new Date()): string {
  if (spec === undefined || spec === 'month')
    return periodOf(at)
  if (spec === 'day')
    return dayPeriod(at)
  if (typeof spec === 'function')
    return spec(at)

  return anchoredPeriod(at, spec.anchorDay)
}

/**
 * When the period containing `at` ends, which is when the next begins: what
 * a refusal's `Retry-After` counts down to. Undefined for a custom function,
 * whose boundaries this cannot know.
 */
// eslint-disable-next-line pickier/no-unused-vars
export function nextPeriodStart(spec?: PeriodName | AnchoredPeriodSpec, at?: Date): Date
// eslint-disable-next-line pickier/no-unused-vars
export function nextPeriodStart(spec: CustomPeriodFn, at?: Date): undefined
// eslint-disable-next-line pickier/no-unused-vars
export function nextPeriodStart(spec: PeriodSpec | undefined, at?: Date): Date | undefined

export function nextPeriodStart(spec: PeriodSpec | undefined, at: Date = new Date()): Date | undefined {
  if (spec === undefined || spec === 'month')
    return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1))
  if (spec === 'day')
    return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1))
  if (typeof spec === 'function')
    return undefined

  const anchorDay = checkAnchor(spec.anchorDay)
  const start = anchoredStart(at, anchorDay)
  const next = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1))
  return new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth(), Math.min(anchorDay, daysIn(next.getUTCFullYear(), next.getUTCMonth()))))
}

/** Every day from `from` to `to`, inclusive, as `YYYY-MM-DD`. */
export function daysBetween(from: Date | string, to: Date | string): string[] {
  const start = new Date(`${dayPeriod(from)}T00:00:00.000Z`)
  const end = new Date(`${dayPeriod(to)}T00:00:00.000Z`)
  const days: string[] = []
  for (let day = start; day <= end; day = new Date(day.getTime() + 86_400_000))
    days.push(day.toISOString().slice(0, 10))
  return days
}
