import { describe, expect, test } from 'bun:test'
import { DateTime } from '../src/now'
import { parseNaturalDate } from '../src/natural'

const NY = 'America/New_York'
/** What the words mean to someone in New York at `now`. */
function ny(input: string, now: string): string | null {
  return parseNaturalDate(input, new Date(now), { timeZone: NY })?.toISOString() ?? null
}

// Wednesday 2026-07-15, 21:30 in New York.
const WED_NIGHT = '2026-07-16T01:30:00Z'
// The same Wednesday, 10:00.
const WED_MORNING = '2026-07-15T14:00:00Z'

describe('parseNaturalDate never answers with the past', () => {
  test('"tonight" after eight is the next full hour', () => {
    expect(ny('tonight', WED_MORNING)).toBe('2026-07-15T22:00:00.000Z')
    expect(ny('tonight', '2026-07-15T23:00:00Z')).toBe('2026-07-16T00:00:00.000Z')
    expect(ny('tonight', WED_NIGHT)).toBe('2026-07-16T02:00:00.000Z')
  })

  test('"today" is what is left of it, and a time gone by is not guessed at', () => {
    expect(ny('today', WED_MORNING)).toBe('2026-07-15T15:00:00.000Z')
    expect(ny('today 3pm', WED_MORNING)).toBe('2026-07-15T19:00:00.000Z')
    expect(ny('today 3pm', WED_NIGHT)).toBeNull()
  })

  test('a weekday is today while its time is still ahead', () => {
    expect(ny('wed 10pm', WED_NIGHT)).toBe('2026-07-16T02:00:00.000Z')
    expect(ny('wed 3pm', WED_NIGHT)).toBe('2026-07-22T19:00:00.000Z')
    expect(ny('next wed 10pm', WED_NIGHT)).toBe('2026-07-23T02:00:00.000Z')
    expect(ny('fri 9am', WED_NIGHT)).toBe('2026-07-17T13:00:00.000Z')
  })

  test('a month and day roll to the next year that has them', () => {
    expect(ny('jul 15 9am', WED_NIGHT)).toBe('2027-07-15T13:00:00.000Z')
    expect(ny('feb 29', WED_NIGHT)).toBe('2028-02-29T14:00:00.000Z')
    expect(ny('feb 29 2027', WED_NIGHT)).toBeNull()
    expect(ny('feb 30', WED_NIGHT)).toBeNull()
    expect(ny('jul 1 2026', WED_NIGHT)).toBe('2026-07-01T13:00:00.000Z')
  })
})

describe('parseNaturalDate across a clock change', () => {
  // New York goes from 02:00 to 03:00 on 2026-03-08.
  const before = '2026-03-08T06:30:00Z' // 01:30

  test('hours and minutes are elapsed time, days keep the clock time', () => {
    expect(ny('in 2 hours', before)).toBe('2026-03-08T08:30:00.000Z')
    expect(ny('in 45m', before)).toBe('2026-03-08T07:15:00.000Z')
    expect(ny('in 1 day', '2026-03-07T17:00:00Z')).toBe('2026-03-08T16:00:00.000Z')
  })

  test('the same words mean the same hour in this process\'s own zone', () => {
    const now = new Date(2026, 6, 15, 10)
    expect(parseNaturalDate('tomorrow 2pm', now)!.getTime()).toBe(new Date(2026, 6, 16, 14).getTime())
    expect(parseNaturalDate('in 3 days', now)!.getTime()).toBe(new Date(2026, 6, 18, 10).getTime())
  })
})

describe('the hour the clocks repeat', () => {
  // New York shows 01:30 at 05:30Z and again at 06:30Z on 2026-11-01.
  const first = new DateTime('2026-11-01T05:30:00Z').tz(NY)
  const second = new DateTime('2026-11-01T06:30:00Z').tz(NY)

  test('starts and ends on the side of the change the date is on', () => {
    expect(first.startOfHour().toISOString()).toBe('2026-11-01T05:00:00.000Z')
    expect(first.endOfHour().toISOString()).toBe('2026-11-01T05:59:59.999Z')
    expect(second.startOfHour().toISOString()).toBe('2026-11-01T06:00:00.000Z')
    expect(second.endOfHour().toISOString()).toBe('2026-11-01T06:59:59.999Z')
    expect(second.startOfMinute().toISOString()).toBe('2026-11-01T06:30:00.000Z')
  })

  test('the day around it still starts and ends with its own offsets', () => {
    expect(second.startOfDay().toISOString()).toBe('2026-11-01T04:00:00.000Z')
    expect(first.endOfDay().toISOString()).toBe('2026-11-02T04:59:59.999Z')
  })
})
