/**
 * Subscribable calendar feeds: many events, one `text/calendar` body a
 * parent adds once (`webcal://.../calendar.ics`) and their calendar app
 * refreshes forever. This is the counterpart to the single-event
 * "add to calendar" links the generators produce.
 */

export interface CalendarFeedEvent {
  /** Stable per event - a changed UID reads as delete + recreate. */
  uid: string
  title: string
  start: Date
  end: Date
  allDay?: boolean
  description?: string
  location?: string
  url?: string
  /** RFC 5545 RRULE value (no `RRULE:` prefix); clients expand it themselves. */
  rrule?: string
  /** Excluded occurrence instants (RFC 5545 EXDATE). */
  exdates?: readonly Date[]
  /** Bump on every edit so clients pick the newer copy. */
  sequence?: number
  /** Last modification, for SEQUENCE tie-breaking. */
  updatedAt?: Date
}

export interface CalendarFeedOptions {
  /** Calendar display name (X-WR-CALNAME). */
  name: string
  /** Advisory IANA timezone for the calendar as a whole. */
  timezone?: string
  /** Suggested refresh cadence (emitted as both REFRESH-INTERVAL and X-PUBLISHED-TTL). @default 'PT1H' */
  refreshInterval?: string
  /** Optional explicit X-PUBLISHED-TTL override; defaults to refreshInterval ('PT1H'). */
  publishedTtl?: string
  prodId?: string
  events: readonly CalendarFeedEvent[]
}

export interface CalendarFeedHeaders {
  'Content-Type': 'text/calendar; charset=utf-8'
  'Content-Disposition': string
  'Cache-Control': 'public, max-age=300'
  [key: string]: string
}

/** RFC 5545 TEXT escaping: backslash, semicolon, comma, newline (CRLF, bare CR, or LF). */
export function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n')
}

const utf8 = new TextEncoder()

/** Octets in `text` as UTF-8, which is what the 75-octet line limit counts. */
function octets(text: string): number {
  return utf8.encode(text).length
}

/** Fold lines longer than 75 octets with CRLF + space continuations in O(N) time. */
export function foldIcsLine(line: string): string {
  if (octets(line) <= 75)
    return line

  const pieces: string[] = []
  let current = ''
  let currentBytes = 0

  for (const char of line) {
    // +1 leading space on continuation lines keeps every physical line <= 75.
    const limit = pieces.length === 0 ? 75 : 74
    const charBytes = utf8.encode(char).length

    if (currentBytes + charBytes > limit) {
      pieces.push(current)
      current = char
      currentBytes = charBytes
    }
    else {
      current += char
      currentBytes += charBytes
    }
  }

  if (current)
    pieces.push(current)

  return pieces.map((piece, index) => (index === 0 ? piece : ` ${piece}`)).join('\r\n')
}

/** `20261012T170000Z`: an RFC 5545 UTC date-time, read off the instant, never the host's clock. */
export function utcStamp(date: Date): string {
  return `${date.toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`
}

/** `20261012`: the instant's UTC calendar date. */
export function dateStamp(date: Date): string {
  return date.toISOString().replace(/-/g, '').slice(0, 8)
}

/**
 * Compute the RFC 5545 exclusive end date for an all-day event whose `from` and
 * `to` are inclusive calendar dates (e.g. Oct 12..Oct 13 -> Oct 14, same-day
 * Oct 12..Oct 12 -> Oct 13).
 */
export function exclusiveAllDayEnd(from: Date, to: Date): Date {
  // Date.UTC would map years 0 through 99 to the twentieth century.
  const end = new Date(Math.max(from.getTime(), to.getTime()))
  end.setUTCHours(0, 0, 0, 0)
  end.setUTCDate(end.getUTCDate() + 1)
  return end
}

/**
 * A value that is not TEXT, so it cannot be escaped: a control character in it
 * is refused. A line break would end the property and start whatever follows,
 * in every subscriber's calendar.
 */
function structural(name: string, value: string, uid?: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(value))
    throw new Error(`Calendar feed${uid ? ` event "${uid}"` : ''}: ${name} has a control character (a line break would start new calendar lines): ${JSON.stringify(value)}`)

  return value
}

