/**
 * RFC 5545 RRULE expansion: FREQ DAILY/WEEKLY/MONTHLY/YEARLY, INTERVAL, COUNT,
 * UNTIL, BYMONTH, BYDAY (day lists, monthly ordinals like `2TU`, yearly ordinals
 * like `2MO`, `-1FR`, `20MO`), BYMONTHDAY (`-1` is the last day), BYSETPOS,
 * WKST, EXDATE exclusions, and timezone-aware DST expansion via Intl.DateTimeFormat.
 *
 * A rule using unsupported parts (e.g. BYWEEKNO, BYYEARDAY, BYHOUR) is refused
 * (`parseRRule` returns null) rather than silently expanding incorrectly.
 */

export type DayCode = 'SU' | 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA'

export type RecurrenceFrequency = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY'

export interface RecurrenceRule {
  freq: RecurrenceFrequency
  interval: number
  count?: number
  until?: Date
  /** Compare a date-only UNTIL with the occurrence's calendar day in the series timezone. */
  untilDateOnly?: boolean
  /** Months of the year: 1 (January) to 12 (December). */
  byMonth?: number[]
  /**
   * Day codes. Monthly (or yearly+BYMONTH) entries may carry an ordinal (`2TU`, `-1FR`);
   * yearly entries without BYMONTH may carry yearly ordinals (`2MO`, `-1FR`, `20MO`).
   */
  byDay?: string[]
  /** Days of the month: 1 to 31, or -1 (the last) to -31. */
  byMonthDay?: number[]
  /** Position(s) within the period's recurrence set: 1..366 or -366..-1. */
  bySetPos?: number[]
  /** The day a week starts on, which decides the weeks an INTERVAL skips. RFC 5545 default: `MO`. */
  weekStart?: DayCode
}

export interface ExpandRecurrenceOptions {
  /** IANA timezone (e.g. 'America/New_York') to preserve local wall-clock time across DST transitions. */
  timezone?: string
  /** Excluded occurrence instants or calendar dates (`YYYY-MM-DD` / `YYYYMMDD` / ISO strings), matching RFC 5545 EXDATE. */
  exdates?: ReadonlyArray<Date | string>
}

interface WallDateTime {
  year: number
  /** 1-based month (1..12) */
  month: number
  /** 1-based day (1..31) */
  day: number
  hour: number
  minute: number
  second: number
}

const DAY_CODES: readonly DayCode[] = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
const SUPPORTED_PARTS = new Set(['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYMONTH', 'BYDAY', 'BYMONTHDAY', 'BYSETPOS', 'WKST'])
const BYDAY_ENTRY = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/

/**
 * Returns true if `(year, month, day)` is a valid Gregorian calendar date
 * (1-based `month` 1..12, `day` 1..31), rejecting rollovers like Feb 30 or Apr 31.
 */
export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day))
    return false
  if (month < 1 || month > 12 || day < 1 || day > 31)
    return false

  const candidate = new Date(Date.UTC(year, month - 1, day))
  return (
    candidate.getUTCFullYear() === year
    && candidate.getUTCMonth() === month - 1
    && candidate.getUTCDate() === day
  )
}

function isValidTimeOfDay(hour: number, minute: number, second: number): boolean {
  return (
    Number.isInteger(hour) && hour >= 0 && hour <= 23
    && Number.isInteger(minute) && minute >= 0 && minute <= 59
    && Number.isInteger(second) && second >= 0 && second <= 59
  )
}

/**
 * Parse an RRULE value (`FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10`). Null for a rule
 * this expander cannot follow exactly: an unsupported frequency or part, a
 * part given twice, a value it cannot read (including invalid calendar dates
 * like Feb 30), or a combination RFC 5545 rules out.
 */
