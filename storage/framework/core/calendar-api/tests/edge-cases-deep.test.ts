import { describe, expect, it } from 'bun:test'
import { buildCalendarFeed, calendarFeedHeaders, dateStamp, escapeIcsText, foldIcsLine, utcStamp } from '../src/feed'
import { generateGoogle } from '../src/generators/google'
import { generateIcs, generateIcsBody } from '../src/generators/ics'
import { generateOutlook } from '../src/generators/weboutlook'
import { expandRecurrence, isValidCalendarDate, parseRRule } from '../src/recurrence'

describe('@stacksjs/calendar-api RFC 5545 & ICS edge cases', () => {
  it('escapes backslashes, semicolons, commas, and CRLF/CR/LF line breaks in RFC 5545 order', () => {
    expect(escapeIcsText('a\\b;c,d\r\ne\rf\ng')).toBe('a\\\\b\\;c\\,d\\ne\\nf\\ng')
    expect(escapeIcsText('')).toBe('')
  })

  it('folds lines strictly within 75 UTF-8 octets without splitting multi-byte emoji or CJK characters', () => {
    const emojiLine = `SUMMARY:${'🚀'.repeat(30)}`
    const folded = foldIcsLine(emojiLine)
    const physicalLines = folded.split('\r\n')
    expect(physicalLines.length).toBeGreaterThan(1)

    const encoder = new TextEncoder()
    for (let i = 0; i < physicalLines.length; i++) {
      const line = physicalLines[i]!
      expect(encoder.encode(line).length).toBeLessThanOrEqual(75)
      if (i > 0)
        expect(line.startsWith(' ')).toBe(true)
    }

    // Unfolding (removing CRLF + single space) reproduces the exact original string
    expect(folded.replace(/\r\n /g, '')).toBe(emojiLine)
  })

  it('formats UTC and calendar date stamps independent of local timezone', () => {
    const d = new Date('2026-02-28T23:59:59.999Z')
    expect(utcStamp(d)).toBe('20260228T235959Z')
    expect(dateStamp(d)).toBe('20260228')
  })

  it('generates distinct UIDs for 10:00 vs 22:00 events and base64-encodes non-Latin1 titles cleanly', () => {
    const morning = generateIcsBody({
      title: 'Team Sync — 東京 🎉',
      from: new Date('2026-06-01T10:00:00Z'),
      to: new Date('2026-06-01T11:00:00Z'),
      description: 'Line 1\nLine 2; semi, comma',
      address: 'Room 1, Floor 2',
    })
    const evening = generateIcsBody({
      title: 'Team Sync — 東京 🎉',
      from: new Date('2026-06-01T22:00:00Z'),
      to: new Date('2026-06-01T23:00:00Z'),
    })

    const uid1 = morning.match(/^UID:(.+)$/m)?.[1]
    const uid2 = evening.match(/^UID:(.+)$/m)?.[1]
    expect(uid1).toBeTruthy()
    expect(uid2).toBeTruthy()
    expect(uid1).not.toBe(uid2)

    const dataUrl = generateIcs({
      title: 'Team Sync — 東京 🎉',
      from: new Date('2026-06-01T10:00:00Z'),
      to: new Date('2026-06-01T11:00:00Z'),
      allDay: true,
    })
    expect(dataUrl.startsWith('data:text/calendar;charset=utf8;base64,')).toBe(true)
    const decoded = Buffer.from(dataUrl.split(',')[1]!, 'base64').toString('utf8')
    expect(decoded).toContain('DTSTART;VALUE=DATE:20260601')
    expect(decoded).toContain('DTEND;VALUE=DATE:20260602')
    expect(decoded).toContain('Team Sync — 東京 🎉')
    expect(decoded.endsWith('\r\n')).toBe(true)
  })

  it('rejects control characters, invalid sequences, and unsafe URL schemes in calendar feeds', () => {
    expect(() => buildCalendarFeed({
      name: 'Schedule',
      events: [{
        uid: 'evt-1',
        title: 'Normal',
        rrule: 'FREQ=DAILY\r\nSUMMARY:Injected',
        start: new Date('2026-05-01T10:00:00Z'),
        end: new Date('2026-05-01T11:00:00Z'),
      }],
    })).toThrow(/control character/i)

    expect(() => buildCalendarFeed({
      name: 'Schedule',
      events: [{
        uid: 'evt-2',
        title: 'Normal',
        start: new Date('2026-05-01T10:00:00Z'),
        end: new Date('2026-05-01T11:00:00Z'),
        url: 'javascript:alert(1)',
      }],
    })).toThrow(/http:\/\/ or https:\/\//i)

    expect(() => buildCalendarFeed({
      name: 'Schedule',
      events: [{
        uid: 'evt-3',
        title: 'Negative sequence',
        start: new Date('2026-05-01T10:00:00Z'),
        end: new Date('2026-05-01T11:00:00Z'),
        sequence: -1,
      }],
    })).toThrow(/whole number/i)

    const validFeed = buildCalendarFeed({ name: 'Empty Feed', events: [] })
    expect(validFeed).toContain('BEGIN:VCALENDAR')
    expect(validFeed).toContain('END:VCALENDAR')
    expect(validFeed).not.toContain('BEGIN:VEVENT')

    const headers = calendarFeedHeaders('team"\r\n/evil;.ics')
    expect(headers['Content-Disposition']).toBe('inline; filename="teamevil.ics"')
    expect(calendarFeedHeaders('   ')['Content-Disposition']).toBe('inline; filename="calendar.ics"')
  })

  it('consistently uses exclusive end dates for all-day events across ICS, Google, Outlook, and feeds + emits trailing CRLF and X-PUBLISHED-TTL', () => {
    const allDaySingle = {
      title: 'Holiday',
      description: 'Day off',
      address: 'Everywhere',
      timezone: 'UTC',
      allDay: true,
      from: new Date('2026-10-12T00:00:00Z'),
      to: new Date('2026-10-12T00:00:00Z'),
    }
    const allDayMulti = {
      ...allDaySingle,
      to: new Date('2026-10-14T00:00:00Z'), // 3 inclusive days: Oct 12, 13, 14 -> exclusive end Oct 15
    }

    // Single-day all-day event -> exclusive end Oct 13
    expect(generateGoogle(allDaySingle)).toContain('dates=20261012/20261013')
    expect(generateOutlook(allDaySingle)).toContain('startdt=2026-10-12&enddt=2026-10-13&allday=true')
    const singleIcs = generateIcsBody(allDaySingle)
    expect(singleIcs).toContain('DTSTART;VALUE=DATE:20261012')
    expect(singleIcs).toContain('DTEND;VALUE=DATE:20261013')
    expect(singleIcs.endsWith('\r\n')).toBe(true)

    // Multi-day all-day event -> exclusive end Oct 15
    expect(generateGoogle(allDayMulti)).toContain('dates=20261012/20261015')
    expect(generateOutlook(allDayMulti)).toContain('startdt=2026-10-12&enddt=2026-10-15&allday=true')
    const multiIcs = generateIcsBody(allDayMulti)
    expect(multiIcs).toContain('DTSTART;VALUE=DATE:20261012')
    expect(multiIcs).toContain('DTEND;VALUE=DATE:20261015')

    // Feed trailing CRLF + X-PUBLISHED-TTL + EXDATE
    const feed = buildCalendarFeed({
      name: 'School Calendar',
      refreshInterval: 'PT30M',
      events: [{
        uid: 'fall-break',
        title: 'Fall Break',
        start: allDayMulti.from,
        end: allDayMulti.to,
        allDay: true,
      }],
    })
    expect(feed).toContain('REFRESH-INTERVAL;VALUE=DURATION:PT30M')
    expect(feed).toContain('X-PUBLISHED-TTL:PT30M')
    expect(feed).toContain('DTEND;VALUE=DATE:20261015')
    expect(feed.endsWith('\r\n')).toBe(true)
  })

  it('expands BYMONTH, BYSETPOS, YEARLY+BYDAY, YEARLY+BYMONTHDAY, EXDATE, invalid dates, and DST-aware timezones', () => {
    // Invalid calendar date check
    expect(isValidCalendarDate(2026, 2, 30)).toBe(false)
    expect(isValidCalendarDate(2025, 2, 29)).toBe(false)
    expect(isValidCalendarDate(2024, 2, 29)).toBe(true)
    expect(parseRRule('FREQ=DAILY;UNTIL=20260230')).toBeNull()

    // BYMONTH + BYDAY (US Thanksgiving: 4th Thursday of November)
    const thanksgiving = parseRRule('FREQ=YEARLY;BYMONTH=11;BYDAY=4TH')!
    expect(thanksgiving).not.toBeNull()
    expect(
      expandRecurrence(thanksgiving, new Date('2026-11-26T15:00:00Z'), new Date('2026-01-01T00:00:00Z'), new Date('2028-12-31T23:59:59Z'))
        .map(d => d.toISOString().slice(0, 10)),
    ).toEqual(['2026-11-26', '2027-11-25', '2028-11-23'])

    // BYSETPOS: last weekday of each month
    const lastWeekday = parseRRule('FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1')!
    expect(lastWeekday).not.toBeNull()
    expect(
      expandRecurrence(lastWeekday, new Date('2026-01-30T10:00:00Z'), new Date('2026-01-01T00:00:00Z'), new Date('2026-05-31T23:59:59Z'))
        .map(d => d.toISOString().slice(0, 10)),
    ).toEqual(['2026-01-30', '2026-02-27', '2026-03-31', '2026-04-30', '2026-05-29'])

    // YEARLY with BYDAY ordinals without BYMONTH (2nd Monday and last Friday of the year)
    const yearlyByDay = parseRRule('FREQ=YEARLY;BYDAY=2MO,-1FR')!
    expect(yearlyByDay).not.toBeNull()
    expect(
      expandRecurrence(yearlyByDay, new Date('2026-01-01T09:00:00Z'), new Date('2026-01-01T00:00:00Z'), new Date('2027-12-31T23:59:59Z'))
        .map(d => d.toISOString().slice(0, 10)),
    ).toEqual(['2026-01-12', '2026-12-25', '2027-01-11', '2027-12-31'])

    // YEARLY with BYMONTHDAY (1st and last day of start month)
    const yearlyMonthDay = parseRRule('FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=1,-1')!
    expect(yearlyMonthDay).not.toBeNull()
    expect(
      expandRecurrence(yearlyMonthDay, new Date('2028-02-01T09:00:00Z'), new Date('2028-01-01T00:00:00Z'), new Date('2029-12-31T23:59:59Z'))
        .map(d => d.toISOString().slice(0, 10)),
    ).toEqual(['2028-02-01', '2028-02-29', '2029-02-01', '2029-02-28'])

    // EXDATE exclusions (instant + calendar date string) and rejection of invalid EXDATE Feb 30
    const daily = parseRRule('FREQ=DAILY;COUNT=5')!
    const withExdates = expandRecurrence(
      daily,
      new Date('2026-09-01T10:00:00Z'),
      new Date('2026-09-01T00:00:00Z'),
      new Date('2026-09-10T00:00:00Z'),
      { exdates: [new Date('2026-09-02T10:00:00Z'), '2026-09-04'] },
    )
    expect(withExdates.map(d => d.toISOString().slice(0, 10))).toEqual(['2026-09-01', '2026-09-03', '2026-09-05'])

    expect(() => expandRecurrence(
      daily,
      new Date('2026-09-01T10:00:00Z'),
      new Date('2026-09-01T00:00:00Z'),
      new Date('2026-09-10T00:00:00Z'),
      { exdates: ['2026-02-30'] },
    )).toThrow(RangeError)

    // Timezone-aware expansion preserving 09:00 America/New_York across spring-forward DST (2026-03-08)
    // 2026-03-07 09:00 EST = 14:00Z; 2026-03-08 09:00 EDT = 13:00Z
    const dstRule = parseRRule('FREQ=DAILY;COUNT=3')!
    const dstDates = expandRecurrence(
      dstRule,
      new Date('2026-03-07T14:00:00Z'),
      new Date('2026-03-07T00:00:00Z'),
      new Date('2026-03-10T00:00:00Z'),
      { timezone: 'America/New_York' },
    )
    expect(dstDates.map(d => d.toISOString())).toEqual([
      '2026-03-07T14:00:00.000Z',
      '2026-03-08T13:00:00.000Z',
      '2026-03-09T13:00:00.000Z',
    ])

    // And fall-back DST (2026-11-01): 09:00 EDT (13:00Z) -> 09:00 EST (14:00Z)
    const fallBackDates = expandRecurrence(
      dstRule,
      new Date('2026-10-31T13:00:00Z'),
      new Date('2026-10-31T00:00:00Z'),
      new Date('2026-11-03T00:00:00Z'),
      { timezone: 'America/New_York' },
    )
    expect(fallBackDates.map(d => d.toISOString())).toEqual([
      '2026-10-31T13:00:00.000Z',
      '2026-11-01T14:00:00.000Z',
      '2026-11-02T14:00:00.000Z',
    ])
  })
})
