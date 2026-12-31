import { zonedTimeToUtc } from '@stacksjs/datetime'
import { escapeIcsText, foldIcsLine } from './feed'
import { ianaZoneOf, instantInZone, TimeZoneReader, wallClockMs } from './timezone'

/**
 * RFC 5545 VEVENT parser and RFC 5546 iTIP RSVP (`METHOD:REPLY`) builder.
 *
 * Parses inbound `.ics` / `text/calendar` invites (from Google Calendar,
 * Outlook, Apple Calendar, Fastmail, etc.) and generates standards-compliant
 * Accept / Tentative / Decline reply payloads.
 */

export type RsvpPartstat = 'ACCEPTED' | 'TENTATIVE' | 'DECLINED'

// eslint-disable-next-line ts/no-empty-object-type
export type IcsPartstat = 'NEEDS-ACTION' | RsvpPartstat | 'DELEGATED' | (string & {})

// eslint-disable-next-line ts/no-empty-object-type
export type IcsAttendeeRole = 'CHAIR' | 'REQ-PARTICIPANT' | 'OPT-PARTICIPANT' | 'NON-PARTICIPANT' | (string & {})

// eslint-disable-next-line ts/no-empty-object-type
export type IcsMethod = 'PUBLISH' | 'REQUEST' | 'REPLY' | 'ADD' | 'CANCEL' | 'REFRESH' | 'COUNTER' | 'DECLINECOUNTER' | (string & {})

// eslint-disable-next-line ts/no-empty-object-type
export type IcsEventStatus = 'TENTATIVE' | 'CONFIRMED' | 'CANCELLED' | (string & {})

export interface ParsedIcsAttendee {
  email: string
  name?: string
  partstat?: IcsPartstat
  role?: IcsAttendeeRole
}

export interface ParsedIcsEvent {
  uid: string
  summary: string
  description: string
  location: string
  startIso: string
  endIso: string
  startMs: number
  endMs: number
  allDay: boolean
  method: IcsMethod
  status: IcsEventStatus
  sequence: number
  rrule?: string
  organizerEmail: string
  organizerName: string
  attendees: ParsedIcsAttendee[]
  meetingUrl?: string
  /**
   * The IANA zone the start was given in, when there is one. An `rrule` repeats
   * on that zone's clock: pass it to `expandRecurrence` as `timezone`.
   */
  timeZone?: string
}

export interface BuildIcsRsvpReplyInput {
  event: ParsedIcsEvent
  attendeeEmail: string
  attendeeName?: string
  partstat: RsvpPartstat
  prodId?: string
}

export interface ParseIcsOptions {
  /**
   * IANA zone for times that name none ("floating" times, which mean the
   * reader's own clock) or name one nobody can identify. Default: this
   * process's zone.
   */
  timeZone?: string
}

function unfoldIcsLines(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const rawLines = normalized.split('\n')
  const unfolded: string[] = []

  for (const line of rawLines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && unfolded.length > 0)
      unfolded[unfolded.length - 1] += line.slice(1)
    else if (line.length > 0)
      unfolded.push(line)
  }

  return unfolded
}

function unescapeIcsText(value: string): string {
  // One pass: `\\n` is a backslash and an n, not an escaped line break.
  return value.replace(/\\([\\;,n])/gi, (_, escaped: string) => escaped.toLowerCase() === 'n' ? '\n' : escaped)
}

type IcsProperty = NonNullable<ReturnType<typeof parsePropertyLine>>

interface IcsMoment {
  ms: number
  allDay: boolean
  /** The reading of the event's own clock, as if it were UTC. */
  wallMs: number
  /** The instant at which that clock shows a reading. */
  at: (wallMs: number) => number
  timeZone?: string
}

const DAY_MS = 86_400_000

function localInstant(wallMs: number, timeZone: string | undefined): number {
  const iso = new Date(wallMs).toISOString().slice(0, 19)
  // An ISO time with no offset is read in the process's zone.
  return timeZone ? zonedTimeToUtc(iso, timeZone).getTime() : new Date(iso).getTime()
}

