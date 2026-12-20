/**
 * stacksjs/stacks#3557 (hard-request and overage policies, the 429 helper),
 * #3558 (daily and anchored periods, dual-period recording, daily totals) and
 * #3559 (admission that holds across processes).
 */

import { describe, expect, test } from 'bun:test'
import process from 'node:process'
import { Database } from 'bun:sqlite'
import {
  anchoredPeriod,
  createCounter,
  createMemoryAdmissionStore,
  createMemoryCounterStore,
  dailyTotals,
  dayPeriod,
  evaluate,
  isAnyPeriod,
  nextPeriodStart,
  parseUsageHeader,
  periodOf,
  QuotaExceededError,
  quotaExceededResponse,
  redisAdmissionStore,
  sqlCounterStore,
  usageCountersMigrationSql,
  usageCountersWidenPeriodSql,
} from '../src/meter'

describe('hard-request', () => {
  test('admits the unit that reaches the limit and refuses the one that would pass it', () => {
    expect(evaluate(100, 100, 'hard-request')).toMatchObject({ allowed: true, state: 'over' })
    expect(evaluate(101, 100, 'hard-request')).toMatchObject({ allowed: false, state: 'over', overage: 1 })
    expect(evaluate(80, 100, 'hard-request')).toMatchObject({ allowed: true, state: 'warn' })
  })

  test('through a counter: exactly the limit is admitted', () => {
    const counter = createCounter({ store: createMemoryCounterStore(), flushMs: 0 })
    const admitted = Array.from({ length: 15 }, () => counter.admit('acct', 'requests', 10, 'hard-request').accept).filter(Boolean)
    expect(admitted).toHaveLength(10)
  })
})

describe('overage', () => {
  test('never refuses, and reports the units past the limit', () => {
    expect(evaluate(100, 100, 'overage')).toMatchObject({ allowed: true, state: 'over' })
    expect(evaluate(1_250, 1_000, 'overage')).toMatchObject({ allowed: true, state: 'over', overage: 250 })
    expect(evaluate(500, 1_000, 'overage').overage).toBeUndefined()
  })
})

describe('quotaExceededResponse()', () => {
  test('answers 429 with Retry-After to the next period, X-HQ-Usage and the documented body', async () => {
    const now = new Date('2026-12-31T23:00:00.000Z')
    const response = quotaExceededResponse(new QuotaExceededError({ meter: 'requests', used: 1_000, limit: 1_000, upgradeUrl: 'https://maps.test/billing' }), { now })
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('3600')
    expect(parseUsageHeader(response.headers.get('x-hq-usage'))).toEqual({ meter: 'requests', used: 1_000, limit: 1_000, state: 'over', upgradeUrl: 'https://maps.test/billing' })
    expect(await response.json()).toEqual({
      error: 'quota_exceeded',
      message: 'Usage limit reached for requests: 1000 of 1000.',
      meter: 'requests',
      used: 1_000,
      limit: 1_000,
      period: '2026-12',
      resetAt: '2027-01-01T00:00:00.000Z',
      upgradeUrl: 'https://maps.test/billing',
    })
  })

  test('takes a refused admission and a daily period', async () => {
    const counter = createCounter({ store: createMemoryCounterStore(), flushMs: 0 })
    counter.admit('acct', 'requests', 1, 'hard-request')
    const refused = counter.admit('acct', 'requests', 1, 'hard-request')
    const response = quotaExceededResponse(refused, { period: 'day', now: new Date('2026-12-01T23:59:00.000Z') })
    expect(response.headers.get('retry-after')).toBe('60')
    expect((await response.json() as { period: string }).period).toBe('2026-12-01')
  })
})

