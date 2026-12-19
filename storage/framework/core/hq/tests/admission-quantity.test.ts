/**
 * Admitting several units at once, all or none: work whose size is known
 * before it runs (a batch of rows) is decided whole, so it can neither start
 * and then run past the limit nor be split between processes.
 */

import type { Admission } from '../src/meter'
import { describe, expect, test } from 'bun:test'
import { createCounter, createMemoryAdmissionStore, createMemoryCounterStore, dayPeriod } from '../src/meter'

const month = (): string => dayPeriod().slice(0, 7)
const sharedKey = (owner: string, meter: string): string => `hq:admit:${month()}:${owner}:${meter}`

describe('admit with a quantity', () => {
  test('takes the whole block when it fits and refuses the whole block when it does not', async () => {
    const durable = createMemoryCounterStore()
    const counter = createCounter({ store: durable, flushMs: 0 })
    expect(counter.admit('acct', 'requests', 10, 'hard-request', 7)).toMatchObject({ accept: true, used: 7 })
    const refused = counter.admit('acct', 'requests', 10, 'hard-request', 4)
    expect(refused).toMatchObject({ accept: false, used: 7 })
    expect(refused.counted).toBeUndefined()
    expect(counter.admit('acct', 'requests', 10, 'hard-request', 3)).toMatchObject({ accept: true, used: 10 })
    await counter.flush()
    expect(await durable.read({ owner: 'acct', meter: 'requests', period: month() })).toBe(10)
  })

  test('refuses a quantity that is not a positive whole number', () => {
    const counter = createCounter({ store: createMemoryCounterStore(), flushMs: 0 })
    for (const quantity of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => counter.admit('acct', 'requests', 10, 'hard-request', quantity)).toThrow(RangeError)
  })

  test('a policy that never refuses counts the block and lets it through', async () => {
    const counter = createCounter({ store: createMemoryCounterStore(), flushMs: 0, sharedStore: createMemoryAdmissionStore() })
    const admission = await counter.admitShared('acct', 'requests', 5, 'overage', 8)
    expect(admission).toMatchObject({ accept: true, used: 8 })
    expect(counter.usageOf('acct', 'requests')).toBe(8)
  })
})

describe('admitShared with a quantity', () => {
  test('processes sharing a store never admit past the limit together', async () => {
    const durable = createMemoryCounterStore()
    const sharedStore = createMemoryAdmissionStore()
    const a = createCounter({ store: durable, flushMs: 0, sharedStore })
    const b = createCounter({ store: durable, flushMs: 0, sharedStore })
    const outcomes = await Promise.all([
      a.admitShared('acct', 'requests', 100, 'hard-request', 60),
      b.admitShared('acct', 'requests', 100, 'hard-request', 60),
    ])
    expect(outcomes.filter(o => o.accept)).toHaveLength(1)
    // The refused block was handed straight back: only the admitted one is held.
    expect(sharedStore.value(sharedKey('acct', 'requests'))).toBe(60)
    expect((await b.admitShared('acct', 'requests', 100, 'hard-request', 40)).accept).toBe(true)
    expect((await a.admitShared('acct', 'requests', 100, 'hard-request', 1)).accept).toBe(false)
  })

  test('does not count this process\'s own unspent lease against a block', async () => {
    const sharedStore = createMemoryAdmissionStore()
    const counter = createCounter({ store: createMemoryCounterStore(), flushMs: 0, sharedStore, leaseSize: 10 })
    // One unit admitted takes a lease cut at the ceiling, then is given back.
    const unit = await counter.admitShared('acct', 'requests', 5, 'hard-request')
    expect(unit.accept).toBe(true)
    counter.release(unit)
    expect(sharedStore.value(sharedKey('acct', 'requests'))).toBe(5)
    // A block of exactly what is left is admitted; one more is not.
    expect(await counter.admitShared('acct', 'requests', 5, 'hard-request', 6)).toMatchObject({ accept: false, used: 0 })
    expect(await counter.admitShared('acct', 'requests', 5, 'hard-request', 5)).toMatchObject({ accept: true, used: 5 })
    expect((await counter.admitShared('acct', 'requests', 5, 'hard-request')).accept).toBe(false)
    expect(sharedStore.value(sharedKey('acct', 'requests'))).toBe(5)
  })

  test('counts the units leased to other processes as used', async () => {
    const durable = createMemoryCounterStore()
    const sharedStore = createMemoryAdmissionStore()
    const a = createCounter({ store: durable, flushMs: 0, sharedStore, leaseSize: 10 })
    const b = createCounter({ store: durable, flushMs: 0, sharedStore })
    // a spends one unit and holds nine more on its lease.
    expect((await a.admitShared('acct', 'requests', 20, 'hard-request')).accept).toBe(true)
    expect((await b.admitShared('acct', 'requests', 20, 'hard-request', 11)).accept).toBe(false)
    expect((await b.admitShared('acct', 'requests', 20, 'hard-request', 10)).accept).toBe(true)
  })

  test('starts from the durable total, so a fresh process cannot re-admit an account already over', async () => {
    const durable = createMemoryCounterStore()
    await durable.add({ owner: 'acct', meter: 'requests', period: month(), delta: 95 })
    const counter = createCounter({ store: durable, flushMs: 0, sharedStore: createMemoryAdmissionStore() })
    expect((await counter.admitShared('acct', 'requests', 100, 'hard-request', 6)).accept).toBe(false)
    expect((await counter.admitShared('acct', 'requests', 100, 'hard-request', 5)).accept).toBe(true)
  })

  test('fails closed when the shared store is down, unless told to fail open', async () => {
    const broken = { incrBy: async () => { throw new Error('down') }, setIfAbsent: async () => { throw new Error('down') } }
    const errors: unknown[] = []
    const closed = createCounter({ store: createMemoryCounterStore(), flushMs: 0, sharedStore: broken, onError: e => errors.push(e) })
    expect((await closed.admitShared('acct', 'requests', 100, 'hard-request', 5)).accept).toBe(false)
    const open = createCounter({ store: createMemoryCounterStore(), flushMs: 0, sharedStore: broken, sharedFailure: 'open', onError: e => errors.push(e) })
    expect((await open.admitShared('acct', 'requests', 100, 'hard-request', 5)).accept).toBe(true)
    expect(errors.length).toBeGreaterThan(0)
  })
})