export function parseRRule(rule: string): RecurrenceRule | null {
  const parts = new Map<string, string>()

  for (const piece of rule.trim().replace(/^RRULE:/i, '').split(';')) {
    if (!piece.trim())
      continue

    const eq = piece.indexOf('=')
    const name = (eq === -1 ? piece : piece.slice(0, eq)).trim().toUpperCase()
    if (eq === -1 || !SUPPORTED_PARTS.has(name) || parts.has(name))
      return null

    parts.set(name, piece.slice(eq + 1).trim())
  }

  const freq = parts.get('FREQ')?.toUpperCase()
  if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY' && freq !== 'YEARLY')
    return null

  const parsed: RecurrenceRule = { freq, interval: 1 }

  const interval = parts.get('INTERVAL')

  if (interval !== undefined) {
    const parsedInterval = Number(interval)
    if (!/^\d+$/.test(interval) || !Number.isSafeInteger(parsedInterval) || parsedInterval < 1)
      return null

    parsed.interval = parsedInterval
  }

  const count = parts.get('COUNT')

  if (count !== undefined) {
    const parsedCount = Number(count)
    if (!/^\d+$/.test(count) || !Number.isSafeInteger(parsedCount) || parsedCount < 1)
      return null

    parsed.count = parsedCount
  }

  const until = parts.get('UNTIL')

  if (until !== undefined) {
    // UNTIL is either a date (YYYYMMDD) or UTC datetime (YYYYMMDDTHHMMSSZ).
    const match = until.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/)
    if (!match)
      return null

    const y = Number(match[1])
    const m = Number(match[2])
    const d = Number(match[3])
    const hh = match[4] !== undefined ? Number(match[4]) : 23
    const mm = match[5] !== undefined ? Number(match[5]) : 59
    const ss = match[6] !== undefined ? Number(match[6]) : 59
    if (!isValidCalendarDate(y, m, d) || !isValidTimeOfDay(hh, mm, ss))
      return null

    parsed.until = new Date(Date.UTC(y, m - 1, d, hh, mm, ss))
    if (match[4] === undefined)
      parsed.untilDateOnly = true
  }

  // RFC 5545: COUNT and UNTIL MUST NOT occur in the same rule.
  if (parsed.count !== undefined && parsed.until)
    return null

  const byMonth = parts.get('BYMONTH')

  if (byMonth !== undefined) {
    const months: number[] = []

    for (const raw of byMonth.split(',')) {
      const token = raw.trim()
      if (!/^\d{1,2}$/.test(token))
        return null

      const month = Number(token)
      if (month < 1 || month > 12)
        return null

      months.push(month)
    }

    if (months.length === 0)
      return null

    parsed.byMonth = months
  }

  const byDay = parts.get('BYDAY')

  if (byDay !== undefined) {
    const entries: string[] = []

    for (const raw of byDay.split(',')) {
      const match = raw.trim().toUpperCase().match(BYDAY_ENTRY)
      if (!match)
        return null

      const hasOrdinal = match[1] !== undefined
      const ordinal = hasOrdinal ? Number(match[1]) : 0

      if (hasOrdinal) {
        if (ordinal === 0)
          return null
        if (freq === 'DAILY' || freq === 'WEEKLY')
          return null

        if (freq === 'MONTHLY' || (freq === 'YEARLY' && parsed.byMonth !== undefined)) {
          if (Math.abs(ordinal) > 5)
            return null
        }
        else if (freq === 'YEARLY') {
          if (Math.abs(ordinal) > 53)
            return null
        }
      }

      entries.push(`${ordinal === 0 ? '' : ordinal}${match[2]}`)
    }

    parsed.byDay = entries
  }

  const byMonthDay = parts.get('BYMONTHDAY')

  if (byMonthDay !== undefined) {
    // RFC 5545 forbids BYMONTHDAY with WEEKLY.
    if (freq === 'WEEKLY')
      return null

    const days: number[] = []

    for (const raw of byMonthDay.split(',')) {
      if (!/^[+-]?\d{1,2}$/.test(raw.trim()))
        return null

      const day = Number(raw.trim())
      if (day === 0 || Math.abs(day) > 31)
        return null

      days.push(day)
    }

    parsed.byMonthDay = days
  }

  const bySetPos = parts.get('BYSETPOS')

  if (bySetPos !== undefined) {
    if (!parsed.byMonth && !parsed.byDay && !parsed.byMonthDay)
      return null

    const positions: number[] = []

    for (const raw of bySetPos.split(',')) {
      const token = raw.trim()
      if (!/^[+-]?\d{1,3}$/.test(token))
        return null

      const pos = Number(token)
      if (pos === 0 || Math.abs(pos) > 366)
        return null

      positions.push(pos)
    }

    if (positions.length === 0)
      return null

    parsed.bySetPos = positions
  }

  const weekStart = parts.get('WKST')?.toUpperCase()

  if (weekStart !== undefined) {
    if (!DAY_CODES.includes(weekStart as DayCode))
      return null

    parsed.weekStart = weekStart as DayCode
  }

  return parsed
}

