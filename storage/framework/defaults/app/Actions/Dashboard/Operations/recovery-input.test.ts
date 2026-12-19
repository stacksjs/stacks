import { describe, expect, it } from 'bun:test'
import { jsonObject, positiveNumber, recoveryLockDays, recoveryRetention, stringList, stringValue } from './recovery-input'

describe('recovery input normalization', () => {
  it('normalizes scalar and list input without accepting nested values', () => {
    expect(stringValue('  backups  ')).toBe('backups')
    expect(stringValue({ value: 'backups' })).toBe('')
    expect(stringList('storage/app, public/uploads, ')).toEqual(['storage/app', 'public/uploads'])
    expect(stringList([' storage/app ', null, 'public/uploads'])).toEqual(['storage/app', 'public/uploads'])
  })

  it('bounds positive recovery objectives and retention values', () => {
    expect(positiveNumber('30', 7, 100)).toBe(30)
    expect(positiveNumber(500, 7, 100)).toBe(100)
    expect(positiveNumber(0, 7, 100)).toBe(7)
  })

  it('accepts only record-shaped restore metadata', () => {
    expect(jsonObject({ engine: 'postgres' })).toEqual({ engine: 'postgres' })
    expect(jsonObject(['postgres'])).toEqual({})
  })
})

it('rejects invalid immutable lock periods instead of quietly changing protection', () => {
  for (const value of [true, [30], null, '0.5', '1e3', -1, 36_501, ''])
    expect(recoveryLockDays(value)).toBeNull()
  expect(recoveryLockDays(undefined)).toBe(0)
  expect(recoveryLockDays('0')).toBe(0)
  expect(recoveryLockDays(' 30 ')).toBe(30)
})

it('does not turn malformed retention counts into a shorter policy', () => {
  expect(recoveryRetention({})).toEqual({ keepLast: 7, expireAfterDays: 30 })
  expect(recoveryRetention({ keepLast: '25', expireAfterDays: 180 })).toEqual({ keepLast: 25, expireAfterDays: 180 })
  for (const value of [null, true, [1], '0x10', 0, -1, 3.5, 36_501]) {
    expect(recoveryRetention({ keepLast: value })).toBeNull()
    expect(recoveryRetention({ expireAfterDays: value })).toBeNull()
  }
})

it('keeps default recovery objectives for coercible non-decimal inputs', () => {
  for (const value of [true, [1], '0x10', '1e2', {}])
    expect(positiveNumber(value, 120)).toBe(120)
  expect(positiveNumber(' 45 ', 120)).toBe(45)
})