describe('periods', () => {
  test('a unit at 23:59:59 and one at 00:00:00 UTC land in different days', () => {
    expect(dayPeriod('2026-12-01T23:59:59.000Z')).toBe('2026-12-01')
    expect(dayPeriod('2026-12-02T00:00:00.000Z')).toBe('2026-12-02')
  })

  test('a time with no zone is UTC, wherever the server is', () => {
    const tz = process.env.TZ
    process.env.TZ = 'America/Los_Angeles'
    try {
      expect(periodOf('2026-12-31 23:30:00')).toBe('2026-12')
      expect(dayPeriod('2026-12-31T23:30:00')).toBe('2026-12-31')
    }
    finally {
      process.env.TZ = tz
    }
  })

  test('periodOf honors explicit timezone offsets when converting to UTC month', () => {
    // 23:30 at UTC-5 is 04:30 UTC the next month (February)
    expect(periodOf('2026-01-31T23:30:00-05:00')).toBe('2026-02')
    // 01:00 at UTC+5 is 20:00 UTC the previous month (January)
    expect(periodOf('2026-02-01T01:00:00+05:00')).toBe('2026-01')
    // Year rollover across UTC-8
    expect(periodOf('2025-12-31T20:00:00-08:00')).toBe('2026-01')
    expect(isAnyPeriod('2026-02')).toBe(true)
    expect(isAnyPeriod('2026-02-15')).toBe(true)
    expect(isAnyPeriod('2026-02@15')).toBe(true)
    expect(isAnyPeriod('not-a-period')).toBe(false)
  })

  test('an anchored period rolls over on its anchor day, and clamps in short months', () => {
    expect(anchoredPeriod('2026-03-14T23:59:59Z', 15)).toBe('2026-02@15')
    expect(anchoredPeriod('2026-03-15T00:00:00Z', 15)).toBe('2026-03@15')
    expect(anchoredPeriod('2026-02-28T12:00:00Z', 31)).toBe('2026-02@28')
    expect(anchoredPeriod('2026-02-27T12:00:00Z', 31)).toBe('2026-01@31')
    expect(nextPeriodStart({ anchorDay: 31 }, new Date('2026-01-31T00:00:00Z'))?.toISOString()).toBe('2026-02-28T00:00:00.000Z')
    expect(nextPeriodStart({ anchorDay: 15 }, new Date('2026-03-20T00:00:00Z'))?.toISOString()).toBe('2026-04-15T00:00:00.000Z')
  })

  test('one record call increments a monthly and a daily counter in the same flush', async () => {
    const store = createMemoryCounterStore()
    const clock = { now: new Date('2026-12-01T12:00:00Z') }
    const counter = createCounter({ store, flushMs: 0, period: ['month', 'day'], now: () => clock.now })
    counter.record('acct', 'requests', 3)
    clock.now = new Date('2026-12-02T08:00:00Z')
    counter.record('acct', 'requests', 2)
    await counter.flush()
    const rows = store.totals().map(row => [row.period, row.delta]).sort()
    expect(rows).toEqual([['2026-12', 5], ['2026-12-01', 3], ['2026-12-02', 2]])
    // Admission still decides against the first period: the month.
    expect(counter.usageOf('acct', 'requests')).toBe(5)

    expect(await dailyTotals(store, 'acct', 'requests', '2026-11-30', '2026-12-03')).toEqual([
      { day: '2026-11-30', used: 0 },
      { day: '2026-12-01', used: 3 },
      { day: '2026-12-02', used: 2 },
      { day: '2026-12-03', used: 0 },
    ])
  })

  test('monthly is still the default', async () => {
    const store = createMemoryCounterStore()
    const counter = createCounter({ store, flushMs: 0, now: () => new Date('2026-12-01T12:00:00Z') })
    counter.record('acct', 'requests')
    await counter.flush()
    expect(store.totals().map(row => row.period)).toEqual(['2026-12'])
  })

  test('the SQL table holds every period shape, and reads a range', async () => {
    const db = new Database(':memory:')
    for (const sql of usageCountersMigrationSql())
      db.run(sql)
    const client = {
      unsafe: async (sql: string, params: unknown[] = []) => {
        const statement = db.query(sql)
        return /^\s*(?:SELECT|INSERT[\s\S]*RETURNING)/i.test(sql) ? statement.all(...params as never[]) : (statement.run(...params as never[]), [])
      },
    }
    const store = sqlCounterStore(client)
    await store.add({ owner: 'a', meter: 'm', period: '2026-12-01', delta: 2 })
    await store.add({ owner: 'a', meter: 'm', period: '2026-12@15', delta: 4 })
    expect(await dailyTotals(store, 'a', 'm', '2026-12-01', '2026-12-02')).toEqual([{ day: '2026-12-01', used: 2 }, { day: '2026-12-02', used: 0 }])
    expect(usageCountersMigrationSql()[0]).toContain('period VARCHAR(16)')
    expect(usageCountersWidenPeriodSql({ dialect: 'postgres' })).toEqual(['ALTER TABLE usage_counters ALTER COLUMN period TYPE VARCHAR(16)'])
    expect(usageCountersWidenPeriodSql()).toEqual([])
  })
})

