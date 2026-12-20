import { describe, expect, it, test } from 'bun:test'
import { DateTime } from '../src/now'

test('only omitted DateTime input defaults to now', () => {
  expect(Number.isFinite(new DateTime().timestamp)).toBe(true)
  expect(() => new DateTime('')).toThrow()
  expect(() => DateTime.parse('')).toThrow()
  expect(() => new DateTime('   ')).toThrow()
  expect(() => new DateTime(new Date(Number.NaN))).toThrow()
})

describe('a zoneless string with a time zone', () => {
  it('is read as that zone\'s wall clock, whatever the process zone', () => {
    expect(new DateTime('2024-01-15', undefined, 'America/New_York').format('YYYY-MM-DD HH:mm')).toBe('2024-01-15 00:00')
    expect(new DateTime('2024-07-01 23:15', undefined, 'America/New_York').format('YYYY-MM-DD HH:mm')).toBe('2024-07-01 23:15')
    expect(new DateTime('2024-07-01 23:15', undefined, 'America/New_York').toISOString()).toBe('2024-07-02T03:15:00.000Z')
  })

  it('a string with an offset keeps its instant', () => {
    expect(new DateTime('2024-01-15T09:30:00Z', undefined, 'America/New_York').format('HH:mm')).toBe('04:30')
  })
})
