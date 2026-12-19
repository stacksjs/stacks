import { describe, expect, it } from 'bun:test'
import { MemoryFeatureFlagDriver } from '../src/drivers/memory'
import { createFeatureFlags } from '../src/manager'

// Two processes share one store. Each finds nothing stored for a scope and
// runs its resolver; the value both keep must be the one stored first, or
// the first request's answer changes on the next one.
describe('a first resolution racing another process', () => {
  it('keeps the value stored first, in both processes', async () => {
    const store = new MemoryFeatureFlagDriver()
    let arrived = 0
    let release!: () => void
    const bothResolving = new Promise<void>((resolve) => { release = resolve })
    const resolverReturning = (value: string, delay: number) => async () => {
      if (++arrived === 2) release()
      await bothResolving
      await Bun.sleep(delay)
      return value
    }

    const first = createFeatureFlags({ driver: store })
    const second = createFeatureFlags({ driver: store })
    first.define('layout', resolverReturning('compact', 0))
    second.define('layout', resolverReturning('visual', 5))

    const [a, b] = await Promise.all([first.value('layout', 7), second.value('layout', 7)])
    expect(a).toBe('compact')
    expect(b).toBe('compact')
    expect(await first.value('layout', 7)).toBe('compact')
    expect(await store.get('layout', 'number:7')).toBe('compact')
  })

  it('still overwrites on activate()', async () => {
    const store = new MemoryFeatureFlagDriver()
    const flags = createFeatureFlags({ driver: store })
    flags.define('layout', () => 'compact')
    expect(await flags.value('layout', 7)).toBe('compact')
    await flags.activate('layout', 'visual', 7)
    expect(await flags.value('layout', 7)).toBe('visual')
  })
})

it('keeps one winner when simultaneous first writes reach the memory store', async () => {
  const store = new MemoryFeatureFlagDriver()
  const results = await Promise.all([
    store.add('layout', 'global', false),
    store.add('layout', 'global', true),
  ])
  expect(results).toEqual([false, false])
  expect(await store.get('layout', 'global')).toBe(false)
})

it('keeps a renewed decision if it changes during expiry cleanup', async () => {
  const store = new MemoryFeatureFlagDriver()
  let now = 100
  const flags = createFeatureFlags({ driver: store, now: () => now })
  await flags.activate('layout', 'expired', null, { expiresAt: 101 })
  now = 101
  const read = flags.value('layout')
  // The first reader has begun expiry cleanup. A second writer renews the row.
  await Promise.resolve()
  await store.set('layout', 'global', { $feature: { value: 'renewed', expiresAt: null } })
  expect(await read).toBe('renewed')
  expect((await flags.assignment('layout'))?.value).toBe('renewed')
})

it('discards cached decisions in other contexts after manager writes', async () => {
  const flags = createFeatureFlags().define('layout', 'default')
  await flags.activate('layout', 'initial')
  await flags.runWithFeatureCache(() => flags.activate('layout', 'new'))
  expect(await flags.value('layout')).toBe('new')
  await flags.runWithFeatureCache(() => flags.forget('layout'))
  expect(await flags.value('layout')).toBe('default')
  await flags.runWithFeatureCache(() => flags.rollout('layout', 100))
  expect(await flags.value('layout')).toBe(true)
  await flags.runWithFeatureCache(() => flags.clearRollout('layout'))
  expect(await flags.value('layout')).toBe('default')
  await flags.runWithFeatureCache(async () => {
    await flags.activate('layout', 'manual')
    await flags.runWithFeatureCache(() => flags.purge('layout'))
    expect(await flags.value('layout')).toBe('default')
  })
})

it('isolates the replacement driver from cached and unfinished reads on the old driver', async () => {
  const flags = createFeatureFlags()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  flags.define('layout', async () => {
    started.resolve()
    await release.promise
    return 'old'
  })
  await flags.activate('other', true)
  const pending = flags.value('layout')
  await started.promise
  const next = new MemoryFeatureFlagDriver()
  await next.set('layout', 'global', 'new')
  flags.runWithFeatureCache(() => flags.use(next))
  release.resolve()
  await pending
  expect(await flags.value('layout')).toBe('new')
  expect(await flags.value('other')).toBe(false)
})

it('never redirects a queued purge into the replacement driver', async () => {
  const flags = createFeatureFlags()
  const next = new MemoryFeatureFlagDriver()
  await next.set('layout', 'global', 'new')
  const purge = flags.purge()
  flags.use(next)
  await purge
  expect(await flags.value('layout')).toBe('new')
})

it('lets an evaluation listener update the same flag without waiting on itself', async () => {
  const flags = createFeatureFlags().define('layout', 'initial')
  const unsubscribe = flags.onEvaluated(async () => {
    unsubscribe()
    await flags.activate('layout', 'changed')
  })
  expect(await flags.value('layout')).toBe('initial')
  expect(await flags.value('layout')).toBe('changed')
}, 500)

it('does not share mutable results between callers of the same pending resolver', async () => {
  const flags = createFeatureFlags().define('layout', () => ({ density: 1 }))
  const [first, second] = await Promise.all([flags.value('layout'), flags.value('layout')])
  Object.assign(first as object, { density: 2 })
  expect(second).toEqual({ density: 1 })
})

it('refreshes deleted assignments and changed rollouts on explicit load', async () => {
  const store = new MemoryFeatureFlagDriver()
  const flags = createFeatureFlags({ driver: store }).define('layout', 'default')
  const other = createFeatureFlags({ driver: store })
  await flags.activate('manual', true)
  await flags.value('layout')
  await other.forget('manual')
  await other.rollout('layout', 100, { value: 'compact' })
  await flags.load(['manual', 'layout'])
  expect(await flags.value('manual')).toBe(false)
  expect(await flags.value('layout')).toBe('compact')
})

it('isolates observation of structured values from the caller and other observers', async () => {
  const flags = createFeatureFlags().define('layout', { density: 1 })
  const seen: unknown[] = []
  flags.onEvaluated(({ value }) => {
    Object.assign(value as object, { density: 2 })
  })
  flags.onEvaluated(({ value }) => {
    seen.push(value)
  })
  expect(await flags.value('layout')).toEqual({ density: 1 })
  expect(seen).toEqual([{ density: 1 }])
})