describe('release', () => {
  test('gives back the unit an admission counted, once, and nothing for a refused one', async () => {
    const durable = createMemoryCounterStore()
    const counter = createCounter({ store: durable, flushMs: 0, period: ['month', 'day'] })
    const first = counter.admit('acct', 'requests', 2, 'hard-request')
    const second = counter.admit('acct', 'requests', 2, 'hard-request')
    const refused = counter.admit('acct', 'requests', 2, 'hard-request')
    expect([first.accept, second.accept, refused.accept]).toEqual([true, true, false])

    counter.release(second)
    counter.release(second)
    counter.release(refused)
    expect(counter.usageOf('acct', 'requests')).toBe(1)
    // The freed unit can be admitted again.
    expect(counter.admit('acct', 'requests', 2, 'hard-request').accept).toBe(true)

    await counter.flush()
    const month = dayPeriod().slice(0, 7)
    expect(await durable.read({ owner: 'acct', meter: 'requests', period: month })).toBe(2)
    expect(await durable.read({ owner: 'acct', meter: 'requests', period: dayPeriod() })).toBe(2)
  })

  test('a unit released after the period rolled over leaves the new period alone', async () => {
    const durable = createMemoryCounterStore()
    let at = new Date('2026-11-30T23:59:59Z')
    const counter = createCounter({ store: durable, flushMs: 0, now: () => at })
    const admission = counter.admit('acct', 'requests', 10, 'hard-request')
    at = new Date('2026-12-01T00:00:01Z')
    counter.release(admission)
    await counter.flush()
    expect(await durable.read({ owner: 'acct', meter: 'requests', period: '2026-11' })).toBe(0)
    expect(await durable.read({ owner: 'acct', meter: 'requests', period: '2026-12' })).toBe(0)
  })

  test('with a shared store, a released unit can be spent by another process', async () => {
    const durable = createMemoryCounterStore()
    const sharedStore = createMemoryAdmissionStore()
    const a = createCounter({ store: durable, flushMs: 0, sharedStore, leaseSize: 1 })
    const b = createCounter({ store: durable, flushMs: 0, sharedStore, leaseSize: 1 })
    const held = await a.admitShared('acct', 'requests', 1, 'hard-request')
    expect(held.accept).toBe(true)
    expect((await b.admitShared('acct', 'requests', 1, 'hard-request')).accept).toBe(false)
    a.release(held)
    // a's lease holds the unit until it flushes it back to the shared total.
    await a.flush()
    expect((await b.admitShared('acct', 'requests', 1, 'hard-request')).accept).toBe(true)
  })

  test('a limit that falls below a held lease stops admitting at the new limit, and hands the excess back', async () => {
    // A plan downgrade, or a temporary quota increase ending: the lease was
    // cut at the old ceiling, and spending it would pass the new one.
    const durable = createMemoryCounterStore()
    const sharedStore = createMemoryAdmissionStore()
    const counter = createCounter({ store: durable, flushMs: 0, sharedStore, leaseSize: 10 })
    for (let i = 0; i < 4; i++)
      expect((await counter.admitShared('acct', 'requests', 8, 'hard-request')).accept).toBe(true)
    const refused = await counter.admitShared('acct', 'requests', 3, 'hard-request')
    expect(refused).toMatchObject({ accept: false, used: 4 })
    // The four spent stay counted; the four leased but unspent went back.
    expect(sharedStore.value('hq:admit:' + dayPeriod().slice(0, 7) + ':acct:requests')).toBe(4)
    // Raised again, it admits up to the new limit and no further.
    const again = []
    for (let i = 0; i < 4; i++)
      again.push((await counter.admitShared('acct', 'requests', 6, 'hard-request')).accept)
    expect(again).toEqual([true, true, false, false])
  })

  test('a unit admitted without the shared store is never given back to it', async () => {
    const durable = createMemoryCounterStore()
    const sharedStore = createMemoryAdmissionStore()
    const counter = createCounter({ store: durable, flushMs: 0, sharedStore })
    // Overage never refuses, so it is decided locally and the shared total is untouched.
    const local = await counter.admitShared('acct', 'requests', 5, 'overage')
    counter.release(local)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(sharedStore.value('hq:admit:' + dayPeriod().slice(0, 7) + ':acct:requests')).toBeUndefined()
    // A hard-capped admission afterwards starts from the true total, not below it.
    for (let i = 0; i < 5; i++)
      expect((await counter.admitShared('acct', 'requests', 5, 'hard-request')).accept).toBe(true)
    expect((await counter.admitShared('acct', 'requests', 5, 'hard-request')).accept).toBe(false)
  })
})

