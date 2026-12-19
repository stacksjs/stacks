import { describe, expect, test } from 'bun:test'
import {
  all,
  any,
  createFeatureFlags,
  Feature,
  MemoryFeatureFlagDriver,
  rules,
  target,
} from '../src'

describe('declarative attribute targeting DSL (target / rules)', () => {
  test('supports eq, neq, in, notIn, startsWith, endsWith, contains, gt, gte, lt, lte, matches', async () => {
    const flags = createFeatureFlags()

    flags.define('ops-test', target({
      plan: { eq: 'pro' },
      status: { neq: 'suspended' },
      country: { in: ['US', 'CA', 'GB'] },
      tier: { notIn: ['legacy', 'blocked'] },
      email: { startsWith: 'eng+', endsWith: '@stacks.dev' },
      bio: { contains: 'founder' },
      tags: { contains: 'beta' },
      seats: { gt: 2, gte: 3, lt: 100, lte: 50 },
      code: { matches: /^VIP-\d{3}$/ },
    }))

    const matchingUser = {
      id: 1,
      plan: 'pro',
      status: 'active',
      country: 'US',
      tier: 'v2',
      email: 'eng+alice@stacks.dev',
      bio: 'Early founder & builder',
      tags: ['alpha', 'beta'],
      seats: 10,
      code: 'VIP-007',
    }

    expect(await flags.for(matchingUser).active('ops-test')).toBe(true)

    // Each individual mismatch fails the rule
    expect(await flags.for({ ...matchingUser, id: 2, plan: 'free' }).active('ops-test')).toBe(false)
    expect(await flags.for({ ...matchingUser, id: 3, status: 'suspended' }).active('ops-test')).toBe(false)
    expect(await flags.for({ ...matchingUser, id: 4, country: 'FR' }).active('ops-test')).toBe(false)
    expect(await flags.for({ ...matchingUser, id: 5, tier: 'legacy' }).active('ops-test')).toBe(false)
    expect(await flags.for({ ...matchingUser, id: 6, email: 'sales@stacks.dev' }).active('ops-test')).toBe(false)
    expect(await flags.for({ ...matchingUser, id: 7, email: 'eng+bob@other.com' }).active('ops-test')).toBe(false)
    expect(await flags.for({ ...matchingUser, id: 8, bio: 'engineer' }).active('ops-test')).toBe(false)
    expect(await flags.for({ ...matchingUser, id: 9, tags: ['stable'] }).active('ops-test')).toBe(false)
    expect(await flags.for({ ...matchingUser, id: 10, seats: 2 }).active('ops-test')).toBe(false)
    expect(await flags.for({ ...matchingUser, id: 11, seats: 51 }).active('ops-test')).toBe(false)
    expect(await flags.for({ ...matchingUser, id: 12, code: 'BASIC-1' }).active('ops-test')).toBe(false)
  })

  test('supports nested all(...) and any(...), dotted attribute paths, and blocks prototype pollution keys', async () => {
    const flags = createFeatureFlags()

    flags.define('enterprise-ai', rules(
      all(
        { 'org.verified': true },
        any(
          { 'org.plan': { in: ['enterprise', 'scale'] } },
          all({ 'org.seats': { gte: 25 } }, { email: { endsWith: '@vip.io' } }),
        ),
      ),
    ))

    expect(await flags.for({ id: 1, org: { verified: true, plan: 'enterprise', seats: 5 }, email: 'a@x.com' }).active('enterprise-ai')).toBe(true)
    expect(await flags.for({ id: 2, org: { verified: true, plan: 'starter', seats: 30 }, email: 'cto@vip.io' }).active('enterprise-ai')).toBe(true)
    expect(await flags.for({ id: 3, org: { verified: false, plan: 'enterprise', seats: 100 }, email: 'cto@vip.io' }).active('enterprise-ai')).toBe(false)
    expect(await flags.for({ id: 4, org: { verified: true, plan: 'starter', seats: 10 }, email: 'cto@vip.io' }).active('enterprise-ai')).toBe(false)

    // Prototype properties must never be matched
    flags.define('proto-guard', target({ 'constructor.name': { eq: 'Object' } }))
    expect(await flags.for({ id: 5 }).active('proto-guard')).toBe(false)
  })

  test('supports ordered multi-rule values and optional fallback percentage rollout', async () => {
    const flags = createFeatureFlags()

    flags.define('checkout-v2', target([
      { when: { email: { endsWith: '@internal.test' } }, value: 'internal' },
      { when: { plan: { eq: 'enterprise' } }, value: 'enterprise-beta' },
    ], {
      fallbackPercentage: 50,
      matchValue: 'rollout',
      fallbackValue: 'control',
    }))

    expect(await flags.for({ id: 1, email: 'qa@internal.test', plan: 'free' }).value('checkout-v2')).toBe('internal')
    expect(await flags.for({ id: 2, email: 'user@acme.com', plan: 'enterprise' }).value('checkout-v2')).toBe('enterprise-beta')

    // Remaining users split across fallback 50% rollout deterministically
    let rolloutCount = 0
    for (let i = 10; i < 210; i++) {
      const val = await flags.for({ id: i, email: `u${i}@example.com`, plan: 'free' }).value('checkout-v2')
      if (val === 'rollout') rolloutCount++
      else expect(val).toBe('control')
    }
    expect(rolloutCount).toBeGreaterThan(60)
    expect(rolloutCount).toBeLessThan(140)
  })
})

