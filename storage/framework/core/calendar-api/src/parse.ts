import { escapeIcsText, foldIcsLine } from './feed'

/**
 * RFC 5545 VEVENT parser and RFC 5546 iTIP RSVP (`METHOD:REPLY`) builder.
 *
 * Parses inbound `.ics` / `text/calendar` invites (from Google Calendar,
 * Outlook, Apple Calendar, Fastmail, etc.) and generates standards-compliant
 * Accept / Tentative / Decline reply payloads.
 */

export type RsvpPartstat = 'ACCEPTED' | 'TENTATIVE' | 'DECLINED'

export interface ParsedIcsAttendee {
  email: string
  name?: string
  partstat?: string
  role?: string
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
  method: string
  status: string
  sequence: number
  rrule?: string
  organizerEmail: string
  organizerName: string
  attendees: ParsedIcsAttendee[]
  meetingUrl?: string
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
  return value
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
}

function parseIcsDateValue(raw: string, params: Record<string, string>): { ms: number, iso: string, allDay: boolean } {
  const clean = raw.trim()
  const isDateOnly = params.VALUE?.toUpperCase() === 'DATE' || /^\d{8}$/.test(clean)

  if (isDateOnly) {
    const m = clean.match(/^(\d{4})(\d{2})(\d{2})/)

    if (m) {
      const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0))
      return { ms: d.getTime(), iso: d.toISOString(), allDay: true }
    }
  }

  const dt = clean.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?/i)

  if (dt) {
    const year = Number(dt[1])
    const month = Number(dt[2]) - 1
    const day = Number(dt[3])
    const hour = Number(dt[4])
    const minute = Number(dt[5])
    const second = Number(dt[6])
    const d = dt[7]
      ? new Date(Date.UTC(year, month, day, hour, minute, second))
      : new Date(year, month, day, hour, minute, second)
    return { ms: d.getTime(), iso: d.toISOString(), allDay: false }
  }

  const fallback = Date.parse(clean)
  const ms = Number.isFinite(fallback) ? fallback : Date.now()
  return { ms, iso: new Date(ms).toISOString(), allDay: false }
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

export function parseIcsEvent(rawIcs: string): ParsedIcsEvent | null {
  if (!rawIcs || !/BEGIN:VEVENT/i.test(rawIcs))
    return null

  const lines = unfoldIcsLines(rawIcs)
  let method = 'REQUEST'
  let inEvent = false
  let uid = ''
  let summary = ''
  let description = ''
  let location = ''
  let status = 'CONFIRMED'
  let sequence = 0
  let rrule: string | undefined
  let organizerEmail = ''
  let organizerName = ''
  let start = { ms: 0, iso: '', allDay: false }
  let end = { ms: 0, iso: '', allDay: false }
  const attendees: ParsedIcsAttendee[] = []

  for (const line of lines) {
    const upper = line.trim().toUpperCase()

    if (upper === 'BEGIN:VEVENT') {
      inEvent = true
      continue
    }

    if (upper === 'END:VEVENT') {
      if (inEvent)
        break
      continue
    }

    const prop = parsePropertyLine(line)
    if (!prop)
      continue

    if (!inEvent) {
      if (prop.name === 'METHOD')
        method = prop.value.trim().toUpperCase()
      continue
    }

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
        start = parseIcsDateValue(prop.value, prop.params)
        break
      case 'DTEND':
        end = parseIcsDateValue(prop.value, prop.params)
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

  if (!summary && !uid && !start.ms)
    return null

  const startMs = start.ms || Date.now()
  const endMs = end.ms > startMs ? end.ms : startMs + (start.allDay ? 86_400_000 : 3_600_000)
  const meetingUrl = extractMeetingUrl(`${location}\n${description}`)

  return {
    uid: uid || `event-${startMs}`,
    summary: summary || '(Untitled event)',
    description,
    location,
    startIso: start.iso || new Date(startMs).toISOString(),
    endIso: end.iso || new Date(endMs).toISOString(),
    startMs,
    endMs,
    allDay: start.allDay,
    method,
    status,
    sequence,
    ...(rrule ? { rrule } : {}),
    organizerEmail,
    organizerName,
    attendees,
    ...(meetingUrl ? { meetingUrl } : {}),
  }
}

function formatUtcIcsStamp(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
}

export function buildIcsRsvpReply(input: {
  event: ParsedIcsEvent
  attendeeEmail: string
  attendeeName?: string
  partstat: RsvpPartstat
  prodId?: string
}): string {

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
