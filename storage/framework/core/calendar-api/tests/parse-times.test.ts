import { describe, expect, test } from 'bun:test'
import { isTimeZone } from '@stacksjs/datetime'
import { expandRecurrence, parseRRule } from '../src/recurrence'
import { parseIcsEvent } from '../src/parse'
import { WINDOWS_TIME_ZONES } from '../src/windows-zones'

function parse(event: string[], calendar: string[] = [], options?: Parameters<typeof parseIcsEvent>[1]) {
  return parseIcsEvent(['BEGIN:VCALENDAR', ...calendar, 'BEGIN:VEVENT', 'UID:1', 'SUMMARY:Standup', ...event, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'), options)!
}

const VTIMEZONE = [
  'BEGIN:VTIMEZONE',
  'TZID:Customized Time Zone',
  'BEGIN:STANDARD',
  'DTSTART:16010101T020000',
  'TZOFFSETFROM:-0400',
  'TZOFFSETTO:-0500',
  'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11',
  'END:STANDARD',
  'BEGIN:DAYLIGHT',
  'DTSTART:16010101T020000',
  'TZOFFSETFROM:-0500',
  'TZOFFSETTO:-0400',
  'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3',
  'END:DAYLIGHT',
  'END:VTIMEZONE',
]

describe('times in a calendar invite', () => {
  test.each([
    ['America/New_York', 'America/New_York'],
    ['Eastern Standard Time', 'America/New_York'],
    ['"Eastern Standard Time"', 'America/New_York'],
    ['/mozilla.org/20050126_1/America/New_York', 'America/New_York'],
  ])('are read in the zone %s names', (tzid, timeZone) => {
    const summer = parse([`DTSTART;TZID=${tzid}:20260701T090000`, `DTEND;TZID=${tzid}:20260701T093000`])
    expect(summer).toMatchObject({ startIso: '2026-07-01T13:00:00.000Z', endIso: '2026-07-01T13:30:00.000Z', timeZone })
    expect(parse([`DTSTART;TZID=${tzid}:20260115T090000`]).startIso).toBe('2026-01-15T14:00:00.000Z')
  })

  test('are read with the rules of the file when the zone has no known name', () => {
    expect(parse(['DTSTART;TZID=Customized Time Zone:20260701T090000'], VTIMEZONE).startIso).toBe('2026-07-01T13:00:00.000Z')
    expect(parse(['DTSTART;TZID=Customized Time Zone:20260115T090000'], VTIMEZONE).startIso).toBe('2026-01-15T14:00:00.000Z')
    expect(parse(['DTSTART;TZID=Customized Time Zone:20261101T090000'], VTIMEZONE).startIso).toBe('2026-11-01T14:00:00.000Z')
  })

  test('without a zone use the one the caller names', () => {
    expect(parse(['DTSTART:20260701T090000'], [], { timeZone: 'Europe/Berlin' })).toMatchObject({ startIso: '2026-07-01T07:00:00.000Z', timeZone: 'Europe/Berlin' })
    expect(parse(['DTSTART:20260701T090000Z'], [], { timeZone: 'Europe/Berlin' }).startIso).toBe('2026-07-01T09:00:00.000Z')
    expect(parse(['DTSTART:20260701T090000']).startMs).toBe(new Date(2026, 6, 1, 9).getTime())
  })

  test('end after a DURATION, whose days are calendar days', () => {
    const zoned = 'DTSTART;TZID=America/New_York:20260307T120000'
    expect(parse([zoned, 'DURATION:PT1H30M']).endIso).toBe('2026-03-07T18:30:00.000Z')
    // The clocks go forward that night: a day later is 23 hours, 24 hours is 13:00.
    expect(parse([zoned, 'DURATION:P1D']).endIso).toBe('2026-03-08T16:00:00.000Z')
    expect(parse([zoned, 'DURATION:PT24H']).endIso).toBe('2026-03-08T17:00:00.000Z')
    expect(parse(['DTSTART;VALUE=DATE:20260307', 'DURATION:P1W'])).toMatchObject({ allDay: true, endIso: '2026-03-14T00:00:00.000Z' })
  })

  test('give an end that agrees with itself when the file has none, or one before the start', () => {
    const event = parse(['DTSTART:20260701T090000Z', 'DTEND:20260701T080000Z'])
    expect(event.endIso).toBe(new Date(event.endMs).toISOString())
    expect(event.endIso).toBe('2026-07-01T10:00:00.000Z')
  })

  test('every Windows name stands for a zone this runtime knows', () => {
    expect(Object.values(WINDOWS_TIME_ZONES).filter(zone => !isTimeZone(zone))).toEqual([])
  })
})

describe('text in a calendar invite', () => {
  test('an alarm does not replace what the event says', () => {
    const event = parse([
      'DTSTART:20260701T090000Z',
      'DESCRIPTION:The agenda',
      'BEGIN:VALARM',
      'ACTION:EMAIL',
      'SUMMARY:Reminder',
      'DESCRIPTION:This is an event reminder',
      'DURATION:PT5M',
      'ATTENDEE:mailto:alarm@example.test',
      'END:VALARM',
      'LOCATION:Room 4',
    ])
    expect(event).toMatchObject({ summary: 'Standup', description: 'The agenda', location: 'Room 4', attendees: [], endIso: '2026-07-01T10:00:00.000Z' })
  })

  test('escapes are undone once', () => {
    expect(parse(['DESCRIPTION:C:\\\\new\\, C:\\\\old\\; done\\nnext']).description).toBe('C:\\new, C:\\old; done\nnext')
  })
})

test('a yearly rule with only BYMONTHDAY takes that day of every month', () => {
  const rule = parseRRule('FREQ=YEARLY;BYMONTHDAY=1,-1')!
  const days = expandRecurrence(rule, new Date('2026-03-01T09:00:00Z'), new Date('2026-03-01T00:00:00Z'), new Date('2026-05-31T23:00:00Z'))
  expect(days.map(day => day.toISOString().slice(0, 10))).toEqual(['2026-03-01', '2026-03-31', '2026-04-01', '2026-04-30', '2026-05-01', '2026-05-31'])
})
