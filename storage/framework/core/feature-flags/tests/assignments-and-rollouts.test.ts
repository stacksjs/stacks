import type { FeatureDriver } from '../src/types'
import { describe, expect, it } from 'bun:test'
import { ROLLOUT_SCOPE } from '../src/assignment'
import { MemoryFeatureFlagDriver } from '../src/drivers/memory'
import { FeatureFlagStoreError, InvalidFeatureValueError } from '../src/errors'
import { createFeatureFlags } from '../src/manager'
import { featureBucket } from '../src/strategies'

const DAY = 86_400_000

function setup(start = Date.UTC(2026, 0, 1)) {
  const clock = { now: start }
  const driver = new MemoryFeatureFlagDriver()
  const flags = createFeatureFlags({ driver, now: () => clock.now })
  // Every read in these tests goes to the driver, as a fresh request would.
  const fresh = <T>(fn: () => Promise<T>): Promise<T> => flags.runWithFeatureCache(fn)
  return { clock, driver, flags, fresh }
}

const teams = Array.from({ length: 400 }, (_, i) => ({ id: i + 1, featureFlagType: 'Team' }))

describe('decisions with an expiry', () => {
  it('holds until its date, then the definition applies again and the row is gone', async () => {
    const { clock, driver, flags, fresh } = setup()
    flags.define('beta-ranking', false)
    const team = teams[0]

    await flags.for(team).activate('beta-ranking', true, { expiresAt: new Date(clock.now + 2 * DAY) })
    expect(await fresh(() => flags.active('beta-ranking', team))).toBe(true)

    clock.now += DAY
    expect(await fresh(() => flags.active('beta-ranking', team))).toBe(true)

    clock.now += DAY
    expect(await fresh(() => flags.active('beta-ranking', team))).toBe(false)
    // The lapsed decision was replaced by the definition's own answer.
    expect(await driver.get('beta-ranking', 'model:Team:1')).toBe(false)
    expect(await flags.assignment('beta-ranking', team)).toBeNull()
  })

  it('lapses inside a long-lived cache too', async () => {
    const { clock, flags } = setup()
    flags.define('beta-ranking', false)
    await flags.activate('beta-ranking', true, 'team-a', { expiresAt: clock.now + 1000 })
    expect(await flags.active('beta-ranking', 'team-a')).toBe(true)
    clock.now += 1000
    expect(await flags.active('beta-ranking', 'team-a')).toBe(false)
  })

  it('keeps a decision without an expiry until it is forgotten', async () => {
    const { clock, flags, fresh } = setup()
    flags.define('beta-ranking', false)
    await flags.activate('beta-ranking', true, 'team-a')
    clock.now += 3650 * DAY
    expect(await fresh(() => flags.active('beta-ranking', 'team-a'))).toBe(true)
    await flags.forget('beta-ranking', 'team-a')
    expect(await fresh(() => flags.active('beta-ranking', 'team-a'))).toBe(false)
  })

  it('refuses an expiry that is not a future date', async () => {
    const { clock, flags } = setup()
    await expect(flags.activate('x', true, 'a', { expiresAt: clock.now })).rejects.toThrow(RangeError)
    await expect(flags.activate('x', true, 'a', { expiresAt: 'not a date' })).rejects.toThrow(RangeError)
    await expect(flags.rollout('x', 10, { expiresAt: clock.now - 1 })).rejects.toThrow(RangeError)
  })

  it('does not drop a decision that was replaced after the lapsed one was read', async () => {
    const { clock, driver, flags } = setup()
    flags.define('beta-ranking', false)
    await flags.activate('beta-ranking', true, 'team-a', { expiresAt: clock.now + 1000 })
    expect(await flags.active('beta-ranking', 'team-a')).toBe(true)
    clock.now += 1000
    // Another process decides again; this process still caches the old row.
    const other = createFeatureFlags({ driver, now: () => clock.now })
    await other.activate('beta-ranking', 'renewed', 'team-a')
    expect(await flags.value('beta-ranking', 'team-a')).toBe('renewed')
  })
})