function utcDay(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month, day))
}

function daysInMonth(year: number, monthZeroBased: number): number {
  return utcDay(year, monthZeroBased + 1, 0).getUTCDate()
}

function daysInYear(year: number): number {
  return isValidCalendarDate(year, 2, 29) ? 366 : 365
}

function dayOfYear(date: Date): number {
  const startOfYear = Date.UTC(date.getUTCFullYear(), 0, 1)
  return Math.floor((Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) - startOfYear) / 86_400_000) + 1
}

function createWallFormatter(timezone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
}

function extractWallParts(date: Date, formatter: Intl.DateTimeFormat): WallDateTime {
  const parts = formatter.formatToParts(date)
  let year = 0
  let month = 0
  let day = 0
  let hour = 0
  let minute = 0
  let second = 0

  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value)
    else if (part.type === 'month') month = Number(part.value)
    else if (part.type === 'day') day = Number(part.value)
    else if (part.type === 'hour') hour = Number(part.value) === 24 ? 0 : Number(part.value)
    else if (part.type === 'minute') minute = Number(part.value)
    else if (part.type === 'second') second = Number(part.value)
  }

  return { year, month, day, hour, minute, second }
}

function wallTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  formatter: Intl.DateTimeFormat,
): Date {
  const desiredUtcMs = Date.UTC(year, month - 1, day, hour, minute, second)
  // Start with the offset before a possible transition. If both offsets
  // work for this local time, RFC 5545 specifies the first occurrence.
  let guess = desiredUtcMs - 36 * 3_600_000

  for (let i = 0; i < 3; i++) {
    const actual = extractWallParts(new Date(guess), formatter)
    const actualAsUtcMs = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second)
    const diff = desiredUtcMs - actualAsUtcMs
    if (diff === 0)
      return new Date(guess)

    guess += diff
  }

  return new Date(guess)
}

