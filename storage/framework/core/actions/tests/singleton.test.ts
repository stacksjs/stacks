import { describe, expect, test } from 'bun:test'
import { processSingleton } from '../src/singleton'

describe('processSingleton', () => {
  test('returns the same instance across repeated lookups and invokes factory once', () => {
    const key = `@stacksjs/actions:test-singleton:${Date.now()}:${Math.random()}`
    let calls = 0
    const first = processSingleton(key, () => {
      calls++
      return { id: calls, map: new WeakMap<object, number>() }
    })
    const second = processSingleton(key, () => {
      calls++
      return { id: calls, map: new WeakMap<object, number>() }
    })

    expect(first).toBe(second)
    expect(calls).toBe(1)
  })

  test('rejects empty key', () => {
    expect(() => processSingleton('', () => ({}))).toThrow(TypeError)
  })
})