describe('rollouts', () => {
  it('reaches the share of scopes the stable bucket puts inside it', async () => {
    const { flags, fresh } = setup()
    flags.define('new-tiles', false)
    await flags.rollout('new-tiles', 25)

    const on = await fresh(async () => {
      const values = await Promise.all(teams.map(team => flags.active('new-tiles', team)))
      return values.filter(Boolean).length
    })
    const expected = teams.filter(team => featureBucket(`new-tiles\0model:Team:${team.id}`) < 25).length
    expect(on).toBe(expected)
    expect(on).toBeGreaterThan(60)
    expect(on).toBeLessThan(140)
  })

  it('keeps every scope already in when the share rises, and takes them out when it falls', async () => {
    const { flags, fresh } = setup()
    flags.define('new-tiles', false)
    const reached = async () => fresh(async () => {
      const ids = new Set<number>()
      for (const team of teams) {
        if (await flags.active('new-tiles', team)) ids.add(team.id)
      }
      return ids
    })

    await flags.rollout('new-tiles', 10)
    const ten = await reached()
    await flags.rollout('new-tiles', 50)
    const fifty = await reached()
    for (const id of ten) expect(fifty.has(id)).toBe(true)
    expect(fifty.size).toBeGreaterThan(ten.size)

    await flags.rollout('new-tiles', 0)
    expect((await reached()).size).toBe(0)
  })

  it('gives scopes inside it the rollout value and leaves the rest to the definition', async () => {
    const { flags, fresh } = setup()
    flags.define('layout', 'classic')
    await flags.rollout('layout', 100, { value: 'compact' })
    expect(await fresh(() => flags.value('layout', teams[3]))).toBe('compact')
    await flags.clearRollout('layout')
    expect(await fresh(() => flags.value('layout', teams[3]))).toBe('classic')
  })

  it('outranks a value the definition resolved earlier, which comes back when it ends', async () => {
    const { driver, flags, fresh } = setup()
    flags.define('new-tiles', false)
    const team = teams[7]
    expect(await fresh(() => flags.active('new-tiles', team))).toBe(false)
    expect(await driver.get('new-tiles', 'model:Team:8')).toBe(false)

    await flags.rollout('new-tiles', 100)
    expect(await fresh(() => flags.active('new-tiles', team))).toBe(true)
    // Nothing is stored for the scope by the rollout itself.
    expect(await driver.get('new-tiles', 'model:Team:8')).toBe(false)

    await flags.clearRollout('new-tiles')
    expect(await fresh(() => flags.active('new-tiles', team))).toBe(false)
  })

  it('yields to a decision for one scope, either way', async () => {
    const { flags, fresh } = setup()
    flags.define('new-tiles', false)
    await flags.rollout('new-tiles', 100)
    await flags.for(teams[0]).deactivate('new-tiles')
    expect(await fresh(() => flags.active('new-tiles', teams[0]))).toBe(false)
    expect(await fresh(() => flags.active('new-tiles', teams[1]))).toBe(true)

    await flags.rollout('new-tiles', 0)
    await flags.for(teams[2]).activate('new-tiles')
    expect(await fresh(() => flags.active('new-tiles', teams[2]))).toBe(true)
  })

  it('ends on its date', async () => {
    const { clock, driver, flags, fresh } = setup()
    flags.define('new-tiles', false)
    await flags.rollout('new-tiles', 100, { expiresAt: clock.now + DAY })
    expect(await fresh(() => flags.active('new-tiles', 'a'))).toBe(true)
    expect(await flags.rolloutOf('new-tiles')).toEqual({ percentage: 100, value: true, expiresAt: new Date(clock.now + DAY) })

    clock.now += DAY
    expect(await fresh(() => flags.active('new-tiles', 'b'))).toBe(false)
    expect(await flags.rolloutOf('new-tiles')).toBeNull()
    expect(await driver.get('new-tiles', ROLLOUT_SCOPE)).toBeUndefined()
  })

  it('is reported with source "rollout"', async () => {
    const { flags, fresh } = setup()
    flags.define('new-tiles', false)
    await flags.rollout('new-tiles', 100)
    const sources: string[] = []
    flags.onEvaluated(evaluation => void sources.push(evaluation.source))
    await fresh(() => flags.value('new-tiles', 'a'))
    expect(sources).toEqual(['rollout'])
  })

  it('refuses a share outside 0 to 100', async () => {
    const { flags } = setup()
    await expect(flags.rollout('x', 101)).rejects.toThrow(RangeError)
    await expect(flags.rollout('x', -1)).rejects.toThrow(RangeError)
    await expect(flags.rollout('x', Number.NaN)).rejects.toThrow(RangeError)
  })

  it('applies through values(), load() and all()', async () => {
    const { flags, fresh } = setup()
    flags.define({ 'new-tiles': false, 'other': false })
    await flags.rollout('new-tiles', 100)
    expect(await fresh(() => flags.values(['new-tiles', 'other'], 'a'))).toEqual({ 'new-tiles': true, 'other': false })
    expect(await fresh(async () => {
      await flags.load(['new-tiles', 'other'], 'b')
      return flags.value('new-tiles', 'b')
    })).toBe(true)
    expect(await fresh(() => flags.all('c'))).toEqual({ 'new-tiles': true, 'other': false })
  })

  it('is forgotten by purge, like every stored value of the flag', async () => {
    const { flags, fresh } = setup()
    flags.define('new-tiles', false)
    await flags.rollout('new-tiles', 100)
    await flags.purge('new-tiles')
    expect(await flags.rolloutOf('new-tiles')).toBeNull()
    expect(await fresh(() => flags.active('new-tiles', 'a'))).toBe(false)
  })
})

