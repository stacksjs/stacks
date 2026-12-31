/**
 * Native 5-field cron expression parser.
 *
 * The same call shape as Bun.cron.parse(), but not a stand-in for it: that one
 * reads an expression in the process's local time, this one in UTC or in the
 * `tz` it is given, so the answer does not depend on where the server is.
 *
 * Supports:
 * - Standard 5-field format: minute hour dayOfMonth month dayOfWeek
 * - Nicknames: @yearly, @annually, @monthly, @weekly, @daily, @midnight, @hourly
 * - Operators: * (all), , (list), - (range), / (step)
 * - Named values: JAN-DEC, SUN-SAT (case-insensitive)
 * - POSIX OR logic: when both dayOfMonth and dayOfWeek are restricted (neither
 *   starts with *), the expression matches when either condition is true. A
 *   field starting with * (a bare star, or a stepped star such as every 2nd
 *   day) is unrestricted for this rule, as in Vixie cron and cronie, so every
 *   2nd day of the month on Tuesdays means odd days that are Tuesdays
 */

/** Standard Vixie cron schedule nicknames supported by {@link parseCron}. */
export type CronNickname =
  | '@yearly'
  | '@annually'
  | '@monthly'
  | '@weekly'
  | '@daily'
  | '@midnight'
  | '@hourly'

/** Cron expression or standard nickname with literal autocomplete. */
// eslint-disable-next-line ts/no-empty-object-type
export type CronExpression = CronNickname | (string & {})

/** Common IANA timezone identifiers with literal autocomplete for cron evaluation. */
export type CronTimezone =
  | 'UTC'
  | 'America/New_York'
  | 'America/Chicago'
  | 'America/Denver'
  | 'America/Los_Angeles'
  | 'America/Phoenix'
  | 'America/Toronto'
  | 'Europe/London'
  | 'Europe/Paris'
  | 'Europe/Berlin'
  | 'Asia/Tokyo'
  | 'Asia/Singapore'
  | 'Australia/Sydney'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

const NICKNAMES: Record<CronNickname, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
}

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
  january: 1, february: 2, march: 3, april: 4, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
}

const DAY_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
}

/** One comma-separated part of a field once names are numbers: `*`, `5`, `1-5`, each with an optional `/step`. */
const PART = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/

function resolveNames(value: string, names: Record<string, number>, isDow = false): string {
  const parts = value.split(',')
  return parts.map((rawPart) => {
    const slashIdx = rawPart.indexOf('/')
    const rangePart = slashIdx === -1 ? rawPart : rawPart.slice(0, slashIdx)
    const stepSuffix = slashIdx === -1 ? '' : rawPart.slice(slashIdx)

    if (rangePart.includes('-')) {
      const dashIdx = rangePart.indexOf('-')
      const rawStart = rangePart.slice(0, dashIdx)
      const rawEnd = rangePart.slice(dashIdx + 1)
      const resolvedStart = rawStart.replace(/^[a-z]+$/i, (match) => {
        const num = names[match.toLowerCase()]
        if (num === undefined) throw new Error(`Invalid cron value: ${match}`)

        return String(num)
      })
      const resolvedEnd = rawEnd.replace(/^[a-z]+$/i, (match) => {
        const lower = match.toLowerCase()
        const num = names[lower]
        if (num === undefined) throw new Error(`Invalid cron value: ${match}`)
        if (isDow && num === 0 && /^\d+$/.test(resolvedStart) && Number(resolvedStart) > 0)
          return '7'

        return String(num)
      })
      return `${resolvedStart}-${resolvedEnd}${stepSuffix}`
    }

    const resolvedSingle = rangePart.replace(/^[a-z]+$/i, (match) => {
      const num = names[match.toLowerCase()]
      if (num === undefined) throw new Error(`Invalid cron value: ${match}`)

      return String(num)
    })

    return `${resolvedSingle}${stepSuffix}`
  }).join(',')
}

