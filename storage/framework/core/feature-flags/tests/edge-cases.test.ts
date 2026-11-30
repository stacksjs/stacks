import { describe, expect, test } from 'bun:test'
import {
  featureBucket,
  FeatureFlagManager,
  MemoryFeatureFlagDriver,
  percentage,
  variants,
} from '../src'

describe('@stacksjs/feature-flags deterministic bucketing & edge cases', () => {
  test('percentage() rejects out-of-range, negative, NaN, and Infinity percentages, and honors 0% and 100%', async () => {
    for (const bad of [-0.1, -50, 100.1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => percentage(bad)).toThrow(RangeError)
    }

    const manager = new FeatureFlagManager({ driver: new MemoryFeatureFlagDriver() })
    manager.define('never', percentage(0))
    manager.define('always', percentage(100))
    manager.define('half', percentage(50))

    let halfOn = 0
    for (let i = 1; i <= 200; i++) {
      expect(await manager.for({ id: i }).active('never')).toBe(false)
      expect(await manager.for({ id: i }).active('always')).toBe(true)
      if (await manager.for({ id: i }).active('half'))
        halfOn++
    }
    // Well-distributed MurmurHash3-finalized FNV-1a bucket should sit comfortably near 100/200
    expect(halfOn).toBeGreaterThan(60)
    expect(halfOn).toBeLessThan(140)
  })

  test('variants() rejects empty maps and zero/negative/non-finite weights, and assigns deterministically', async () => {
    expect(() => variants({} as Record<string, number>)).toThrow(RangeError)
    expect(() => variants({ a: 0, b: 10 })).toThrow(RangeError)
    expect(() => variants({ a: -5, b: 10 })).toThrow(RangeError)
    expect(() => variants({ a: Number.NaN })).toThrow(RangeError)
    expect(() => variants({ a: Number.POSITIVE_INFINITY })).toThrow(RangeError)

    const manager = new FeatureFlagManager({ driver: new MemoryFeatureFlagDriver() })
    manager.define('checkout', variants({ control: 1, treatment: 1 }))

    const v1 = await manager.for({ id: 'user-42' }).value('checkout')
    const v2 = await manager.for({ id: 'user-42' }).value('checkout')
    expect(v1).toBe(v2)
    expect(['control', 'treatment']).toContain(v1 as string)
  })

  test('featureBucket always stays strictly inside half-open [0, 100)', () => {
    for (const key of ['', '\0', 'user:1', 'user:2', '🚀'.repeat(50), 'a'.repeat(10_000)]) {
      const b = featureBucket(key)
      expect(Number.isFinite(b)).toBe(true)
      expect(b).toBeGreaterThanOrEqual(0)
      expect(b).toBeLessThan(100)
    }
  })
})
