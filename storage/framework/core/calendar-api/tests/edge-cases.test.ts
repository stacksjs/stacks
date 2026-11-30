import { describe, expect, test } from 'bun:test'
import {
  buildCalendarFeed,
  calendarFeedHeaders,
  escapeIcsText,
  expandRecurrence,
  foldIcsLine,
  parseRRule,
} from '../src'

describe('@stacksjs/calendar-api RFC 5545 & injection edge cases', () => {
  test('escapeIcsText escapes backslashes, semicolons, commas, CRLF, CR, and LF', () => {
    expect(escapeIcsText('a\\b;c,d\r\ne\rf\ng')).toBe('a\\\\b\\;c\\,d\\ne\\nf\\ng')
  })

  test('foldIcsLine folds multi-byte UTF-8 lines without splitting code points or exceeding 75 octets per line', () => {
    const longEmoji = `SUMMARY:${'🚀'.repeat(30)} end`
    const folded = foldIcsLine(longEmoji)
    const encoder = new TextEncoder()
    for (const line of folded.split('\r\n')) {
      expect(encoder.encode(line).length).toBeLessThanOrEqual(75)
      // Uncorrupted UTF-8 round-trip (no lone replacement characters)
      expect(line).not.toContain('\uFFFD')
    }
    expect(folded.replace(/\r\n /g, '')).toBe(longEmoji)
  })

  test('buildCalendarFeed rejects control-character CRLF injection in RRULE, refreshInterval, and URL, and invalid sequence', () => {
    const baseEvent = {
      uid: 'evt-1',
      title: 'Meeting',
      start: new Date('2026-05-01T10:00:00Z'),
      end: new Date('2026-05-01T11:00:00Z'),
    }

    expect(() => buildCalendarFeed({
      name: 'Team',
      refreshInterval: 'PT1H\r\nBEGIN:VEVENT',
      events: [baseEvent],
    })).toThrow(/control character/)

    expect(() => buildCalendarFeed({
      name: 'Team',
      events: [{ ...baseEvent, rrule: 'FREQ=DAILY\r\nSUMMARY:Injected' }],
    })).toThrow(/control character/)

    expect(() => buildCalendarFeed({
      name: 'Team',
      events: [{ ...baseEvent, url: 'javascript:alert(1)' }],
    })).toThrow(/http:\/\/ or https:\/\//)

    expect(() => buildCalendarFeed({
      name: 'Team',
      events: [{ ...baseEvent, sequence: -1 }],
    })).toThrow(/whole number/)

    expect(() => buildCalendarFeed({
      name: 'Team',
      events: [{ ...baseEvent, sequence: 1.5 }],
    })).toThrow(/whole number/)

    const headers = calendarFeedHeaders('evil"\r\nX-Injected: 1;.ics')
    expect(headers['Content-Disposition']).not.toContain('\r')
    expect(headers['Content-Disposition']).not.toContain('\n')
    expect(headers['Content-Disposition']).toMatch(/^inline; filename="[^"\r\n;]+"$/)
  })

  test('parseRRule and expandRecurrence bound infinite series to the requested window', () => {
    const rule = parseRRule('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO')
    expect(rule).not.toBeNull()
    expect(rule?.freq).toBe('WEEKLY')
    const occurrences = expandRecurrence(
      rule!,
      new Date('2026-05-04T09:00:00Z'),
      new Date('2026-05-01T00:00:00Z'),
      new Date('2026-05-31T23:59:59Z'),
    )
    expect(occurrences.length).toBeGreaterThanOrEqual(4)
    expect(occurrences.length).toBeLessThanOrEqual(5)
  })
})