describe('listing decisions', () => {
  it('lists the scopes with a decision in force, not resolved values or the rollout', async () => {
    const { clock, flags, fresh } = setup()
    flags.define('beta-ranking', false)
    await flags.rollout('beta-ranking', 30)
    await fresh(() => flags.active('beta-ranking', teams[9]))
    await flags.for(teams[0]).activate('beta-ranking', true, { expiresAt: clock.now + 2 * DAY })
    await flags.for(teams[1]).deactivate('beta-ranking')
    await flags.for(teams[2]).activate('beta-ranking', true, { expiresAt: clock.now + DAY })

    expect(await flags.assignments('beta-ranking')).toEqual([
      { scopeKey: 'model:Team:1', value: true, expiresAt: new Date(clock.now + 2 * DAY) },
      { scopeKey: 'model:Team:2', value: false, expiresAt: null },
      { scopeKey: 'model:Team:3', value: true, expiresAt: new Date(clock.now + DAY) },
    ])

    clock.now += DAY
    expect((await flags.assignments('beta-ranking')).map(a => a.scopeKey)).toEqual(['model:Team:1', 'model:Team:2'])
    expect(await flags.for(teams[0]).assignment('beta-ranking')).toEqual({ scopeKey: 'model:Team:1', value: true, expiresAt: new Date(clock.now + DAY) })
    expect(await flags.for(teams[9]).assignment('beta-ranking')).toBeNull()
  })

  it('needs a driver that can list scopes', async () => {
    const inner = new MemoryFeatureFlagDriver()
    const driver: FeatureDriver = {
      get: (n, s) => inner.get(n, s),
      set: (n, s, v) => inner.set(n, s, v),
      delete: (n, s) => inner.delete(n, s),
      deleteForAllScopes: names => inner.deleteForAllScopes(names),
      clear: () => inner.clear(),
      stored: s => inner.stored(s),
    }
    const flags = createFeatureFlags({ driver })
    await expect(flags.assignments('x')).rejects.toThrow(FeatureFlagStoreError)
  })
})

describe('the stored shape', () => {
  it('reads rows stored before decisions were wrapped as resolved values', async () => {
    const { driver, flags, fresh } = setup()
    await driver.set('legacy', 'string:a', 'on')
    expect(await fresh(() => flags.value('legacy', 'a'))).toBe('on')
    expect(await flags.assignment('legacy', 'a')).toBeNull()
  })

  it('refuses a value shaped like a stored decision', async () => {
    const { flags } = setup()
    const envelope = { $feature: { value: true, expiresAt: null } }
    await expect(flags.activate('x', envelope, 'a')).rejects.toThrow(InvalidFeatureValueError)
    expect(() => flags.define('y', envelope)).toThrow(InvalidFeatureValueError)
    flags.define('z', () => envelope)
    await expect(flags.value('z', 'a')).rejects.toThrow(InvalidFeatureValueError)
    // Another object with a $feature key alongside others is an ordinary value.
    await flags.activate('w', { $feature: 1, other: 2 }, 'a')
    expect(await flags.value('w', 'a')).toEqual({ $feature: 1, other: 2 })
  })

  it('keeps the rollout key out of reach of scopes', async () => {
    const flags = createFeatureFlags({ scopeResolver: () => ROLLOUT_SCOPE })
    await expect(flags.value('x', 'anything')).rejects.toThrow(TypeError)
    await expect(flags.activate('x', true, 'anything')).rejects.toThrow(TypeError)
  })
})

it('applies a replacement rollout on the very first read after expiry', async () => {
  const { flags, driver, clock } = setup()
  flags.define('layout', 'default')
  await flags.value('layout')
  await flags.rollout('layout', 100, { value: 'old', expiresAt: clock.now + DAY })
  clock.now += DAY
  await createFeatureFlags({ driver }).rollout('layout', 100, { value: 'new' })
  expect(await flags.value('layout')).toBe('new')
})
