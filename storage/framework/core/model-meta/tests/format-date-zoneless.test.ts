import { afterEach, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { formatDate } from '../src'

const originalTz = process.env.TZ

afterEach(() => {
  process.env.TZ = originalTz
})

describe('formatDate with zoneless text', () => {
  it('reads it as UTC, so its own output passes through unchanged', () => {
    // West of UTC, `new Date('2026-12-20 18:00:00')` is local time and came
    // back eight hours later.
    process.env.TZ = 'America/Los_Angeles'
    expect(formatDate('2026-12-20 18:00:00')).toBe('2026-12-20 18:00:00')
    expect(formatDate('2026-12-20T18:00:00')).toBe('2026-12-20 18:00:00')
    expect(formatDate(formatDate(new Date('2026-12-20T18:00:00Z')))).toBe('2026-12-20 18:00:00')
    // A zone that is written down is still honoured.
    expect(formatDate('2026-12-20T18:00:00-08:00')).toBe('2026-12-21 02:00:00')
  })
})
