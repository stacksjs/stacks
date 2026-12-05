import { describe, expect, it } from 'bun:test'
import {
  createFeatureFlags,
  featureBucket,
  FeatureNotDefinedError,
  featureScopeKey,
  InvalidFeatureScopeError,
  InvalidFeatureValueError,
  MemoryFeatureFlagDriver,
  normalizeFeatureValue,
  percentage,
  variants,
} from '../src/index'

describe('feature-flags — deterministic percentage & variant strategies', () => {
  it('enforces 0%, 50%, 100% rollout invariants and rejects out-of-range percentages', async () => {
    expect(() => percentage(-0.01)).toThrow(RangeError)
    expect(() => percentage(100.01)).toThrow(RangeError)
    expect(() => percentage(Number.NaN)).toThrow(RangeError)
    expect(() => percentage(Number.POSITIVE_INFINITY)).toThrow(RangeError)

    const flags = createFeatureFlags()
    flags.define('zero', percentage(0))
    flags.define('half', percentage(50))
    flags.define('full', percentage(100))

    let zeroCount = 0
    let halfCount = 0
    let fullCount = 0
    for (let i = 1; i <= 200; i++) {
      const scope = { id: i }
      if (await flags.active('zero', scope)) zeroCount++
      if (await flags.active('half', scope)) halfCount++
      if (await flags.active('full', scope)) fullCount++
    }

    expect(zeroCount).toBe(0)
    expect(fullCount).toBe(200)
    // With 200 consecutive IDs, 50% rollout must land well inside [70, 130]
    expect(halfCount).toBeGreaterThanOrEqual(70)
    expect(halfCount).toBeLessThanOrEqual(130)
  })

  it('produces deterministic, bounded [0, 100) buckets and uniform variant distribution', () => {
    for (let i = 0; i < 100; i++) {
      const b1 = featureBucket(`flag\0model:User:${i}`)
      const b2 = featureBucket(`flag\0model:User:${i}`)
      expect(b1).toBe(b2)
      expect(b1).toBeGreaterThanOrEqual(0)
      expect(b1).toBeLessThan(100)
    }

    // Variant validation
    expect(() => variants({} as Record<string, number>)).toThrow(RangeError)
    expect(() => variants({ a: 0 })).toThrow(RangeError)
    expect(() => variants({ a: -5 })).toThrow(RangeError)
    expect(() => variants({ a: Number.NaN })).toThrow(RangeError)
    expect(() => variants({ a: Number.POSITIVE_INFINITY })).toThrow(RangeError)

    const pick = variants({ control: 1, treatment: 3 })
    const counts = { control: 0, treatment: 0 }
    for (let i = 0; i < 400; i++) {
      const v = pick({ id: i }, { name: 'exp', scope: { id: i }, scopeKey: `user:${i}` }) as 'control' | 'treatment'
      counts[v]++
    }
    expect(counts.control).toBeGreaterThan(60)
    expect(counts.treatment).toBeGreaterThan(240)
    expect(counts.control + counts.treatment).toBe(400)
  })
})