function parseField(field: string, min: number, max: number, names?: Record<string, number>, isDow = false): Set<number> {
  const resolved = names ? resolveNames(field, names, isDow) : field
  const values = new Set<number>()
  // For day-of-week, 7 is an alias for Sunday (0) accepted as an explicit single
  // value or range endpoint (e.g. `5-7`, `FRI-SUN`), while `*` and `start/step`
  // expand across 0..6 so `1/2` yields Mon/Wed/Fri rather than adding Sunday.
  const stepMax = isDow ? 6 : max

  for (const part of resolved.split(',')) {
    // The whole part, not a prefix of it. parseInt reads `1W` and `1#2` as
    // `1`, so Quartz syntax this parser does not have used to run on the
    // wrong days instead of being refused.
    const match = PART.exec(part)
    if (!match)
      throw new Error(`Invalid cron value: ${part}`)

    const [, range = '', stepText] = match
    const step = stepText === undefined ? 1 : Number(stepText)
    if (!Number.isSafeInteger(step) || step <= 0) throw new Error(`Invalid step: ${step}`)

    if (range === '*') {
      for (let i = min; i <= stepMax; i += step) values.add(i)
    }
    else if (range.includes('-')) {
      const [start, end] = range.split('-').map(Number) as [number, number]
      if (start < min || end > max) throw new Error(`Range out of bounds: ${range} (${min}-${max})`)
      // A range that runs backwards selects nothing, and a schedule that
      // matches nothing never runs: `0 22-2 * * *` returned null forever.
      if (start > end) throw new Error(`Range must be ascending: ${range} (list both ends, e.g. '${start}-${max},${min}-${end}')`)

      for (let i = start; i <= end; i += step) values.add(i)
    }
    else {
      const num = Number(range)
      if (num < min || num > max) throw new Error(`Value out of range: ${num} (${min}-${max})`)
      // `5/15` is "from 5, every 15", as Bun and cronie read it. It used to be
      // the single value 5, with the step thrown away.
      if (stepText === undefined) {
        values.add(num)
      }
      else {
        const startNum = isDow && num === 7 ? 0 : num
        for (let i = startNum; i <= stepMax; i += step) values.add(i)
      }
    }
  }

  return values
}

const MAX_DAYS_PER_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

function daysInCalendarMonth(year: number, month: number): number {
  if (month === 2)
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28

  return MAX_DAYS_PER_MONTH[month] ?? 31
}

function hasPossibleMonthDay(months: Set<number>, daysOfMonth: Set<number>): boolean {
  for (const m of months) {
    const maxDay = MAX_DAYS_PER_MONTH[m] ?? 31

    for (const day of daysOfMonth) {
      if (day <= maxDay) return true
    }
  }

  return false
}

/**
 * Options for `parseCron` (stacksjs/stacks#1877 Cr-5).
 */
export interface ParseCronOptions {
  /**
   * IANA timezone (e.g. `'America/Los_Angeles'`) the cron expression
   * should be interpreted against. When set, field comparisons run
   * in local time within that zone — `'0 14 * * *'` fires at 14:00
   * local instead of 14:00 UTC. Defaults to UTC for backwards-compat.
   *
   * **DST caveat (Cr-1, deferred):** spring-forward (e.g. 02:00→03:00
   * in US Pacific) and fall-back (02:00 happens twice) can cause
   * fires to be skipped or duplicated for expressions whose hour
   * lands in the transition window. Most scheduled tasks don't care
   * because they fire on the 0th minute of every hour. Tasks that
   * MUST fire exactly once during the transition need a TZ-aware
   * scheduler layer above this parser.
   */
  tz?: CronTimezone
}

/**
 * Parse a cron expression and return the next matching Date.
 *
 * @param expression - A 5-field cron expression or nickname (@daily, etc.)
 * @param relativeDate - Starting point for the search (defaults to Date.now())
 * @param options - Optional `{ tz }` for timezone-local interpretation
 * @returns The next Date matching the expression, or null if no match within ~4 years
 */
