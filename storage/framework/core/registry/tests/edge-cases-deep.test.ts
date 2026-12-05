import { describe, expect, test } from 'bun:test'
import defaultRegistry, { registry } from '../src/index'

describe('@stacksjs/registry deep edge cases', () => {
  test('named and default exports reference the exact same registry array', () => {
    expect(defaultRegistry).toBe(registry)
    expect(Array.isArray(registry)).toBe(true)
  })

  test('every registry entry has unique name and well-formed string fields', () => {
    const names = new Set<string>()
    for (const entry of registry) {
      expect(typeof entry.name).toBe('string')
      expect(entry.name.trim().length).toBeGreaterThan(0)
      expect(names.has(entry.name)).toBe(false)
      names.add(entry.name)

      expect(typeof entry.github).toBe('string')
      expect(typeof entry.package).toBe('string')
      expect(typeof entry.description).toBe('string')
    }
  })
})
