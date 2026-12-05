import { describe, expect, it } from 'bun:test'
import { buildCalendarFeed, dateStamp, escapeIcsText, exclusiveAllDayEnd, foldIcsLine } from '../src/feed'
import { generateGoogle } from '../src/generators/google'
import { generateIcsBody } from '../src/generators/ics'
import { generateOutlook } from '../src/generators/weboutlook'
import { generateYahoo } from '../src/generators/yahoo'
import { expandRecurrence, parseRRule } from '../src/recurrence'

describe('@stacksjs/calendar-api Round 2 hardening', () => {
  it('enforces exact 75-octet fold boundary with ASCII and multi-byte UTF-8 straddling byte 75', () => {
    const encoder = new TextEncoder()

    // Exactly 75 ASCII bytes: must NOT fold
    const exact75 = 'A'.repeat(75)
    expect(foldIcsLine(exact75)).toBe(exact75)
    expect(foldIcsLine(exact75)).not.toContain('\r\n')

    // 76 ASCII bytes: folds to 75 + "\r\n " + 1
    const len76 = `${'A'.repeat(75)}B`
    expect(foldIcsLine(len76)).toBe(`${'A'.repeat(75)}\r\n B`)

    // 73 ASCII bytes + 4-byte emoji: emoji must move whole to continuation line (73 bytes + 5 bytes)
    const straddle = `${'X'.repeat(73)}🎉Z`
    const folded = foldIcsLine(straddle)
    const parts = folded.split('\r\n')
    expect(parts).toHaveLength(2)
    expect(parts[0]).toBe('X'.repeat(73))
    expect(parts[1]).toBe(' 🎉Z')
    expect(encoder.encode(parts[0]!).length).toBe(73)
    expect(encoder.encode(parts[1]!).length).toBe(6)
    expect(folded.replace(/\r\n /g, '')).toBe(straddle)
  })

  it('prevents CRLF/CR/LF injection in SUMMARY, DESCRIPTION, LOCATION, and UID across ICS and feeds', () => {
    const payload = 'Hello\\World;Part,Two\r\nBEGIN:VALARM\rTRIGGER:-PT5M\nEND:VALARM'
    const escaped = escapeIcsText(payload)
    expect(escaped).not.toContain('\r')
    expect(escaped).not.toContain('\n')
    expect(escaped).toBe('Hello\\\\World\\;Part\\,Two\\nBEGIN:VALARM\\nTRIGGER:-PT5M\\nEND:VALARM')

    const ics = generateIcsBody({
      title: payload,
      description: payload,
      address: payload,
      from: new Date('2026-08-10T10:00:00Z'),
      to: new Date('2026-08-10T11:00:00Z'),
    })
    const unfoldedLines = ics.replace(/\r\n /g, '').split('\r\n')
    expect(unfoldedLines.some(l => l === 'BEGIN:VALARM')).toBe(false)
    expect(unfoldedLines.some(l => l.startsWith('TRIGGER:'))).toBe(false)

    // Feed rejects publishedTtl control chars and non-URL strings
    expect(() => buildCalendarFeed({
      name: 'Cal',
      publishedTtl: 'PT1H\r\nX-EVIL:1',
      events: [],
    })).toThrow(/control character/i)

    expect(() => buildCalendarFeed({
      name: 'Cal',
      events: [{
        uid: 'u1',
        title: 'Bad URL',
        start: new Date('2026-08-10T10:00:00Z'),
        end: new Date('2026-08-10T11:00:00Z'),
        url: 'not-a-valid-url',
      }],
    })).toThrow(/invalid/i)
  })

  it('handles all-day boundaries across leap days, year rollovers, and reversed to < from dates', () => {
    // Leap day 2024-02-29 -> exclusive end 2024-03-01
    expect(dateStamp(exclusiveAllDayEnd(new Date('2024-02-28T00:00:00Z'), new Date('2024-02-29T00:00:00Z')))).toBe('20240301')
    // Non-leap Feb 28 -> Mar 1
    expect(dateStamp(exclusiveAllDayEnd(new Date('2026-02-28T00:00:00Z'), new Date('2026-02-28T00:00:00Z')))).toBe('20260301')
    // Year boundary Dec 31 -> Jan 1 next year
    expect(dateStamp(exclusiveAllDayEnd(new Date('2026-12-31T00:00:00Z'), new Date('2026-12-31T00:00:00Z')))).toBe('20270101')
    // Reversed end before start clamps to start + 1 day
    expect(dateStamp(exclusiveAllDayEnd(new Date('2026-05-10T00:00:00Z'), new Date('2026-05-08T00:00:00Z')))).toBe('20260511')
  })

  it('URL-encodes special characters across Google, Outlook, and Yahoo generators without breaking parameters', () => {
    const link = {
      title: 'Q&A #1: 100% Ready?',
      description: 'Bring notes & coffee\nRoom=A+B',
      address: '100 Main St #4 & 5',
      from: new Date('2026-06-15T14:30:00Z'),
      to: new Date('2026-06-15T15:30:00Z'),
      timezone: 'America/Chicago',
      allDay: false,
    }

    const google = new URL(generateGoogle(link))
    expect(google.searchParams.get('text')).toBe(link.title)
    expect(google.searchParams.get('details')).toBe(link.description)
    expect(google.searchParams.get('location')).toBe(link.address)
    expect(google.searchParams.get('ctz')).toBe('America/Chicago')

    const outlook = new URL(generateOutlook(link))
    expect(outlook.searchParams.get('subject')).toBe(link.title)
    expect(outlook.searchParams.get('body')).toBe(link.description)
    expect(outlook.searchParams.get('location')).toBe(link.address)

    const yahoo = new URL(generateYahoo(link))
    expect(yahoo.searchParams.get('TITLE')).toBe(link.title)
    expect(yahoo.searchParams.get('DESC')).toBe(link.description)
    expect(yahoo.searchParams.get('in_loc')).toBe(link.address)
  })

  it('rejects malformed, conflicting, unsupported, and unsafe-integer RRULEs', () => {
    const invalidRules = [
      '',
      'FREQ=HOURLY',
      'FREQ=DAILY;COUNT=5;UNTIL=20261231T000000Z',
      'FREQ=DAILY;INTERVAL=0',
      'FREQ=DAILY;INTERVAL=-1',
      'FREQ=DAILY;INTERVAL=999999999999999999999',
      'FREQ=DAILY;COUNT=0',
      'FREQ=DAILY;COUNT=999999999999999999999',
      'FREQ=DAILY;FREQ=WEEKLY',
      'FREQ=WEEKLY;BYMONTHDAY=15',
      'FREQ=WEEKLY;BYDAY=2MO',
      'FREQ=MONTHLY;BYDAY=6MO',
      'FREQ=MONTHLY;BYDAY=0MO',
      'FREQ=YEARLY;BYMONTH=13',
      'FREQ=YEARLY;BYDAY=54MO',
      'FREQ=DAILY;BYWEEKNO=1',
      'FREQ=DAILY;BYSETPOS=0',
      'FREQ=DAILY;BYSETPOS=367',
      'FREQ=DAILY;WKST=XX',
      'FREQ=DAILY;UNTIL=20260431T000000Z',
      'FREQ=DAILY;UNTIL=20260101T250000Z',
    ]

    for (const rule of invalidRules) {
      expect(parseRRule(rule)).toBeNull()
    }

    // expandRecurrence guards against manual unsafe interval/count and invalid dates/timezones
    const valid = parseRRule('FREQ=DAILY;COUNT=3')!
    expect(() => expandRecurrence({ ...valid, interval: Number.MAX_SAFE_INTEGER + 1 }, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-10T00:00:00Z')))
      .toThrow(RangeError)
    expect(() => expandRecurrence({ ...valid, count: 0 }, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-10T00:00:00Z')))
      .toThrow(RangeError)
    expect(() => expandRecurrence(valid, new Date('invalid'), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-10T00:00:00Z')))
      .toThrow(RangeError)
    expect(() => expandRecurrence(valid, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-10T00:00:00Z'), { timezone: 'Invalid/Zone' }))
      .toThrow(RangeError)
  })

  it('handles WKST week boundary with INTERVAL=2, Feb 29 leap-year recurrence, and spring-forward DST gap', () => {
    // WKST=SU vs WKST=MO changes which Sunday falls into interval-2 weeks
    const wkstMo = parseRRule('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,SU;WKST=MO;COUNT=4')!
    const wkstSu = parseRRule('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,SU;WKST=SU;COUNT=4')!
    const start = new Date('2026-01-05T10:00:00Z') // Monday
    const winStart = new Date('2026-01-01T00:00:00Z')
    const winEnd = new Date('2026-03-01T00:00:00Z')

    expect(expandRecurrence(wkstMo, start, winStart, winEnd).map(d => d.toISOString().slice(0, 10)))
      .toEqual(['2026-01-05', '2026-01-11', '2026-01-19', '2026-01-25'])
    expect(expandRecurrence(wkstSu, start, winStart, winEnd).map(d => d.toISOString().slice(0, 10)))
      .toEqual(['2026-01-05', '2026-01-18', '2026-01-19', '2026-02-01'])

    // Plain YEARLY on Feb 29 skips non-leap years cleanly
    const leapYearly = parseRRule('FREQ=YEARLY;COUNT=3')!
    expect(expandRecurrence(leapYearly, new Date('2024-02-29T12:00:00Z'), new Date('2024-01-01T00:00:00Z'), new Date('2035-01-01T00:00:00Z'))
      .map(d => d.toISOString().slice(0, 10)))
      .toEqual(['2024-02-29', '2028-02-29', '2032-02-29'])

    // Spring-forward nonexistent local wall time (02:30 America/New_York on 2026-03-08) resolves deterministically without NaN
    const daily = parseRRule('FREQ=DAILY;COUNT=3')!
    const gapDates = expandRecurrence(
      daily,
      new Date('2026-03-07T07:30:00Z'), // 02:30 EST
      new Date('2026-03-07T00:00:00Z'),
      new Date('2026-03-10T00:00:00Z'),
      { timezone: 'America/New_York' },
    )
    expect(gapDates).toHaveLength(3)
    expect(gapDates.every(d => !Number.isNaN(d.getTime()))).toBe(true)
    // Day 3 (2026-03-09) returns to 02:30 EDT = 06:30Z
    expect(gapDates[2]!.toISOString()).toBe('2026-03-09T06:30:00.000Z')
  })
})
