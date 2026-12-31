/**
 * Natural-language date & time parser for snooze, send-later, follow-up
 * reminders, and quick scheduling (e.g. "in 3h", "tomorrow 9am",
 * "next tue 2:30pm", "fri evening", "jan 15 14:00").
 */

import { zonedTimeToUtc, zoneOffsetMinutes } from './zone'

const WEEKDAYS: Readonly<Record<string, number>> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
}

const MONTHS: Readonly<Record<string, number>> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
}

interface ParsedClock {
  hours: number
  minutes: number
}

function parseClockToken(text: string): ParsedClock | null {
  const trimmed = text.trim().toLowerCase()
  if (!trimmed)
    return null
  if (trimmed === 'morning')
    return { hours: 9, minutes: 0 }
  if (trimmed === 'noon' || trimmed === 'midday')
    return { hours: 12, minutes: 0 }
  if (trimmed === 'afternoon')
    return { hours: 14, minutes: 0 }
  if (trimmed === 'evening' || trimmed === 'tonight')
    return { hours: 18, minutes: 0 }
  if (trimmed === 'night')
    return { hours: 20, minutes: 0 }

  const match = trimmed.match(/^(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/)
  if (!match)
    return null

  let hours = Number(match[1])
  const minutes = match[2] ? Number(match[2]) : 0
  const meridiem = match[3]
  if (minutes < 0 || minutes > 59)
    return null

  if (meridiem === 'am') {
    if (hours < 1 || hours > 12)
      return null

    if (hours === 12)
      hours = 0
  }
  else if (meridiem === 'pm') {
    if (hours < 1 || hours > 12)
      return null

    if (hours !== 12)
      hours += 12
  }
  else if (hours < 0 || hours > 23) {
    return null
  }

  return { hours, minutes }
}

export interface NaturalDateOptions {
  /**
   * IANA zone whose clock the words refer to, such as the user's own on a
   * server. Default: this process's zone.
   */
  timeZone?: string
}

/**
 * Read a time a person typed: "in 3h", "tomorrow 9am", "fri evening".
 *
 * The result is after `now`, except for a date written with its year, which is
 * returned as written. `null` when the text is not understood, or when it
 * names a time today that has already gone by ("today 3pm" in the evening).
 */
export function parseNaturalDate(input: string, now: Date = new Date(), options: NaturalDateOptions = {}): Date | null {
  const raw = String(input || '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (!raw)
    return null

  const { timeZone } = options
  // Days and clock times are worked out on a calendar held as if it were UTC,
  // so no step in between can fall into a DST gap, and `at` turns the finished
  // reading into the instant.
  const today = wallClock(now, timeZone)
  const at = (day: Date, clock: ParsedClock | null): Date => {
    const { hours, minutes } = clock ?? MORNING
    const reading = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hours, minutes))
    const iso = reading.toISOString().slice(0, 19)
    // An ISO time with no offset is read in the process's zone.
    return timeZone ? zonedTimeToUtc(iso, timeZone) : new Date(iso)
  }
  const dayFrom = (days: number): Date => new Date(today.getTime() + days * DAY_MS)
  const ahead = (date: Date): boolean => date.getTime() > now.getTime()
  const nextFullHour = (): Date => new Date(now.getTime() - sinceFullHour(now, today) + HOUR_MS)

  // 1. Relative offset: "in 30m", "in 2 hours", "in 3 days", "in 1 week", "+2h", "2d"
  const relMatch = raw.match(/^(?:in\s+|\+)?(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks)$/)

  if (relMatch) {
    const amount = Number(relMatch[1])
    const unit = relMatch[2]!
    if (!Number.isFinite(amount) || amount <= 0)
      return null

    // Hours and minutes are elapsed time; days and weeks keep the clock time.
    if (unit.startsWith('m') || unit.startsWith('h')) {
      const d = new Date(now.getTime() + amount * (unit.startsWith('m') ? 60_000 : HOUR_MS))
      d.setSeconds(0, 0)
      return Number.isFinite(d.getTime()) ? d : null
    }

    const day = dayFrom(unit.startsWith('d') ? amount : amount * 7)
    return Number.isFinite(day.getTime()) ? at(day, { hours: today.getUTCHours(), minutes: today.getUTCMinutes() }) : null
  }

  // 2. Named shortcuts
  if (raw === 'later' || raw === 'later today')
    return new Date(now.getTime() - sinceFullHour(now, today) + 3 * HOUR_MS)

  if (raw === 'tonight' || raw === 'this evening') {
    return [at(today, { hours: 18, minutes: 0 }), at(today, { hours: 20, minutes: 0 }), nextFullHour()].find(ahead)!
  }

  if (raw === 'this weekend' || raw === 'weekend') {
    const toSaturday = (6 - today.getUTCDay() + 7) % 7
    // On a Sunday, what is left of this weekend comes first.
    const days = today.getUTCDay() === 0 ? [0, 6] : [toSaturday, toSaturday + 1, toSaturday + 7]
    return days.map(offset => at(dayFrom(offset), MORNING)).find(ahead)!
  }

  if (raw === 'next week')
    return at(dayFrom(((8 - today.getUTCDay()) % 7) || 7), MORNING)

  if (raw === 'next month')
    return at(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1)), MORNING)

  // 3. "today [time]" / "tomorrow [time]"
  const dayWord = raw.match(/^(today|tomorrow|tmr|tmrw)(?:\s+(.*))?$/)

  if (dayWord) {
    const clock = dayWord[2] ? parseClockToken(dayWord[2]) : null
    if (dayWord[2] && !clock)
      return null
    if (dayWord[1] !== 'today')
      return at(dayFrom(1), clock)

    const asked = at(today, clock)
    if (ahead(asked))
      return asked
    // "today" alone is any time that is left of it.
    const next = nextFullHour()
    return !clock && wallClock(next, timeZone).getUTCDate() === today.getUTCDate() ? next : null
  }

  // 4. "[next|this] <weekday> [time]"
  const wdMatch = raw.match(/^(?:(next|this)\s+)?(sun|sunday|mon|monday|tue|tues|tuesday|wed|wednesday|thu|thur|thurs|thursday|fri|friday|sat|saturday)(?:\s+(.*))?$/)

  if (wdMatch) {
    const clock = wdMatch[3] ? parseClockToken(wdMatch[3]) : null
    if (wdMatch[3] && !clock)
      return null

    // The day itself counts while its time is still ahead: "wed 10pm" on a
    // Wednesday evening is tonight. "next wed" is not.
    const delta = (WEEKDAYS[wdMatch[2]!]! - today.getUTCDay() + 7) % 7
    const days = delta === 0 && wdMatch[1] === 'next' ? [7] : [delta, delta + 7]
    return days.map(offset => at(dayFrom(offset), clock)).find(ahead) ?? null
  }

  // 5. "<month> <day> [year] [time]" (e.g., "jan 15", "dec 28 2pm")
  const monthMatch = raw.match(/^([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:\s+(.*))?$/)

  if (monthMatch && monthMatch[1]! in MONTHS) {
    const month = MONTHS[monthMatch[1]!]!
    const day = Number(monthMatch[2])
    const clock = monthMatch[4] ? parseClockToken(monthMatch[4]) : null
    if (monthMatch[4] && !clock)
      return null

    if (monthMatch[3]) {
      const date = calendarDay(Number(monthMatch[3]), month, day)
      return date && at(date, clock)
    }

    // The next year that has the day: February 29 can be eight years away.
    for (let year = today.getUTCFullYear(); year <= today.getUTCFullYear() + 8; year++) {
      const date = calendarDay(year, month, day)
      const result = date && at(date, clock)
      if (result && ahead(result))
        return result
    }

    return null
  }

  // 6. ISO date with optional time: "2027-01-10" or "2027-01-10 9am"
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[\st]+(.*))?$/)

  if (isoMatch) {
    const clock = isoMatch[4] ? parseClockToken(isoMatch[4]) : null
    if (isoMatch[4] && !clock)
      return null

    const date = calendarDay(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]))
    return date && at(date, clock)
  }

  // 7. Bare clock time today (or tomorrow if already passed): "3pm", "14:30"
  const bareClock = parseClockToken(raw)

  if (bareClock)
    return [at(today, bareClock), at(dayFrom(1), bareClock)].find(ahead) ?? null

  return null
}

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const MORNING: ParsedClock = { hours: 9, minutes: 0 }

/** What the zone's clock shows at `instant`, held as if it were UTC. */
function wallClock(instant: Date, timeZone: string | undefined): Date {
  const offsetMinutes = timeZone ? zoneOffsetMinutes(instant, timeZone) : -instant.getTimezoneOffset()
  return new Date(instant.getTime() + offsetMinutes * 60_000)
}

/** How long ago the clock in `wall` last showed a full hour. */
function sinceFullHour(now: Date, wall: Date): number {
  return wall.getUTCMinutes() * 60_000 + now.getUTCSeconds() * 1000 + now.getUTCMilliseconds()
}

/** The day as if it were UTC, or null when the month does not have it. */
function calendarDay(year: number, month: number, day: number): Date | null {
  const date = new Date(Date.UTC(year, month, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month && date.getUTCDate() === day ? date : null
}
