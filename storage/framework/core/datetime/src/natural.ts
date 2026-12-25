/**
 * Natural-language date & time parser for snooze, send-later, follow-up
 * reminders, and quick scheduling (e.g. "in 3h", "tomorrow 9am",
 * "next tue 2:30pm", "fri evening", "jan 15 14:00").
 */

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

function applyClock(base: Date, clock: ParsedClock | null, fallbackHours = 9): Date {
  const out = new Date(base.getTime())
  if (clock)
    out.setHours(clock.hours, clock.minutes, 0, 0)
  else
    out.setHours(fallbackHours, 0, 0, 0)
  return out
}

export function parseNaturalDate(input: string, now = new Date()): Date | null {
  const raw = String(input || '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (!raw)
    return null

  // 1. Relative offset: "in 30m", "in 2 hours", "in 3 days", "in 1 week", "+2h", "2d"
  const relMatch = raw.match(/^(?:in\s+|\+)?(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks)$/)

  if (relMatch) {
    const amount = Number(relMatch[1])
    const unit = relMatch[2]!
    if (!Number.isFinite(amount) || amount <= 0)
      return null

    const d = new Date(now.getTime())
    if (unit.startsWith('m'))
      d.setMinutes(d.getMinutes() + amount)
    else if (unit.startsWith('h'))
      d.setHours(d.getHours() + amount)
    else if (unit.startsWith('d'))
      d.setDate(d.getDate() + amount)
    else if (unit.startsWith('w'))
      d.setDate(d.getDate() + amount * 7)
    d.setSeconds(0, 0)
    return d
  }

  // 2. Named shortcuts
  if (raw === 'later' || raw === 'later today') {
    const d = new Date(now.getTime() + 3 * 3_600_000)
    d.setMinutes(0, 0, 0)
    return d
  }

  if (raw === 'tonight' || raw === 'this evening') {
    const d = applyClock(now, { hours: 18, minutes: 0 })
    if (d.getTime() <= now.getTime())
      d.setHours(20, 0, 0, 0)
    return d
  }

  if (raw === 'this weekend' || raw === 'weekend') {
    const d = new Date(now.getTime())
    const daysToSat = ((6 - d.getDay()) + 7) % 7 || 7
    d.setDate(d.getDate() + daysToSat)
    return applyClock(d, { hours: 9, minutes: 0 })
  }

  if (raw === 'next week') {
    const d = new Date(now.getTime())
    const daysToMon = ((8 - d.getDay()) % 7) || 7
    d.setDate(d.getDate() + daysToMon)
    return applyClock(d, { hours: 9, minutes: 0 })
  }

  if (raw === 'next month') {
    const d = new Date(now.getFullYear(), now.getMonth() + 1, 1, 9, 0, 0, 0)
    return d
  }

  // 3. "today [time]" / "tomorrow [time]"
  const dayWord = raw.match(/^(today|tomorrow|tmr|tmrw)(?:\s+(.*))?$/)

  if (dayWord) {
    const d = new Date(now.getTime())
    if (dayWord[1] !== 'today')
      d.setDate(d.getDate() + 1)
    const clock = dayWord[2] ? parseClockToken(dayWord[2]) : null
    if (dayWord[2] && !clock)
      return null

    return applyClock(d, clock, 9)
  }

  // 4. "[next|this] <weekday> [time]"
  const wdMatch = raw.match(/^(?:(next|this)\s+)?(sun|sunday|mon|monday|tue|tues|tuesday|wed|wednesday|thu|thur|thurs|thursday|fri|friday|sat|saturday)(?:\s+(.*))?$/)

  if (wdMatch) {
    const qualifier = wdMatch[1]
    const targetDay = WEEKDAYS[wdMatch[2]!]!
    const clock = wdMatch[3] ? parseClockToken(wdMatch[3]) : null
    if (wdMatch[3] && !clock)
      return null

    const d = new Date(now.getTime())
    let delta = (targetDay - d.getDay() + 7) % 7
    if (delta === 0)
      delta = qualifier === 'this' ? 0 : 7
    else if (qualifier === 'next' && delta < 7 && d.getDay() > targetDay)
      delta += 0
    d.setDate(d.getDate() + delta)
    const result = applyClock(d, clock, 9)
    if (result.getTime() <= now.getTime())
      result.setDate(result.getDate() + 7)
    return result
  }

  // 5. "<month> <day> [year] [time]" (e.g., "jan 15", "dec 28 2pm")
  const monthMatch = raw.match(/^([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:\s+(.*))?$/)

  if (monthMatch && monthMatch[1]! in MONTHS) {
    const month = MONTHS[monthMatch[1]!]!
    const day = Number(monthMatch[2])
    const explicitYear = monthMatch[3] ? Number(monthMatch[3]) : undefined
    const clock = monthMatch[4] ? parseClockToken(monthMatch[4]) : null
    if (monthMatch[4] && !clock)
      return null
    if (day < 1 || day > 31)
      return null

    const year = explicitYear ?? now.getFullYear()
    const d = applyClock(new Date(year, month, day, 9, 0, 0, 0), clock, 9)
    if (d.getMonth() !== month || d.getDate() !== day)
      return null

    if (!explicitYear && d.getTime() <= now.getTime())
      d.setFullYear(year + 1)
    return d
  }

  // 6. ISO date with optional time: "2027-01-10" or "2027-01-10 9am"
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[\st]+(.*))?$/)

  if (isoMatch) {
    const year = Number(isoMatch[1])
    const month = Number(isoMatch[2]) - 1
    const day = Number(isoMatch[3])
    const clock = isoMatch[4] ? parseClockToken(isoMatch[4]) : null
    if (isoMatch[4] && !clock)
      return null

    const d = applyClock(new Date(year, month, day, 9, 0, 0, 0), clock, 9)
    if (d.getFullYear() !== year || d.getMonth() !== month || d.getDate() !== day)
      return null

    return d
  }

  // 7. Bare clock time today (or tomorrow if already passed): "3pm", "14:30"
  const bareClock = parseClockToken(raw)

  if (bareClock) {
    const d = applyClock(now, bareClock)
    if (d.getTime() <= now.getTime())
      d.setDate(d.getDate() + 1)
    return d
  }

  return null
}