describe('buffered', () => {
  test('lists what is counted and not yet stored, by owner prefix', async () => {
    const durable = createMemoryCounterStore()
    const counter = createCounter({ store: durable, flushMs: 0, period: 'day' })
    counter.record('7:1:10', 'geocode_requests', 2)
    counter.record('7:2:11', 'reverse_requests')
    counter.record('70:1:12', 'geocode_requests')
    const day = dayPeriod()
    expect(counter.buffered('7:').sort((a, b) => a.owner.localeCompare(b.owner))).toEqual([
      { owner: '7:1:10', meter: 'geocode_requests', period: day, delta: 2 },
      { owner: '7:2:11', meter: 'reverse_requests', period: day, delta: 1 },
    ])
    await counter.flush()
    expect(counter.buffered()).toEqual([])
  })
})

describe('reset', () => {
  test('forgets buffered units, known totals and leases', async () => {
    const durable = createMemoryCounterStore()
    const counter = createCounter({ store: durable, flushMs: 0, sharedStore: createMemoryAdmissionStore() })
    counter.record('acct', 'requests', 3)
    await counter.admitShared('acct', 'requests', 2, 'hard-request')
    counter.reset()
    expect(counter.usageOf('acct', 'requests')).toBeNull()
    await counter.flush()
    expect(durable.totals()).toEqual([])
  })
})