function formatYmd(year: number, monthOneBased: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(monthOneBased).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** Does `day` (1-based, in a month of `length` days) match a BYMONTHDAY entry? */
function isMonthDay(entry: number, day: number, length: number): boolean {
  return entry > 0 ? entry === day : length + 1 + entry === day
}

/** Does `date` match a BYDAY entry when ordinals count within its month? */
function isByDayInMonth(entry: string, date: Date): boolean {
  const match = entry.match(BYDAY_ENTRY)!
  if (DAY_CODES.indexOf(match[2] as DayCode) !== date.getUTCDay())
    return false
  if (match[1] === undefined)
    return true

  const ordinal = Number(match[1])
  const day = date.getUTCDate()
  const length = daysInMonth(date.getUTCFullYear(), date.getUTCMonth())
  return ordinal > 0 ? Math.ceil(day / 7) === ordinal : Math.ceil((length - day + 1) / 7) === -ordinal
}

/** Does `date` match a BYDAY entry when ordinals count within its year? */
function isByDayInYear(entry: string, date: Date): boolean {
  const match = entry.match(BYDAY_ENTRY)!
  if (DAY_CODES.indexOf(match[2] as DayCode) !== date.getUTCDay())
    return false
  if (match[1] === undefined)
    return true

  const ordinal = Number(match[1])
  const doy = dayOfYear(date)
  const totalDays = daysInYear(date.getUTCFullYear())
  return ordinal > 0 ? Math.ceil(doy / 7) === ordinal : Math.ceil((totalDays - doy + 1) / 7) === -ordinal
}

function applyBySetPos(days: Date[], bySetPos?: number[]): Date[] {
  if (!bySetPos || days.length === 0)
    return days

  const picked = new Map<number, Date>()

  for (const pos of bySetPos) {
    const idx = pos > 0 ? pos - 1 : days.length + pos

    if (idx >= 0 && idx < days.length) {
      const d = days[idx]!
      picked.set(d.getTime(), d)
    }
  }

  return Array.from(picked.values()).sort((a, b) => a.getTime() - b.getTime())
}

/**
 * The calendar days a rule selects in its `period`-th day, week, month or year from
 * `anchor`, in chronological order, with the date that period starts on.
 */
function periodDays(rule: RecurrenceRule, anchor: WallDateTime, period: number): { start: Date, days: Date[] } {
  const year = anchor.year
  const month = anchor.month - 1 // 0-based
  const date = anchor.day
  const anchorWeekday = utcDay(year, month, date).getUTCDay()

  const byMonthMatches = (day: Date) => !rule.byMonth || rule.byMonth.includes(day.getUTCMonth() + 1)
  const byDayInMonth = (day: Date) => !rule.byDay || rule.byDay.some(entry => isByDayInMonth(entry, day))
  const byMonthDayMatches = (day: Date) => {
    if (!rule.byMonthDay)
      return true

    const length = daysInMonth(day.getUTCFullYear(), day.getUTCMonth())
    return rule.byMonthDay.some(entry => isMonthDay(entry, day.getUTCDate(), length))
  }

  if (rule.freq === 'DAILY') {
    const day = utcDay(year, month, date + period)
    const days = byMonthMatches(day) && byDayInMonth(day) && byMonthDayMatches(day) ? [day] : []
    return { start: day, days: applyBySetPos(days, rule.bySetPos) }
  }

  if (rule.freq === 'WEEKLY') {
    const weekStart = DAY_CODES.indexOf(rule.weekStart ?? 'MO')
    const first = utcDay(year, month, date - ((anchorWeekday - weekStart + 7) % 7) + 7 * period)
    const days: Date[] = []

    for (let offset = 0; offset < 7; offset++) {
      const day = utcDay(first.getUTCFullYear(), first.getUTCMonth(), first.getUTCDate() + offset)
      if (!byMonthMatches(day))
        continue

      if (rule.byDay ? byDayInMonth(day) : day.getUTCDay() === anchorWeekday)
        days.push(day)
    }

    return { start: first, days: applyBySetPos(days, rule.bySetPos) }
  }

  if (rule.freq === 'MONTHLY') {
    const first = utcDay(year, month + period, 1)
    if (!byMonthMatches(first))
      return { start: first, days: [] }

    const length = daysInMonth(first.getUTCFullYear(), first.getUTCMonth())
    const days: Date[] = []

    for (let day = 1; day <= length; day++) {
      const candidate = utcDay(first.getUTCFullYear(), first.getUTCMonth(), day)
      const selected = rule.byDay || rule.byMonthDay
        ? byDayInMonth(candidate) && byMonthDayMatches(candidate)
        : day === date
      if (selected)
        days.push(candidate)
    }

    return { start: first, days: applyBySetPos(days, rule.bySetPos) }
  }

  // YEARLY
  const targetYear = year + period
  const yearStart = utcDay(targetYear, 0, 1)
  const days: Date[] = []

  if (rule.byMonth) {
    const sortedMonths = [...new Set(rule.byMonth)].sort((a, b) => a - b)

    for (const bm of sortedMonths) {
      const m = bm - 1
      const length = daysInMonth(targetYear, m)

      if (rule.byDay || rule.byMonthDay) {
        for (let day = 1; day <= length; day++) {
          const candidate = utcDay(targetYear, m, day)
          if (byDayInMonth(candidate) && byMonthDayMatches(candidate))
            days.push(candidate)
        }
      }
      else if (date <= length) {
        days.push(utcDay(targetYear, m, date))
      }
    }
  }
  else if (rule.byDay) {
    const total = daysInYear(targetYear)

    for (let offset = 0; offset < total; offset++) {
      const candidate = utcDay(targetYear, 0, 1 + offset)
      if (byMonthDayMatches(candidate) && rule.byDay.some(entry => isByDayInYear(entry, candidate)))
        days.push(candidate)
    }
  }
  else if (rule.byMonthDay) {
    // Without BYMONTH the days are taken in every month, not only dtstart's
    // (RFC 5545, 3.3.10: BYMONTHDAY expands a YEARLY rule).
    const total = daysInYear(targetYear)

    for (let offset = 0; offset < total; offset++) {
      const candidate = utcDay(targetYear, 0, 1 + offset)
      if (byMonthDayMatches(candidate))
        days.push(candidate)
    }
  }
  else {
    // Plain YEARLY: dtstart's month and day, skipped in a year that does not have it (Feb 29).
    if (isValidCalendarDate(targetYear, month + 1, date))
      days.push(utcDay(targetYear, month, date))
  }

  return { start: yearStart, days: applyBySetPos(days, rule.bySetPos) }
}

function parseExdates(exdates: ReadonlyArray<Date | string> | undefined, formatter: Intl.DateTimeFormat | null): { instants: Set<number>, dates: Set<string> } {
  const instants = new Set<number>()
  const dates = new Set<string>()
  if (!exdates?.length)
    return { instants, dates }

  for (const entry of exdates) {
    if (entry instanceof Date) {
      if (Number.isNaN(entry.getTime()))
        throw new RangeError('expandRecurrence received an invalid Date in exdates')

      instants.add(entry.getTime())
      continue
    }

    const trimmed = entry.trim()
    const ymdDash = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/)

    if (ymdDash) {
      const y = Number(ymdDash[1])
      const m = Number(ymdDash[2])
      const d = Number(ymdDash[3])
      if (!isValidCalendarDate(y, m, d))
        throw new RangeError(`Invalid EXDATE calendar date: "${entry}"`)

      dates.add(formatYmd(y, m, d))
      continue
    }

    const ymdBasic = trimmed.match(/^(\d{4})(\d{2})(\d{2})$/)

    if (ymdBasic) {
      const y = Number(ymdBasic[1])
      const m = Number(ymdBasic[2])
      const d = Number(ymdBasic[3])
      if (!isValidCalendarDate(y, m, d))
        throw new RangeError(`Invalid EXDATE calendar date: "${entry}"`)

      dates.add(formatYmd(y, m, d))
      continue
    }

    const timestamp = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/i)
      ?? trimmed.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i)

    if (timestamp) {
      const y = Number(timestamp[1])
      const m = Number(timestamp[2])
      const d = Number(timestamp[3])
      const hh = Number(timestamp[4])
      const mm = Number(timestamp[5])
      const ss = Number(timestamp[6])
      if (!isValidCalendarDate(y, m, d) || !isValidTimeOfDay(hh, mm, ss))
        throw new RangeError(`Invalid EXDATE date-time: "${entry}"`)

      const basic = timestamp.length === 8
      const zone = basic ? timestamp[7] : timestamp[8]
      const ms = basic ? 0 : Number((timestamp[7] ?? '').padEnd(3, '0').slice(0, 3))
      const parsed = !zone && formatter
        ? wallTimeToUtc(y, m, d, hh, mm, ss, formatter).getTime() + ms
        : zone && zone.toUpperCase() !== 'Z'
          ? Date.parse(trimmed)
          : Date.UTC(y, m - 1, d, hh, mm, ss, ms)
      if (Number.isNaN(parsed))
        throw new RangeError(`Invalid EXDATE date-time: "${entry}"`)

      instants.add(parsed)
      continue
    }

    throw new RangeError(`Invalid EXDATE value: "${entry}"`)
  }

  return { instants, dates }
}