function parseIcsMoment(prop: IcsProperty, zones: TimeZoneReader['zones'], options: ParseIcsOptions): IcsMoment | null {
  const clean = prop.value.trim()
  const utc = (wallMs: number) => wallMs

  if (prop.params.VALUE?.toUpperCase() === 'DATE' || /^\d{8}$/.test(clean)) {
    const ms = wallClockMs(`${clean.slice(0, 8)}T000000`)
    if (ms !== undefined)
      return { ms, allDay: true, wallMs: ms, at: utc }
  }

  const wallMs = wallClockMs(clean)

  if (wallMs === undefined) {
    const ms = Date.parse(clean)
    return Number.isFinite(ms) ? { ms, allDay: false, wallMs: ms, at: utc } : null
  }

  if (/Z$/i.test(clean))
    return { ms: wallMs, allDay: false, wallMs, at: utc }

  const tzid = prop.params.TZID
  const at = (wall: number) => (tzid ? instantInZone(wall, tzid, zones) : undefined) ?? localInstant(wall, options.timeZone)
  const timeZone = tzid ? ianaZoneOf(tzid, zones.get(tzid.trim())) : options.timeZone
  return { ms: at(wallMs), allDay: false, wallMs, at, ...(timeZone ? { timeZone } : {}) }
}

/**
 * Where a DURATION (`PT1H30M`, `P1DT2H`, `P2W`) from `start` ends. Weeks and
 * days are calendar days on the event's clock, hours and less are elapsed time,
 * which differ when the event crosses a DST change (RFC 5545, 3.3.6).
 */
function endAfter(start: IcsMoment, duration: string): number | undefined {
  const match = duration.trim().toUpperCase().match(/^\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/)
  if (!match)
    return undefined

  const [weeks, days, hours, minutes, seconds] = match.slice(1).map(part => Number(part ?? 0)) as [number, number, number, number, number]
  const nominal = (weeks * 7 + days) * DAY_MS
  const base = nominal > 0 ? start.at(start.wallMs + nominal) : start.ms
  return base + ((hours * 60 + minutes) * 60 + seconds) * 1000
}

function parsePropertyLine(line: string): { name: string, params: Record<string, string>, value: string } | null {
  let inQuotes = false
  let colonIdx = -1

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (ch === '"')
      inQuotes = !inQuotes
    else if (ch === ':' && !inQuotes) {
      colonIdx = i
      break
    }
  }

  if (colonIdx <= 0)
    return null

  const head = line.slice(0, colonIdx)
  const value = line.slice(colonIdx + 1)
  const parts: string[] = []
  let cur = ''
  inQuotes = false

  for (let i = 0; i < head.length; i++) {
    const ch = head[i]!
    if (ch === '"')
      inQuotes = !inQuotes
    else if (ch === ';' && !inQuotes) {
      parts.push(cur)
      cur = ''
    }
    else {
      cur += ch
    }
  }

  if (cur)
    parts.push(cur)
  const name = (parts[0] || '').trim().toUpperCase()
  const params: Record<string, string> = {}

  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=')

    if (eq > 0) {
      const k = part.slice(0, eq).trim().toUpperCase()
      const v = part.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1')
      params[k] = v
    }
  }

  return { name, params, value }
}

function extractMeetingUrl(text: string): string | undefined {
  const re = /https?:\/\/(?:[\w-]+\.)?(?:zoom\.us\/j\/|meet\.google\.com\/|teams\.microsoft\.com\/l\/meetup-join\/|cal\.com\/|whereby\.com\/|webex\.com\/)[^\s<>()"']+/i
  const match = text.match(re)
  return match?.[0]?.replace(/[).,;!?]+$/, '')
}

function stripMailto(value: string): string {
  return value.trim().replace(/^mailto:/i, '').trim()
}