export function parseCron(expression: CronExpression, relativeDate?: Date | number, options: ParseCronOptions = {}): Date | null {
  if (typeof expression !== 'string')
    throw new TypeError('Invalid cron expression: expected a string')

  const trimmed = expression.trim()
  const normalized = trimmed.startsWith('@')
    ? (NICKNAMES as Record<string, string>)[trimmed.toLowerCase()] ?? trimmed
    : trimmed

  let fields = normalized.split(/\s+/).filter(Boolean)

  // A leading seconds field (Quartz, Spring) is accepted only as `0`, which
  // is the five-field expression after it. This parser has minute
  // resolution, so any other seconds field would be dropped and the schedule
  // would run at a different time than it says: `* * * * * *` is every
  // second, and used to come out every minute. The scheduler's `.cron()`
  // runs `*` and `*\/N` seconds itself and refuses the rest the same way.
  if (fields.length === 6) {
    if (fields[0] !== '0')
      throw new Error(`Invalid cron expression: '${expression}' runs on seconds ('${fields[0]}'), and this parser has minute resolution. Use a seconds field of 0, or the scheduler's .everySecond() / .cron('*/N * * * * *')`)

    fields = fields.slice(1)
  }

  if (fields.length !== 5) {
    throw new Error(`Invalid cron expression: expected 5 fields (or 6 with leading seconds), got ${fields.length}`)
  }

  const [minuteField, hourField, domField, monthField, dowField] = fields as [string, string, string, string, string]
  const minutes = parseField(minuteField, 0, 59)
  const hours = parseField(hourField, 0, 23)
  const daysOfMonth = parseField(domField, 1, 31)
  const months = parseField(monthField, 1, 12, MONTH_NAMES)
  const daysOfWeek = parseField(dowField, 0, 7, DAY_NAMES, true)

  // Normalize Sunday: 7 → 0
  if (daysOfWeek.has(7)) {
    daysOfWeek.add(0)
    daysOfWeek.delete(7)
  }

  // POSIX: if both dayOfMonth and dayOfWeek are restricted, use OR logic. A
  // field that starts with `*` counts as unrestricted, as Vixie cron's
  // DOM_STAR/DOW_STAR do: `*/2` with a weekday was OR here, so one expression
  // ran on different days in-process and in the OS crontab register() writes.
  const domWild = domField.startsWith('*')
  const dowWild = dowField.startsWith('*')

  // Start point
  const reference = relativeDate === undefined ? Date.now() : relativeDate
  const base = reference instanceof Date ? reference.getTime() : reference

  if (!Number.isFinite(base) || Math.abs(base) > 8_640_000_000_000_000) {
    throw new Error('Invalid date')
  }

  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('Invalid cron options: expected an object with an optional tz property')

  // Reject explicit empty/blank timezone string rather than silently falling back to UTC.
  if (options.tz !== undefined && (typeof options.tz !== 'string' || !options.tz.trim())) {
    throw new RangeError('Invalid timezone: timezone must be a non-empty IANA timezone name')
  }

  // When a timezone is configured, build a part-extractor that reads
  // local time in that zone instead of UTC (stacksjs/stacks#1877 Cr-5).
  const tz = options.tz
  const getParts = tz
    ? makeTzPartsExtractor(tz)
    : (date: Date) => ({
        year: date.getUTCFullYear(),
        month: date.getUTCMonth() + 1,
        day: date.getUTCDate(),
        hour: date.getUTCHours(),
        minute: date.getUTCMinutes(),
        dow: date.getUTCDay(),
      })

  // Static calendar impossibility check (e.g. Feb 30/31, Apr 31) when day-of-week
  // is unrestricted so day-of-month is strictly required.
  if (dowWild && !domWild && !hasPossibleMonthDay(months, daysOfMonth)) {
    return null
  }

  // Begin search from the next minute
  const d = new Date(Math.floor(base))
  d.setUTCSeconds(0, 0)
  d.setUTCMinutes(d.getUTCMinutes() + 1)

  // Four years between local leap days can span more than 1461 UTC days
  // when a zone moves west. Allow for a full date line change.
  const maxTime = d.getTime() + (1461 + (tz ? 1 : 0)) * 86_400_000

  // A change of UTC offset can expose a matching minute inside a jump.
  // Compare the expected and actual local clock, halving across a change
  // until we can safely advance, always by at least one minute.
  function advance(minutes: number, parts: ReturnType<typeof getParts>): void {
    const start = d.getTime()

    if (!tz) {
      d.setTime(start + minutes * 60_000)
      return
    }

    const minuteOfWeek = (parts.dow * 24 + parts.hour) * 60 + parts.minute

    while (minutes > 1) {
      d.setTime(start + minutes * 60_000)

      if (Number.isFinite(d.getTime())) {
        const next = getParts(d)
        if ((next.dow * 24 + next.hour) * 60 + next.minute === (minuteOfWeek + minutes) % (7 * 24 * 60))
          return
      }

      minutes = Math.floor(minutes / 2)
    }

    d.setTime(start + 60_000)
  }

  while (d.getTime() < maxTime) {
    const parts = getParts(d)

    // Month check
    if (!months.has(parts.month)) {
      const days = daysInCalendarMonth(parts.year, parts.month) - parts.day + 1
      advance((days * 24 - parts.hour) * 60 - parts.minute, parts)
      continue
    }

    // Day check (POSIX OR logic)
    const domMatch = daysOfMonth.has(parts.day)
    const dowMatch = daysOfWeek.has(parts.dow)

    // A bare `*` already fills every day, so AND leaves the other field in charge.
    const dayMatch = (domWild || dowWild) ? (domMatch && dowMatch) : (domMatch || dowMatch)

    if (!dayMatch) {
      advance((24 - parts.hour) * 60 - parts.minute, parts)
      continue
    }

    // Hour check
    if (!hours.has(parts.hour)) {
      advance(60 - parts.minute, parts)
      continue
    }

    // Minute check
    if (!minutes.has(parts.minute)) {
      d.setUTCMinutes(d.getUTCMinutes() + 1, 0, 0)
      continue
    }

    return new Date(d.getTime())
  }

  return null // No match within ~4 years (e.g. Feb 30)
}