describe('feature-flags — scope keys, value normalization, targeting & overrides', () => {
  it('canonicalizes plain object scopes, handles custom providers, hashes long scopes, and rejects invalid scopes', () => {
    expect(featureScopeKey(null)).toBe('global')
    expect(featureScopeKey(undefined)).toBe('global')
    expect(featureScopeKey('abc')).toBe('string:abc')
    expect(featureScopeKey(42)).toBe('number:42')
    expect(featureScopeKey(42n)).toBe('bigint:42')
    expect(featureScopeKey(true)).toBe('boolean:true')

    // Key-order independent plain objects
    expect(featureScopeKey({ b: 2, a: 1 })).toBe(featureScopeKey({ a: 1, b: 2 }))
    // Plain objects with undefined property throw InvalidFeatureScopeError
    expect(() => featureScopeKey({ id: undefined, n: 10n })).toThrow(InvalidFeatureScopeError)
    // BigInt and Date inside plain objects
    expect(featureScopeKey({ n: 10n, d: new Date('2026-01-01T00:00:00Z') })).toContain('$bigint')
    expect(featureScopeKey({ d: new Date('2026-01-01T00:00:00Z') })).toContain('$date')

    // Very long scope key gets SHA-256 bounded
    const longKey = featureScopeKey('x'.repeat(600))
    expect(longKey.startsWith('sha256:')).toBe(true)
    expect(longKey.length).toBeLessThan(100)

    // Custom featureFlagScope provider
    expect(featureScopeKey({ featureFlagScope: () => 'org-9', featureFlagType: 'Org' })).toBe('model:Org:org-9')

    // Circular object rejected
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(() => featureScopeKey(circular)).toThrow(InvalidFeatureScopeError)
    // NaN / Infinity / Symbol / Function / empty featureFlagScope / non-plain class rejected
    expect(() => featureScopeKey(Number.NaN)).toThrow(InvalidFeatureScopeError)
    expect(() => featureScopeKey(Number.POSITIVE_INFINITY)).toThrow(InvalidFeatureScopeError)
    expect(() => featureScopeKey(Symbol('s') as never)).toThrow(InvalidFeatureScopeError)
    expect(() => featureScopeKey((() => {}) as never)).toThrow(InvalidFeatureScopeError)
    expect(() => featureScopeKey({ featureFlagScope: '' })).toThrow(InvalidFeatureScopeError)
    expect(() => featureScopeKey(new Map() as never)).toThrow(InvalidFeatureScopeError)
  })

  it('validates and detaches feature values and flag names', () => {
    expect(() => normalizeFeatureValue(undefined)).toThrow(InvalidFeatureValueError)
    expect(() => normalizeFeatureValue(Number.NaN)).toThrow(InvalidFeatureValueError)
    expect(() => normalizeFeatureValue(Number.POSITIVE_INFINITY)).toThrow(InvalidFeatureValueError)
    expect(() => normalizeFeatureValue(1n)).toThrow(InvalidFeatureValueError)
    expect(() => normalizeFeatureValue(() => {})).toThrow(InvalidFeatureValueError)

    const obj = { nested: [1, 2] }
    const detached = normalizeFeatureValue(obj) as { nested: number[] }
    obj.nested.push(3)
    expect(detached.nested).toEqual([1, 2])

    const flags = createFeatureFlags()
    expect(() => flags.define('', true)).toThrow(TypeError)
    expect(() => flags.define(' leading', true)).toThrow(TypeError)
    expect(() => flags.define('a'.repeat(192), true)).toThrow(TypeError)
  })

  it('handles missing flags (false vs throw), overrides, forget/purge, concurrent dedup, and AsyncLocalStorage cache isolation', async () => {
    const driver = new MemoryFeatureFlagDriver()
    const flags = createFeatureFlags({ driver })

    // Missing flag defaults to false
    expect(await flags.value('non-existent')).toBe(false)
    expect(await flags.inactive('non-existent')).toBe(true)

    // Switching missing behavior to throw
    flags.missing('throw')
    await expect(flags.value('non-existent')).rejects.toThrow(FeatureNotDefinedError)
    flags.missing('false')

    // Targeting resolver + concurrent call deduplication
    let evalCalls = 0
    flags.define<{ id: number, plan: string }>('pro-ai', async (scope) => {
      evalCalls++
      await Bun.sleep(5)
      return scope?.plan === 'pro' ? 'v2' : false
    })

    const proUser = { id: 1, plan: 'pro' }
    const freeUser = { id: 2, plan: 'free' }
    const [v1, v2] = await Promise.all([flags.value('pro-ai', proUser), flags.value('pro-ai', proUser)])
    expect(v1).toBe('v2')
    expect(v2).toBe('v2')
    expect(evalCalls).toBe(1)

    // Operator override beats resolver; deactivate sets false; forget re-evaluates
    expect(await flags.active('pro-ai', freeUser)).toBe(false)
    await flags.for(freeUser).activate('pro-ai', 'beta-override')
    expect(await flags.for(freeUser).value('pro-ai')).toBe('beta-override')
    await flags.for(freeUser).deactivate('pro-ai')
    expect(await flags.for(freeUser).active('pro-ai')).toBe(false)
    await flags.for(proUser).forget('pro-ai')
    expect(await flags.for(proUser).value('pro-ai')).toBe('v2')
    expect(evalCalls).toBe(3)

    // Prototype-safe result object in all()
    flags.define('__proto__', 'safe-value')
    const all = await flags.all(proUser)
    expect(Object.prototype.hasOwnProperty.call(all, '__proto__')).toBe(true)
    expect(all['__proto__']).toBe('safe-value')

    // AsyncLocalStorage request cache isolation
    await flags.runWithFeatureCache(async () => {
      await flags.load(['pro-ai'], proUser)
      expect(await flags.value('pro-ai', proUser)).toBe('v2')
      await flags.purge('pro-ai')
      expect(await flags.value('pro-ai', proUser)).toBe('v2')
    })
  })
})
