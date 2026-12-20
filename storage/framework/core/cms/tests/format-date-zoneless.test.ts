import { afterEach, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { formatDate } from '../src/dates'

const originalTz = process.env.TZ

afterEach(() => {
  process.env.TZ = originalTz
})

describe('cms formatDate with zoneless text', () => {
  it('reads it as UTC, so a stored timestamp passes through unchanged', () => {
    process.env.TZ = 'Asia/Tokyo'
    expect(formatDate('2026-12-20 18:00:00')).toBe('2026-12-20 18:00:00')
    expect(formatDate('2026-12-20T18:00:00+09:00')).toBe('2026-12-20 09:00:00')
  })
})