export function parseIcsEvent(rawIcs: string, options: ParseIcsOptions = {}): ParsedIcsEvent | null {
  if (!rawIcs || !/BEGIN:VEVENT/i.test(rawIcs))
    return null

  const lines = unfoldIcsLines(rawIcs)
  let method = 'REQUEST'
  // The component a line belongs to. An event holds others: an alarm has its
  // own DESCRIPTION, which is not the event's.
  const open: string[] = []
  const zones = new TimeZoneReader()
  let uid = ''
  let summary = ''
  let description = ''
  let location = ''
  let status = 'CONFIRMED'
  let sequence = 0
  let rrule: string | undefined
  let organizerEmail = ''
  let organizerName = ''
  // Read once the whole file is: a VTIMEZONE may follow the event that uses it.
  let startProp: IcsProperty | undefined
  let endProp: IcsProperty | undefined
  let duration: string | undefined
  let read = false
  const attendees: ParsedIcsAttendee[] = []

  for (const line of lines) {
    const prop = parsePropertyLine(line)
    if (!prop)
      continue

    if (prop.name === 'BEGIN' || prop.name === 'END') {
      const component = prop.value.trim().toUpperCase()

      if (prop.name === 'BEGIN') {
        open.push(component)
        zones.begin(component)
      }
      else if (open.includes(component)) {
        open.length = open.lastIndexOf(component)
        zones.end(component)
        read ||= component === 'VEVENT'
      }
      continue
    }

    const component = open.at(-1)

    if (component !== 'VEVENT') {
      if (component === 'VCALENDAR' && prop.name === 'METHOD')
        method = prop.value.trim().toUpperCase()
      else
        zones.property(prop.name, prop.value)
      continue
    }
    // Only the first event is read.
    if (read)
      continue

    switch (prop.name) {
      case 'UID':
        uid = prop.value.trim()
        break
      case 'SUMMARY':
        summary = unescapeIcsText(prop.value).trim()
        break
      case 'DESCRIPTION':
        description = unescapeIcsText(prop.value).trim()
        break
      case 'LOCATION':
        location = unescapeIcsText(prop.value).trim()
        break
      case 'STATUS':
        status = prop.value.trim().toUpperCase()
        break
      case 'SEQUENCE':
        sequence = Number.parseInt(prop.value.trim(), 10) || 0
        break
      case 'RRULE':
        rrule = prop.value.trim()
        break
      case 'DTSTART':
        startProp = prop
        break
      case 'DTEND':
        endProp = prop
        break
      case 'DURATION':
        duration = prop.value
        break
      case 'ORGANIZER':
        organizerEmail = stripMailto(prop.value)
        organizerName = prop.params.CN || organizerEmail
        break
      case 'ATTENDEE': {
        const email = stripMailto(prop.value)
        if (email) {
          attendees.push({
            email,
            name: prop.params.CN || undefined,
            partstat: prop.params.PARTSTAT || undefined,
            role: prop.params.ROLE || undefined,
          })
        }
        break
      }
    }
  }

  const start = startProp ? parseIcsMoment(startProp, zones.zones, options) : null
  if (!summary && !uid && !start)
    return null

  const startMs = start?.ms ?? Date.now()
  const allDay = start?.allDay ?? false
  const givenEnd = endProp
    ? parseIcsMoment(endProp, zones.zones, options)?.ms
    : start && duration ? endAfter(start, duration) : undefined
  const endMs = givenEnd !== undefined && givenEnd > startMs ? givenEnd : startMs + (allDay ? DAY_MS : 3_600_000)
  const meetingUrl = extractMeetingUrl(`${location}\n${description}`)

  return {
    uid: uid || `event-${startMs}`,
    summary: summary || '(Untitled event)',
    description,
    location,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    startMs,
    endMs,
    allDay,
    method,
    status,
    sequence,
    ...(rrule ? { rrule } : {}),
    organizerEmail,
    organizerName,
    attendees,
    ...(meetingUrl ? { meetingUrl } : {}),
    ...(start?.timeZone ? { timeZone: start.timeZone } : {}),
  }
}

function formatUtcIcsStamp(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
}

export function buildIcsRsvpReply(input: BuildIcsRsvpReplyInput): string {

  const { event, attendeeEmail, attendeeName, partstat } = input
  const prodId = input.prodId || '-//Stacks//Calendar RSVP//EN'
  const dtStamp = formatUtcIcsStamp(Date.now())
  const cn = attendeeName ? `;CN="${attendeeName.replace(/[\r\n"]/g, '')}"` : ''
  const orgCn = event.organizerName ? `;CN="${event.organizerName.replace(/[\r\n"]/g, '')}"` : ''

  const rawLines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${prodId}`,
    'METHOD:REPLY',
    'BEGIN:VEVENT',
    `UID:${event.uid}`,
    `DTSTAMP:${dtStamp}`,
    `DTSTART:${formatUtcIcsStamp(event.startMs)}`,
    `DTEND:${formatUtcIcsStamp(event.endMs)}`,
    `SEQUENCE:${event.sequence}`,
    `SUMMARY:${escapeIcsText(event.summary)}`,
    ...(event.location ? [`LOCATION:${escapeIcsText(event.location)}`] : []),
    ...(event.organizerEmail ? [`ORGANIZER${orgCn}:mailto:${event.organizerEmail}`] : []),
    `ATTENDEE;PARTSTAT=${partstat}${cn}:mailto:${attendeeEmail}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ]
  return `${rawLines.map(foldIcsLine).join('\r\n')}\r\n`
}
