/**
 * Timezone-aware merchant opening hours, overnight shifts, and wait formatting.
 *
 * Evaluates open/closed state in the merchant's IANA timezone (DST-safe),
 * handles overnight intervals crossing midnight, split shifts, and touching
 * shifts, and memoizes local clock lookups per `(timezone, minuteBucket)`.
 */

export interface OpeningInterval {
  dayOfWeek: number
  /** Minutes after local midnight. */
  opensAt: number
  /** Minutes after local midnight; may exceed 1440 when closing after midnight. */
  closesAt: number
  isClosed: boolean
}

export type OpenState = 'open' | 'closed' | 'unknown'

export interface OpenStatus {
  state: OpenState
  /** Minutes until closing, when open and the closing time is known. */
  closesInMinutes?: number
  /** Minutes until next opening, when closed and a future opening exists. */
  opensInMinutes?: number
}

export interface LocalClockTime {
  date: string
  dayOfWeek: number
  minuteOfDay: number
}

export const MINUTES_PER_DAY = 1440

const localClocks = new Map<string, Intl.DateTimeFormat>()
const localTimeCache = new Map<string, LocalClockTime>()
const MAX_LOCAL_TIME_CACHE = 256
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** Normalize an overnight close stored as a same-day minute value past midnight. */
export function overnightClose(opensAt: number, closesAt: number): number {
  return closesAt < opensAt ? closesAt + MINUTES_PER_DAY : closesAt
}

/** Local YYYY-MM-DD date, weekday (0 = Sunday), and minute-of-day in an IANA timezone. */
export function localTime(at: Date, timezone: string): LocalClockTime {
  const minuteBucket = Math.floor(at.getTime() / 60_000)
  const cacheKey = `${timezone}:${minuteBucket}`
  const cached = localTimeCache.get(cacheKey)
  if (cached)
    return cached

  let clock = localClocks.get(timezone)

  if (!clock) {
    clock = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    localClocks.set(timezone, clock)
  }

  const parts = clock.formatToParts(at)
  const lookup = (type: string): string => parts.find(part => part.type === type)?.value ?? ''
  const result: LocalClockTime = {
    date: `${lookup('year')}-${lookup('month')}-${lookup('day')}`,
    dayOfWeek: WEEKDAYS.indexOf(lookup('weekday')),
    minuteOfDay: Number(lookup('hour')) * 60 + Number(lookup('minute')),
  }
  if (localTimeCache.size >= MAX_LOCAL_TIME_CACHE)
    localTimeCache.clear()
  localTimeCache.set(cacheKey, result)
  return result
}

export function openMinutesRemaining(
  intervals: readonly OpeningInterval[],
  { dayOfWeek, minuteOfDay }: { dayOfWeek: number, minuteOfDay: number },
): number {
  const yesterday = (dayOfWeek + 6) % 7

  for (const interval of intervals) {
    if (interval.isClosed)
      continue

    if (interval.dayOfWeek === dayOfWeek && minuteOfDay >= interval.opensAt && minuteOfDay < interval.closesAt)
      return interval.closesAt - minuteOfDay

    if (interval.dayOfWeek === yesterday && interval.closesAt > MINUTES_PER_DAY) {
      const shifted = minuteOfDay + MINUTES_PER_DAY
      if (shifted >= interval.opensAt && shifted < interval.closesAt)
        return interval.closesAt - shifted
    }
  }

  return 0
}

function minutesUntilNextOpening(
  intervals: readonly OpeningInterval[],
  dayOfWeek: number,
  minuteOfDay: number,
): number | null {
  let best: number | null = null

  for (let offset = 0; offset <= 7; offset++) {
    const day = (dayOfWeek + offset) % 7

    for (const interval of intervals) {
      if (interval.dayOfWeek !== day || interval.isClosed || interval.opensAt >= interval.closesAt)
        continue

      const until = offset * MINUTES_PER_DAY + interval.opensAt - minuteOfDay
      if (until >= 0 && (best == null || until < best))
        best = until
    }
  }

  return best
}

/** Whether a store is open at `at` in `timezone`, and how long until the next transition. */
export function openStatus(
  intervals: readonly OpeningInterval[],
  timezone: string,
  at: Date = new Date(),
): OpenStatus {
  if (intervals.length === 0)
    return { state: 'unknown' }

  const clock = localTime(at, timezone)
  let remaining = openMinutesRemaining(intervals, clock)

  if (remaining > 0) {
    while (remaining < 7 * MINUTES_PER_DAY) {
      const boundary = clock.minuteOfDay + remaining
      const nextShift = openMinutesRemaining(intervals, {
        dayOfWeek: (clock.dayOfWeek + Math.floor(boundary / MINUTES_PER_DAY)) % 7,
        minuteOfDay: boundary % MINUTES_PER_DAY,
      })
      if (nextShift === 0)
        return { state: 'open', closesInMinutes: remaining }

      remaining += nextShift
    }

    return { state: 'open' }
  }

  const next = minutesUntilNextOpening(intervals, clock.dayOfWeek, clock.minuteOfDay)
  return next == null ? { state: 'closed' } : { state: 'closed', opensInMinutes: next }
}

/** Format minutes after midnight as `HH:MM` (24-hour clock). */
export function formatMinuteOfDay(minutes: number): string {
  const wrapped = minutes % MINUTES_PER_DAY
  const hour = Math.floor(wrapped / 60)
  const minute = wrapped % 60

  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

/** Human-readable wait duration (`45 min`, `2 h`, `2 h 15 min`). */
export function waitLabel(minutes: number): string {
  const whole = Math.max(0, Math.round(minutes))

  if (whole < 60)
    return `${whole} min`

  const hours = Math.floor(whole / 60)
  const rest = whole % 60

  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}