describe('release with a quantity', () => {
  test('gives back part of a block, then the rest, and never more than was taken', async () => {
    const durable = createMemoryCounterStore()
    const sharedStore = createMemoryAdmissionStore()
    const counter = createCounter({ store: durable, flushMs: 0, sharedStore })
    const admission = await counter.admitShared('acct', 'requests', 100, 'hard-request', 50)
    counter.release(admission, 20)
    expect(admission.counted?.quantity).toBe(30)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(sharedStore.value(sharedKey('acct', 'requests'))).toBe(30)
    counter.release(admission, 1_000)
    counter.release(admission)
    expect(admission.counted).toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(sharedStore.value(sharedKey('acct', 'requests'))).toBe(0)
    await counter.flush()
    expect(await durable.read({ owner: 'acct', meter: 'requests', period: month() })).toBe(0)
  })

  test('a block released by another process (a queue worker) from stored data goes back to the shared total', async () => {
    const durable = createMemoryCounterStore()
    const sharedStore = createMemoryAdmissionStore()
    const api = createCounter({ store: durable, flushMs: 0, sharedStore })
    const worker = createCounter({ store: durable, flushMs: 0, sharedStore })
    const admission = await api.admitShared('acct', 'requests', 100, 'hard-request', 40)
    await api.flush()
    // The worker has only what was stored with the job.
    const stored: Pick<Admission, 'meter' | 'accept' | 'counted'> = JSON.parse(JSON.stringify({ meter: admission.meter, accept: admission.accept, counted: admission.counted }))
    worker.release(stored, 15)
    await worker.flush()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(sharedStore.value(sharedKey('acct', 'requests'))).toBe(25)
    expect(await durable.read({ owner: 'acct', meter: 'requests', period: month() })).toBe(25)
  })

  test('without a quantity, a single-unit admission still gives back its one unit', () => {
    const counter = createCounter({ store: createMemoryCounterStore(), flushMs: 0 })
    const admission = counter.admit('acct', 'requests', 5, 'hard-request')
    counter.release(admission, 0)
    expect(counter.usageOf('acct', 'requests')).toBe(1)
    counter.release(admission)
    // Nothing held and nothing known yet from the store reads as null, not zero.
    expect(counter.usageOf('acct', 'requests') ?? 0).toBe(0)
  })
})

test('shared admissions keep namespaced meters separate from namespaced owners', async () => {
  const counter = createCounter({ store: createMemoryCounterStore(), sharedStore: createMemoryAdmissionStore(), flushMs: 0 })
  expect((await counter.admitShared('org', 'app:requests', 2, 'hard-request', 2)).accept).toBe(true)
  expect((await counter.admitShared('org:app', 'requests', 2, 'hard-request', 2)).accept).toBe(true)
})

test('an invalid shared increment result cannot grant a lease or a batch', async () => {
  for (const total of [Number.NaN, 0, 1.5]) {
    const counter = createCounter({
      store: createMemoryCounterStore(),
      sharedStore: { ...createMemoryAdmissionStore(), incrBy: async () => total },
      flushMs: 0,
      onError: () => {},
    })
    for (const units of [1, 3])
      expect((await counter.admitShared('org', 'requests', 10, 'hard-request', units)).accept).toBe(false)
    expect(counter.buffered()).toEqual([])
  }
})

test('concurrent callers can spend more than sixteen leases without false refusals', async () => {
  const counter = createCounter({ store: createMemoryCounterStore(), sharedStore: createMemoryAdmissionStore(), leaseSize: 1, flushMs: 0 })
  const outcomes = await Promise.all(Array.from({ length: 32 }, () => counter.admitShared('org', 'requests', 30, 'hard-request')))
  expect(outcomes.filter(outcome => outcome.accept)).toHaveLength(30)
  expect(counter.usageOf('org', 'requests')).toBe(30)
})

test('refused work does not increase the overage reported on an admission', async () => {
  const counter = createCounter({ store: createMemoryCounterStore(), sharedStore: createMemoryAdmissionStore(), flushMs: 0 })
  counter.admit('org', 'local', 10, 'hard-send', 12)
  expect(counter.admit('org', 'local', 10, 'hard-send', 3)).toMatchObject({ accept: false, used: 12, overage: 2 })
  await counter.admitShared('org', 'shared', 10, 'hard-send', 12)
  for (const units of [1, 3])
    expect(await counter.admitShared('org', 'shared', 10, 'hard-send', units)).toMatchObject({ accept: false, used: 12, overage: 2 })
})
