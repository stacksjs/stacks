import { isTimeZone, zonedTimeToUtc } from '@stacksjs/datetime'
import { expandRecurrence, parseRRule } from './recurrence'
import { WINDOWS_TIME_ZONES } from './windows-zones'

/** One STANDARD or DAYLIGHT block of a VTIMEZONE. */
interface Observance {
  /** When it first applies, on the local clock, as if that clock were UTC. */
  startMs: number
  rrule?: string
  rdates: number[]
  offsetFromMs: number
  offsetToMs: number
}

/** A VTIMEZONE as the file itself describes it. */
export interface CalendarTimeZone {
  id: string
  /** `X-LIC-LOCATION`: the IANA zone the block was made from. */
  location?: string
  observances: Observance[]
}

const WINDOWS_ZONES_BY_NAME = new Map(Object.entries(WINDOWS_TIME_ZONES).map(([name, zone]) => [name.toLowerCase(), zone]))

/**
 * The IANA zone a TZID stands for: an IANA name, a Windows name (Outlook), or
 * an IANA name behind a vendor prefix (`/mozilla.org/20050126_1/Europe/Berlin`).
 */
export function ianaZoneOf(tzid: string, defined?: CalendarTimeZone): string | undefined {
  const name = tzid.trim().replace(/^"(.*)"$/, '$1')
  // Not `isTimeZone(name)` in the condition: its type guard would leave `name` as never below.
  const known: boolean = isTimeZone(name)
  if (known)
    return name

  const windows = WINDOWS_ZONES_BY_NAME.get(name.toLowerCase())
  if (windows)
    return windows

  const segments = name.split('/').filter(Boolean)

  for (const length of [3, 2]) {
    const candidate = segments.slice(-length).join('/')
    if (segments.length > length && isTimeZone(candidate))
      return candidate
  }

  const location = defined?.location
  return isTimeZone(location) ? location : undefined
}

/** `-0500`, `+0530` or `-045530` in milliseconds. */
function parseUtcOffset(value: string): number {
  const match = value.trim().match(/^([+-])(\d{2})(\d{2})(\d{2})?$/)
  if (!match)
    return 0

  const ms = (Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4] ?? 0)) * 1000
  return match[1] === '-' ? -ms : ms
}

/** `YYYYMMDDTHHMMSS` read as if its clock were UTC. */
export function wallClockMs(value: string): number | undefined {
  const match = value.trim().match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/i)
  if (!match)
    return undefined

  const [, year, month, day, hour, minute, second] = match.map(Number)
  const date = new Date(Date.UTC(year!, month! - 1, day!, hour, minute, second))
  return date.getUTCMonth() + 1 === month && date.getUTCDate() === day ? date.getTime() : undefined
}

/** Collects the VTIMEZONE blocks of a calendar from its properties, in order. */
export class TimeZoneReader {
  readonly zones: Map<string, CalendarTimeZone> = new Map()
  private zone: CalendarTimeZone | undefined
  private observance: Observance | undefined

  begin(component: string): void {
    if (component === 'VTIMEZONE')
      this.zone = { id: '', observances: [] }
    else if (this.zone && (component === 'STANDARD' || component === 'DAYLIGHT'))
      this.observance = { startMs: Number.NaN, rdates: [], offsetFromMs: 0, offsetToMs: 0 }
  }

  end(component: string): void {
    if (component === 'VTIMEZONE' && this.zone) {
      if (this.zone.id)
        this.zones.set(this.zone.id, this.zone)
      this.zone = undefined
    }
    else if (this.observance && (component === 'STANDARD' || component === 'DAYLIGHT')) {
      if (this.zone && Number.isFinite(this.observance.startMs))
        this.zone.observances.push(this.observance)
      this.observance = undefined
    }
  }

  property(name: string, value: string): void {
    if (this.observance) {
      if (name === 'DTSTART')
        this.observance.startMs = wallClockMs(value) ?? Number.NaN
      else if (name === 'RRULE')
        this.observance.rrule = value.trim()
      else if (name === 'RDATE')
        this.observance.rdates.push(...value.split(',').map(wallClockMs).filter((ms): ms is number => ms !== undefined))
      else if (name === 'TZOFFSETFROM')
        this.observance.offsetFromMs = parseUtcOffset(value)
      else if (name === 'TZOFFSETTO')
        this.observance.offsetToMs = parseUtcOffset(value)
    }
    else if (this.zone) {
      if (name === 'TZID')
        this.zone.id = value.trim()
      else if (name === 'X-LIC-LOCATION')
        this.zone.location = value.trim()
    }
  }
}

/** The offset a VTIMEZONE's own rules give a reading of its clock. */
function definedOffset(zone: CalendarTimeZone, wallMs: number): number | undefined {
  let latest: { onset: number, offset: number } | undefined
  let first: Observance | undefined

  for (const observance of zone.observances) {
    if (!first || observance.startMs < first.startMs)
      first = observance
    const onsets = [observance.startMs, ...observance.rdates]
    const rule = observance.rrule ? parseRRule(observance.rrule) : null

    if (rule) {
      // The rule's last start before this reading is at most a year back.
      const from = new Date(Math.max(observance.startMs, wallMs - 400 * 86_400_000))
      onsets.push(...expandRecurrence(rule, new Date(observance.startMs), from, new Date(wallMs)).map(date => date.getTime()))
    }

    for (const onset of onsets) {
      if (onset <= wallMs && (!latest || onset > latest.onset))
        latest = { onset, offset: observance.offsetToMs }
    }
  }

  return latest?.offset ?? first?.offsetFromMs
}

/**
 * The instant at which a zone's clock shows `wallMs` (a reading as if it were
 * UTC). `undefined` when neither the name nor the file says what the zone is.
 */
export function instantInZone(wallMs: number, tzid: string, zones: ReadonlyMap<string, CalendarTimeZone>): number | undefined {
  const defined = zones.get(tzid.trim())
  const iana = ianaZoneOf(tzid, defined)
  if (iana)
    return zonedTimeToUtc(new Date(wallMs).toISOString().slice(0, 19), iana).getTime()

  const offset = defined && definedOffset(defined, wallMs)
  return offset === undefined ? undefined : wallMs - offset
}