describe('shared admission', () => {
  test('four processes sharing a store never admit past the limit together', async () => {
    const durable = createMemoryCounterStore()
    const sharedStore = createMemoryAdmissionStore()
    const limit = 50
    const leaseSize = 7
    const processes = Array.from({ length: 4 }, () => createCounter({ store: durable, flushMs: 0, sharedStore, leaseSize }))
    const attempts = Array.from({ length: 200 }, (_, i) => processes[i % 4]!.admitShared('acct', 'requests', limit, 'hard-request'))
    const results = await Promise.all(attempts)
    const admitted = results.filter(result => result.accept).length
    expect(admitted).toBeLessThanOrEqual(limit + 4 * leaseSize)
    expect(admitted).toBe(limit)
  })

  test('a freshly started process does not re-admit an account already over its limit', async () => {
    const durable = createMemoryCounterStore()
    await durable.add({ owner: 'acct', meter: 'requests', period: dayPeriod().slice(0, 7), delta: 50 })
    const fresh = createCounter({ store: durable, flushMs: 0, sharedStore: createMemoryAdmissionStore(), leaseSize: 5 })
    const result = await fresh.admitShared('acct', 'requests', 50, 'hard-request')
    expect(result.accept).toBe(false)
  })

  test('flush hands unspent leased units back', async () => {
    const sharedStore = createMemoryAdmissionStore()
    const counter = createCounter({ store: createMemoryCounterStore(), flushMs: 0, sharedStore, leaseSize: 10 })
    await counter.admitShared('acct', 'requests', 100, 'hard-request')
    const key = `hq:admit:${dayPeriod().slice(0, 7)}:acct:requests`
    expect(sharedStore.value(key)).toBe(10)
    await counter.flush()
    expect(sharedStore.value(key)).toBe(1)
  })

  test('an unreachable store refuses by default, and falls back to the process view when open', async () => {
    const broken = { incrBy: async () => { throw new Error('down') }, setIfAbsent: async () => { throw new Error('down') } }
    const closed = createCounter({ store: createMemoryCounterStore(), flushMs: 0, sharedStore: broken, onError: () => {} })
    expect((await closed.admitShared('acct', 'requests', 10, 'hard-request')).accept).toBe(false)
    const open = createCounter({ store: createMemoryCounterStore(), flushMs: 0, sharedStore: broken, sharedFailure: 'open', onError: () => {} })
    expect((await open.admitShared('acct', 'requests', 10, 'hard-request')).accept).toBe(true)
  })

  test('without a shared store, admitShared is admit', async () => {
    const counter = createCounter({ store: createMemoryCounterStore(), flushMs: 0 })
    expect((await counter.admitShared('acct', 'requests', 1, 'hard-request')).accept).toBe(true)
    expect((await counter.admitShared('acct', 'requests', 1, 'hard-request')).accept).toBe(false)
  })

  test('admit and admitShared snapshot periods once across a midnight/month rollover', async () => {
    const durable = createMemoryCounterStore()
    let calls = 0
    const counter = createCounter({
      store: durable,
      flushMs: 0,
      period: ['month', 'day'],
      // First call is just before midnight; any subsequent call in the same admit()
      // would see the next month/day if currentPeriods() were called twice!
      now: () => (calls++ === 0 ? new Date('2026-01-31T23:59:59.999Z') : new Date('2026-02-01T00:00:00.001Z')),
    })
    const admission = counter.admit('acct', 'requests', 10, 'hard-request')
    expect(admission.counted?.periods).toEqual(['2026-01', '2026-01-31'])
    counter.release(admission)
    await counter.flush()
    expect(await durable.read({ owner: 'acct', meter: 'requests', period: '2026-01' })).toBe(0)
    expect(await durable.read({ owner: 'acct', meter: 'requests', period: '2026-01-31' })).toBe(0)
    expect(await durable.read({ owner: 'acct', meter: 'requests', period: '2026-02' })).toBe(0)
  })

  test('sharedPrimed prunes expired periods on flush so old periods re-prime cleanly and do not leak', async () => {
    const durable = createMemoryCounterStore()
    const setIfAbsentKeys: string[] = []
    const sharedStore = createMemoryAdmissionStore()
    const spyShared = {
      incrBy: sharedStore.incrBy,
      async setIfAbsent(key: string, value: number, ttlSeconds: number) {
        setIfAbsentKeys.push(key)
        return sharedStore.setIfAbsent(key, value, ttlSeconds)
      },
    }
    let clock = new Date('2026-01-15T12:00:00Z')
    const counter = createCounter({ store: durable, flushMs: 0, sharedStore: spyShared, leaseSize: 1, now: () => clock })
    await counter.admitShared('acct', 'requests', 10, 'hard-request')
    clock = new Date('2026-02-15T12:00:00Z')
    await counter.flush()
    // Moving back to 2026-01 should re-prime because flush pruned ended period keys from sharedPrimed.
    clock = new Date('2026-01-16T12:00:00Z')
    await counter.admitShared('acct', 'requests', 10, 'hard-request')
    expect(setIfAbsentKeys.filter(k => k.includes('2026-01'))).toHaveLength(2)
  })

  test('the Redis store executes atomic EVAL Lua script for increment + TTL and SET NX EX', async () => {
    const sent: Array<{ command: string, args: string[] }> = []
    const values = new Map<string, number>()
    const ttls = new Map<string, number>()
    const client = {
      async send(command: string, args: string[]) {
        sent.push({ command, args })
        if (command === 'EVAL') {
          const [, numKeys, key, delta, ttl] = args
          expect(numKeys).toBe('1')
          const next = (values.get(key!) ?? 0) + Number(delta)
          values.set(key!, next)
          if (!ttls.has(key!))
            ttls.set(key!, Number(ttl))
          return next
        }
        if (command === 'SET') {
          if (values.has(args[0]!))
            return null
          values.set(args[0]!, Number(args[1]))
          ttls.set(args[0]!, Number(args[4]))
          return 'OK'
        }
        return 1
      },
    }
    const store = redisAdmissionStore(client, { prefix: 'maps:' })
    expect(await store.setIfAbsent('k', 5, 60)).toBe(true)
    expect(await store.setIfAbsent('k', 9, 60)).toBe(false)
    expect(await store.incrBy('k', 3, 60)).toBe(8)
    expect(await store.incrBy('fresh', 4, 120)).toBe(4)
    expect(ttls.get('maps:fresh')).toBe(120)
    expect(sent.map(entry => entry.command)).toEqual(['SET', 'SET', 'EVAL', 'EVAL'])
    expect(sent[2]!.args[0]).toContain('INCRBY')
    expect(sent[2]!.args[0]).toContain('TTL')
    expect(sent[2]!.args[0]).toContain('EXPIRE')
  })

  test('the Redis store falls back to INCRBY + TTL + EXPIRE when EVAL is unsupported', async () => {
    const sent: string[] = []
    const values = new Map<string, number>()
    const client = {
      async send(command: string, args: string[]) {
        sent.push([command, ...args].join(' '))
        if (command === 'EVAL')
          throw new Error('ERR unknown command \'EVAL\'')
        if (command === 'INCRBY') {
          const next = (values.get(args[0]!) ?? 0) + Number(args[1])
          values.set(args[0]!, next)
          return next
        }
        if (command === 'TTL')
          return -1
        return 1
      },
    }
    const store = redisAdmissionStore(client, { prefix: 'maps:' })
    expect(await store.incrBy('fresh', 4, 60)).toBe(4)
    expect(sent.slice(1)).toEqual(['INCRBY maps:fresh 4', 'TTL maps:fresh', 'EXPIRE maps:fresh 60'])
  })
})

test('the computed quota reset replaces a pre-existing Retry-After regardless of header case', () => {
  const refusal = new QuotaExceededError({ meter: 'requests', used: 10, limit: 10 })
  const response = quotaExceededResponse(refusal, {
    now: new Date('2028-02-28T23:59:58.500Z'),
    period: { anchorDay: 31 },
    headers: { 'Retry-After': '60', 'X-Trace': 'local' },
  })
  expect(response.headers.get('retry-after')).toBe('2')
  expect(response.headers.get('x-trace')).toBe('local')
})
