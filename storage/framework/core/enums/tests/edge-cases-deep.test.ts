import { describe, expect, test } from 'bun:test'
import { Action, NpmScript } from '../src/index'

describe('@stacksjs/enums deep edge cases', () => {
  test('Action enum values are non-empty, unique, relative paths with no leading slash or traversal', () => {
    const values = Object.values(Action)
    expect(values.length).toBeGreaterThan(20)
    expect(new Set(values).size).toBe(values.length)

    for (const val of values) {
      expect(typeof val).toBe('string')
      expect(val.length).toBeGreaterThan(0)
      expect(val.trim()).toBe(val)
      expect(val.startsWith('/')).toBe(false)
      expect(val.includes('..')).toBe(false)
      expect(val.includes('\\')).toBe(false)
    }
  })

  test('NpmScript enum values are non-empty, unique strings with no null bytes or newlines', () => {
    const values = Object.values(NpmScript)
    expect(values.length).toBeGreaterThan(20)
    expect(new Set(values).size).toBe(values.length)

    for (const val of values) {
      expect(typeof val).toBe('string')
      expect(val.length).toBeGreaterThan(0)
      expect(val.includes('\0')).toBe(false)
      expect(val.includes('\n')).toBe(false)
    }
  })

  test('string enums do not contain unexpected numeric reverse mappings', () => {
    for (const [key, value] of Object.entries(Action)) {
      expect(typeof key).toBe('string')
      expect(typeof value).toBe('string')
      expect(Number.isNaN(Number(key))).toBe(true)
    }
    for (const [key, value] of Object.entries(NpmScript)) {
      expect(typeof key).toBe('string')
      expect(typeof value).toBe('string')
      expect(Number.isNaN(Number(key))).toBe(true)
    }
  })
})