describe('non-destructive global kill-switches (forceOff / forceOn / clearOverride / getOverride)', () => {
  test('forceOff and forceOn override cached and stored per-scope DB rows without purging sticky cohorts', async () => {
    const driver = new MemoryFeatureFlagDriver()
    const flags = createFeatureFlags({ driver })
    const events: string[] = []
    flags.onEvaluated(e => { events.push(`${e.name}:${e.source}:${String(e.value)}`) })

    flags.define('new-checkout', (scope: any) => scope?.cohort === 'a')

    const userA = { id: 1, cohort: 'a' }
    const userB = { id: 2, cohort: 'b' }

    // Persist sticky cohorts in driver
    expect(await flags.for(userA).active('new-checkout')).toBe(true)
    expect(await flags.for(userB).active('new-checkout')).toBe(false)

    // Kill-switch immediately disables for everyone without touching stored rows
    flags.forceOff('new-checkout')
    expect(flags.getOverride('new-checkout')).toBe(false)
    expect(await flags.for(userA).active('new-checkout')).toBe(false)
    expect(await flags.for(userB).active('new-checkout')).toBe(false)
    expect((await flags.for(userA).all())['new-checkout']).toBe(false)
    expect((await flags.for(userA).values(['new-checkout']))['new-checkout']).toBe(false)

    // Force-on with custom value immediately overrides for everyone
    flags.forceOn('new-checkout', 'emergency-variant')
    expect(flags.getOverride('new-checkout')).toBe('emergency-variant')
    expect(await flags.for(userB).value('new-checkout')).toBe('emergency-variant')

    // Clearing override restores original sticky cohort rows untouched!
    flags.clearOverride('new-checkout')
    expect(flags.getOverride('new-checkout')).toBeUndefined()
    expect(await flags.for(userA).active('new-checkout')).toBe(true)
    expect(await flags.for(userB).active('new-checkout')).toBe(false)

    expect(events.some(e => e === 'new-checkout:override:false')).toBe(true)
    expect(events.some(e => e === 'new-checkout:override:emergency-variant')).toBe(true)
  })

  test('global Feature facade exposes forceOff, forceOn, clearOverride, getOverride', () => {
    Feature.forceOff('kill-test-flag')
    expect(Feature.getOverride('kill-test-flag')).toBe(false)
    Feature.forceOn('kill-test-flag', true)
    expect(Feature.getOverride('kill-test-flag')).toBe(true)
    Feature.clearOverride('kill-test-flag')
    expect(Feature.getOverride('kill-test-flag')).toBeUndefined()
  })
})

test('keeps explicit null values for rollouts, targeting rules, matches and fallbacks', async () => {
  const flags = createFeatureFlags()
  flags.define('rule', target({ when: { plan: 'pro' }, value: null }))
  flags.define('match', target({ plan: 'pro' }, { matchValue: null }))
  flags.define('fallback', target({ plan: 'free' }, { fallbackValue: null }))
  await flags.rollout('rollout', 100, { value: null })
  const values = await flags.values(['rule', 'match', 'fallback', 'rollout'], { id: 1, plan: 'pro' })
  expect(values).toEqual({ rule: null, match: null, fallback: null, rollout: null })
})