/**
 * Build a part-extractor for the given IANA timezone. Uses
 * `Intl.DateTimeFormat.formatToParts` which is fast in Bun and
 * handles DST automatically (the same instant in UTC may produce
 * different local parts on either side of a transition).
 *
 * The day-of-week is computed via the `weekday: 'short'` field
 * mapped to 0-6 (Sunday = 0) to match the cron convention.
 */
const TZ_PARTS_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>()
const MAX_TZ_FORMATTERS = 64
const DOW_MAP: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

function getCachedTzFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = TZ_PARTS_FORMATTER_CACHE.get(tz)

  if (!fmt) {
    if (TZ_PARTS_FORMATTER_CACHE.size >= MAX_TZ_FORMATTERS)
      TZ_PARTS_FORMATTER_CACHE.clear()
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
    })
    TZ_PARTS_FORMATTER_CACHE.set(tz, fmt)
  }

  return fmt
}

function makeTzPartsExtractor(tz: string): (d: Date) => { year: number, month: number, day: number, hour: number, minute: number, dow: number } {
  const fmt = getCachedTzFormatter(tz)
  return (d: Date) => {
    const parts = fmt.formatToParts(d)
    let year = 0
    let month = 0
    let day = 0
    let hour = 0
    let minute = 0
    let dow = 0

    for (const p of parts) {
      if (p.type === 'year') year = Number.parseInt(p.value, 10)
      else if (p.type === 'month') month = Number.parseInt(p.value, 10)
      else if (p.type === 'day') day = Number.parseInt(p.value, 10)
      else if (p.type === 'hour') hour = Number.parseInt(p.value, 10) % 24 // 24:00 → 00 normalization
      else if (p.type === 'minute') minute = Number.parseInt(p.value, 10)
      else if (p.type === 'weekday') dow = DOW_MAP[p.value] ?? 0
    }

    return { year, month, day, hour, minute, dow }
  }
}