/**
 * Occurrence start times for `rule` anchored at `dtstart`, intersected with
 * [windowStart, windowEnd]. COUNT/UNTIL are honored from the anchor, so a
 * window in the middle of a COUNT=10 series sees only the occurrences that
 * fall inside it. Supports optional IANA `timezone` (preserving wall-clock time
 * across DST transitions) and `exdates` exclusions. Capped defensively at 1000 occurrences.
 */
export function expandRecurrence(
  rule: RecurrenceRule,
  dtstart: Date,
  windowStart: Date,
  windowEnd: Date,
  options?: ExpandRecurrenceOptions,
): Date[] {
  // An invalid date compares false with everything, so the walk would never end.
  if ([dtstart, windowStart, windowEnd].some(date => Number.isNaN(date.getTime())))
    throw new RangeError('expandRecurrence needs valid dates for dtstart and the window')
  if (rule.until && Number.isNaN(rule.until.getTime()))
    throw new RangeError('expandRecurrence requires a valid until date')
  if (!Number.isSafeInteger(rule.interval) || rule.interval < 1)
    throw new RangeError('expandRecurrence requires a positive safe integer interval')
  if (rule.count !== undefined && (!Number.isSafeInteger(rule.count) || rule.count < 1))
    throw new RangeError('expandRecurrence requires a positive safe integer count')

  const formatter = options?.timezone ? createWallFormatter(options.timezone) : null
  const anchor: WallDateTime = formatter
    ? extractWallParts(dtstart, formatter)
    : {
        year: dtstart.getUTCFullYear(),
        month: dtstart.getUTCMonth() + 1,
        day: dtstart.getUTCDate(),
        hour: dtstart.getUTCHours(),
        minute: dtstart.getUTCMinutes(),
        second: dtstart.getUTCSeconds(),
      }

  const excluded = parseExdates(options?.exdates, formatter)

  const results: Date[] = []
  const hardCap = 1000
  const maxPeriods = 100_000
  // Buffer for timezone offsets up to +/-14h when comparing period start UTC midnight
  const tzBufferMs = formatter ? 86_400_000 : 0
  let emitted = 0

  for (let period = 0, iterations = 0; iterations < maxPeriods; period += rule.interval, iterations++) {
    const { start, days } = periodDays(rule, anchor, period)
    if (start.getTime() - tzBufferMs > windowEnd.getTime() || (rule.until && start.getTime() - tzBufferMs > rule.until.getTime()))
      return results

    for (const day of days) {
      const occYear = day.getUTCFullYear()
      const occMonth = day.getUTCMonth() + 1
      const occDay = day.getUTCDate()

      // During a repeated hour the caller's explicit start disambiguates the first date.
      const sameDay = occYear === anchor.year && occMonth === anchor.month && occDay === anchor.day
      const occurrence = sameDay
        ? new Date(dtstart)
        : formatter
          ? wallTimeToUtc(occYear, occMonth, occDay, anchor.hour, anchor.minute, anchor.second, formatter)
          : new Date(Date.UTC(occYear, occMonth - 1, occDay, anchor.hour, anchor.minute, anchor.second))

      occurrence.setUTCMilliseconds(dtstart.getUTCMilliseconds())
      if (occurrence.getTime() < dtstart.getTime())
        continue

      const cutoffValue = rule.untilDateOnly ? day : occurrence
      if (occurrence.getTime() > windowEnd.getTime() || (rule.until && cutoffValue > rule.until))
        return results
      if (rule.count !== undefined && emitted >= rule.count)
        return results

      emitted++

      if (excluded.instants.has(occurrence.getTime()) || excluded.dates.has(formatYmd(occYear, occMonth, occDay)))
        continue

      if (occurrence.getTime() >= windowStart.getTime()) {
        results.push(occurrence)
        if (results.length >= hardCap)
          return results
      }
    }
  }

  return results
}