/**
 * A URL as URL parsing reads it: tab, CR and LF are removed (WHATWG URL does
 * exactly that), so no URL changes meaning, and none can end the line.
 */
function uriValue(url: string): string {
  const cleaned = url.replace(/[\t\r\n]/g, '').trim()
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(cleaned))
    throw new Error(`Calendar feed URL contains control characters: ${JSON.stringify(url)}`)

  let parsed: URL

  try {
    parsed = new URL(cleaned)
  }
  catch {
    throw new Error(`Calendar feed URL is invalid: ${JSON.stringify(url)}`)
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new Error(`Calendar feed URL must use http:// or https://: ${JSON.stringify(url)}`)

  return parsed.toString()
}

/** The complete VCALENDAR body. Serve with {@link calendarFeedHeaders}. */
export function buildCalendarFeed(options: CalendarFeedOptions): string {
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${escapeIcsText(options.prodId ?? '-//Stacks//calendar-api//EN')}`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcsText(options.name)}`,
  ]

  if (options.timezone)
    lines.push(`X-WR-TIMEZONE:${escapeIcsText(options.timezone)}`)

  const refreshInterval = structural('refreshInterval', options.refreshInterval ?? 'PT1H')
  const publishedTtl = structural('publishedTtl', options.publishedTtl ?? refreshInterval)
  lines.push(`REFRESH-INTERVAL;VALUE=DURATION:${refreshInterval}`)
  lines.push(`X-PUBLISHED-TTL:${publishedTtl}`)

  for (const event of options.events) {
    lines.push('BEGIN:VEVENT')
    lines.push(`UID:${escapeIcsText(event.uid)}`)
    lines.push(`DTSTAMP:${utcStamp(event.updatedAt ?? event.start)}`)
    lines.push(`SUMMARY:${escapeIcsText(event.title)}`)

    if (event.allDay) {
      lines.push(`DTSTART;VALUE=DATE:${dateStamp(event.start)}`)
      // DTEND on all-day events is exclusive per RFC 5545 §3.6.1.
      lines.push(`DTEND;VALUE=DATE:${dateStamp(exclusiveAllDayEnd(event.start, event.end))}`)
    }
    else {
      lines.push(`DTSTART:${utcStamp(event.start)}`)
      lines.push(`DTEND:${utcStamp(event.end)}`)
    }

    if (event.rrule)
      lines.push(`RRULE:${structural('rrule', event.rrule, event.uid).replace(/^RRULE:/i, '')}`)

    if (event.exdates?.length) {
      if (event.allDay)
        lines.push(`EXDATE;VALUE=DATE:${event.exdates.map(dateStamp).join(',')}`)
      else
        lines.push(`EXDATE:${event.exdates.map(utcStamp).join(',')}`)
    }

    if (event.description)
      lines.push(`DESCRIPTION:${escapeIcsText(event.description)}`)
    if (event.location)
      lines.push(`LOCATION:${escapeIcsText(event.location)}`)
    if (event.url)
      lines.push(`URL:${uriValue(event.url)}`)

    if (event.sequence !== undefined) {
      if (!Number.isInteger(event.sequence) || event.sequence < 0)
        throw new Error(`Calendar feed event "${event.uid}": sequence must be a whole number of at least 0, got ${JSON.stringify(event.sequence)}`)

      lines.push(`SEQUENCE:${event.sequence}`)
    }

    lines.push('END:VEVENT')
  }

  lines.push('END:VCALENDAR')
  return `${lines.map(foldIcsLine).join('\r\n')}\r\n`
}

/** Response headers for serving a feed at a stable URL. */
export function calendarFeedHeaders(filename = 'calendar.ics'): CalendarFeedHeaders {
  // eslint-disable-next-line no-control-regex
  const safeName = filename.replace(/[\u0000-\u001F\u007F"\\/;]/g, '').trim() || 'calendar.ics'
  return {
    'Content-Type': 'text/calendar; charset=utf-8',
    'Content-Disposition': `inline; filename="${safeName}"`,
    // Feeds are polled by calendar clients on their own schedule; a short
    // shared cache absorbs herd refreshes without staling edits for long.
    'Cache-Control': 'public, max-age=300',
  }
}
