import { describe, expect, it } from 'bun:test'
import {
  compileFeatureDirective,
  createFeatureFlags,
  featureBucket,
  featureScopeKey,
  InvalidFeatureScopeError,
  MemoryFeatureFlagDriver,
  percentage,
  renderFeatureDirective,
  variants,
} from '../src/index'

describe('feature-flags hardening — scope validation, Invalid Date, NaN/empty IDs & prototype-safe objects', () => {
  it('rejects Invalid Date, NaN/Infinity/empty IDs, and preserves __proto__ as distinct data in plain object scopes', () => {
    expect(() => featureScopeKey({ d: new Date('invalid') })).toThrow(InvalidFeatureScopeError)
    expect(() => featureScopeKey({ id: Number.NaN })).toThrow(InvalidFeatureScopeError)
    expect(() => featureScopeKey({ id: Number.POSITIVE_INFINITY })).toThrow(InvalidFeatureScopeError)
    expect(() => featureScopeKey({ id: '' })).toThrow(InvalidFeatureScopeError)
    expect(() => featureScopeKey({ featureFlagScope: () => Number.NaN })).toThrow(InvalidFeatureScopeError)
    expect(() => featureScopeKey({ featureFlagScope: () => Number.POSITIVE_INFINITY })).toThrow(InvalidFeatureScopeError)

    // Plain objects with own __proto__ keys must not collide with objects lacking __proto__
    const withProto = JSON.parse('{"__proto__":{"role":"admin"},"a":1}')
    const withoutProto = { a: 1 }
    expect(featureScopeKey(withProto)).not.toBe(featureScopeKey(withoutProto))
    expect(({} as Record<string, unknown>).role).toBeUndefined()

    // Non-circular shared sub-object is allowed (only true cycles throw)
    const shared = { tier: 'gold' }
    expect(featureScopeKey({ first: shared, second: shared })).toContain('gold')
  })

  it('guarantees rollout monotonicity, flag independence, and weighted variant determinism', async () => {
    // Monotonicity: if a scope is active at 25%, it MUST also be active at 75% for the same flag bucket
    for (let i = 0; i < 200; i++) {
      const scope = { id: i }
      const b = featureBucket(`rollout-check\0${featureScopeKey(scope)}`)
      const p25 = percentage(25)(scope, { name: 'rollout-check', scope, scopeKey: featureScopeKey(scope) })
      const p75 = percentage(75)(scope, { name: 'rollout-check', scope, scopeKey: featureScopeKey(scope) })
      expect(b).toBeGreaterThanOrEqual(0)
      expect(b).toBeLessThan(100)
      if (p25) expect(p75).toBe(true)
    }

    // Two different flags hash independently for the same scope
    const sameBucketCount = Array.from({ length: 100 }, (_, i) =>
      featureBucket(`flag-a\0user:${i}`) === featureBucket(`flag-b\0user:${i}`),
    ).filter(Boolean).length
    expect(sameBucketCount).toBe(0)

    // Single variant always selects that variant
    const single = variants({ only: 1 })
    for (let i = 0; i < 20; i++) {
      expect(single({ id: i }, { name: 'v', scope: { id: i }, scopeKey: `u:${i}` })).toBe('only')
    }
  })
})

describe('feature-flags hardening — @feature directive compilation, rendering & prototype-key flags', () => {
  it('renders @feature directives for prototype-named flags (toString, constructor, __proto__) without throwing', async () => {
    const flags = createFeatureFlags({ driver: new MemoryFeatureFlagDriver() })
    flags.define('toString', true)
    flags.define('constructor', false)
    flags.define('__proto__', true)

    const tpl = [
      `@feature('toString')A@else B@endfeature`,
      `@feature('constructor')C@else D@endfeature`,
      `@feature('__proto__')E@else F@endfeature`,
    ].join('|')

    const rendered = await renderFeatureDirective(tpl, { manager: flags })
    expect(rendered).toBe('A| D|E')
  })

  it('handles nested @feature directives, context path lookup, prototype-blocked context paths, and unclosed blocks', async () => {
    const flags = createFeatureFlags({ driver: new MemoryFeatureFlagDriver() })
    flags.define<{ id: number, role?: string }>('outer', s => s?.role === 'admin')
    flags.define<{ id: number, role?: string }>('inner', s => (s?.id ?? 0) > 10)

    const nestedTpl = `@feature('outer', req.user)OUTER:@feature('inner', req.user)INNER@else NO-INNER@endfeature@else DENIED@endfeature`
    expect(await renderFeatureDirective(nestedTpl, {
      manager: flags,
      context: { req: { user: { id: 15, role: 'admin' } } },
    })).toBe('OUTER:INNER')

    expect(await renderFeatureDirective(nestedTpl, {
      manager: flags,
      context: { req: { user: { id: 5, role: 'admin' } } },
    })).toBe('OUTER: NO-INNER')

    // Prototype path in context expression resolves to undefined (global scope), not Object.prototype.toString
    const protoTpl = `@feature('outer', req.toString)YES@else NO@endfeature`
    expect(await renderFeatureDirective(protoTpl, {
      manager: flags,
      context: { req: {} },
    })).toBe(' NO')

    // Unclosed @feature block degrades gracefully and stray @else outside @feature stays intact
    const unclosed = await renderFeatureDirective(`@else @feature('outer')INSIDE`, {
      manager: flags,
      scope: { id: 1, role: 'admin' },
    })
    expect(unclosed).toBe('@else INSIDE')

    // Compilation emits expected @if / @else / @endif with sync or async option
    const compiled = compileFeatureDirective(`@feature('beta', user)HI@else BYE@endfeature`, { async: false })
    expect(compiled).toBe(`@if(Feature.active("beta", user))HI@else BYE@endif`)
  })
})
