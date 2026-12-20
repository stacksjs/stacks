import { describe, expect, test } from 'bun:test'
import { percentOf } from '../src/devices/fetch'

describe('percentOf', () => {
  test('a zero total is 0, including the string counts Postgres and MySQL return', () => {
    expect(percentOf('0', '0')).toBe(0)
    expect(percentOf(0, 0)).toBe(0)
    expect(percentOf(undefined, undefined)).toBe(0)
  })

  test('string and numeric counts give the same percentage', () => {
    expect(percentOf('1', '4')).toBe(25)
    expect(percentOf(3, 4)).toBe(75)
  })
})
