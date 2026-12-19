import { describe, expect, test } from 'bun:test'
import {
  CircuitBreaker,
  CircuitBreakerRegistry,
  CircuitOpenError,
  Concurrency,
  createCircuitBreaker,
  flushDeferred,
  throwIf,
  throwUnless,
  withoutDefer,
} from '../src'

describe('throwIf & throwUnless', () => {
  test('throwIf throws when condition is truthy and accepts string, Error, or lazy factory', () => {
    expect(() => throwIf(false, 'should not throw')).not.toThrow()
    expect(() => throwIf(0, 'should not throw')).not.toThrow()
    expect(() => throwIf(null, 'should not throw')).not.toThrow()

    expect(() => throwIf(true, 'boom')).toThrow('boom')

    class CustomError extends Error {
      readonly code = 'E_CUSTOM'
    }
    expect(() => throwIf(1, new CustomError('custom'))).toThrow(CustomError)

    let factoryCalled = false
    throwIf(false, () => {
      factoryCalled = true
      return new CustomError('lazy')
    })
    expect(factoryCalled).toBe(false)

    expect(() => throwIf(true, () => {
      factoryCalled = true
      return new CustomError('lazy')
    })).toThrow('lazy')
    expect(factoryCalled).toBe(true)
  })

  test('throwUnless throws when condition is falsy and narrows TypeScript types', () => {
    const maybeUser: { name: string } | null = { name: 'Ada' }
    throwUnless(maybeUser !== null, 'User required')
    // Type narrowed to non-null object
    expect(maybeUser.name).toBe('Ada')

    expect(() => throwUnless(false, 'must be true')).toThrow('must be true')
    expect(() => throwUnless(undefined, () => new RangeError('missing'))).toThrow(RangeError)
  })
})

describe('Concurrency', () => {
  test('run() executes array and keyed record tasks in async mode with bounded concurrency', async () => {
    let active = 0
    let maxActive = 0

    const makeTask = (val: number, delayMs: number) => async () => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise(resolve => setTimeout(resolve, delayMs))
      active--
      return val * 2
    }

    const arrayResults = await Concurrency.run(
      [makeTask(1, 25), makeTask(2, 10), makeTask(3, 15), makeTask(4, 5)],
      { concurrency: 2 },
    )
    expect(arrayResults).toEqual([2, 4, 6, 8])
    expect(maxActive).toBeLessThanOrEqual(2)
    expect(maxActive).toBe(2)

    const recordResults = await Concurrency.run({
      users: async () => ['Ada', 'Grace'],
      count: async () => 42,
      active: () => true,
    })
    expect(recordResults).toEqual({
      users: ['Ada', 'Grace'],
      count: 42,
      active: true,
    })
  })

  test('run() with sync driver runs tasks strictly sequentially in order', async () => {
    const log: string[] = []
    const res = await Concurrency.run([
      async () => {
        log.push('start-1')
        await new Promise(r => setTimeout(r, 15))
        log.push('end-1')
        return 1
      },
      async () => {
        log.push('start-2')
        log.push('end-2')
        return 2
      },
    ], { driver: 'sync' })

    expect(res).toEqual([1, 2])
    expect(log).toEqual(['start-1', 'end-1', 'start-2', 'end-2'])
  })

  test('run() with worker driver runs pure CPU-bound functions in Bun Worker threads', async () => {
    const results = await Concurrency.run([
      () => {
        let sum = 0
        for (let i = 1; i <= 1000; i++) sum += i
        return sum
      },
      () => 'hello from worker',
    ], { driver: 'worker', concurrency: 2 })

    expect(results).toEqual([500500, 'hello from worker'])

    await expect(
      Concurrency.run([
        () => {
          throw new Error('worker boom')
        },
      ], { driver: 'worker' }),
    ).rejects.toThrow('worker boom')
  })

  test('map() preserves input order with bounded concurrency', async () => {
    let inFlight = 0
    let peak = 0
    const delays = [30, 5, 25, 10, 15]

    const out = await Concurrency.map(delays, async (ms, idx) => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise(r => setTimeout(r, ms))
      inFlight--
      return `${idx}:${ms}`
    }, { concurrency: 2 })

    expect(out).toEqual(['0:30', '1:5', '2:25', '3:10', '4:15'])
    expect(peak).toBe(2)
    expect(await Concurrency.map([], async n => n)).toEqual([])
  })

  test('defer() integrates with defer scope and falls back to background microtask outside scope', async () => {
    flushDeferred()

    // Outside any defer scope: runs asynchronously via microtask
    const outsideEvents: string[] = []
    Concurrency.defer([
      () => { outsideEvents.push('task-1') },
      async () => { outsideEvents.push('task-2') },
    ])
    expect(outsideEvents).toEqual([])
    await new Promise(r => setTimeout(r, 15))
    expect(outsideEvents).toEqual(['task-1', 'task-2'])

    // Inside withoutDefer scope: executes via defer()
    const scopedEvents: string[] = []
    await withoutDefer(async () => {
      Concurrency.defer({
        a: async () => { scopedEvents.push('scoped-a') },
        b: () => { scopedEvents.push('scoped-b') },
      })
    })
    expect(scopedEvents).toEqual(['scoped-a', 'scoped-b'])
  })
})

describe('CircuitBreaker', () => {
  test('transitions Closed -> Open -> Half-Open -> Closed cleanly with deterministic clock', async () => {
    let nowMs = 1000
    const transitions: Array<{ from: string, to: string }> = []

    const breaker = createCircuitBreaker({
      name: 'payments',
      failureThreshold: 3,
      resetTimeoutMs: 5000,
      halfOpenMaxCalls: 2,
      now: () => nowMs,
      onStateChange: e => transitions.push({ from: e.from, to: e.to }),
    })

    expect(breaker.state()).toBe('closed')

    // 2 failures do not open circuit; a success resets consecutive failures
    await expect(breaker.execute(() => Promise.reject(new Error('fail-1')))).rejects.toThrow('fail-1')
    await expect(breaker.execute(() => Promise.reject(new Error('fail-2')))).rejects.toThrow('fail-2')
    expect(breaker.state()).toBe('closed')
    expect(await breaker.execute(() => 'ok')).toBe('ok')
    expect(breaker.metrics().consecutiveFailures).toBe(0)

    // 3 consecutive failures trip circuit open
    for (let i = 0; i < 3; i++) {
      await expect(breaker.execute(() => Promise.reject(new Error(`trip-${i}`)))).rejects.toThrow()
    }
    expect(breaker.state()).toBe('open')

    // Calls while open fail fast with CircuitOpenError (or use fallback)
    await expect(breaker.execute(() => 'unreachable')).rejects.toBeInstanceOf(CircuitOpenError)
    const fallbackVal = await breaker.execute(() => 'unreachable', () => 'cached-fallback')
    expect(fallbackVal).toBe('cached-fallback')
    expect(breaker.metrics().rejected).toBe(2)

    // Advance clock past resetTimeoutMs -> transitions to half-open
    nowMs += 5000
    expect(breaker.state()).toBe('half-open')

    // 1st probe succeeds (still half-open because halfOpenMaxCalls = 2)
    expect(await breaker.execute(() => 'probe-1')).toBe('probe-1')
    expect(breaker.state()).toBe('half-open')

    // 2nd probe succeeds -> transitions back to closed
    expect(await breaker.execute(() => 'probe-2')).toBe('probe-2')
    expect(breaker.state()).toBe('closed')

    expect(transitions).toEqual([
      { from: 'closed', to: 'open' },
      { from: 'open', to: 'half-open' },
      { from: 'half-open', to: 'closed' },
    ])
  })

  test('re-opens immediately if a half-open probe fails', async () => {
    let nowMs = 1000
    const breaker = createCircuitBreaker({
      name: 'shipping',
      failureThreshold: 1,
      resetTimeoutMs: 2000,
      now: () => nowMs,
    })

    await expect(breaker.execute(() => Promise.reject(new Error('down')))).rejects.toThrow('down')
    expect(breaker.state()).toBe('open')

    nowMs += 2000
    expect(breaker.state()).toBe('half-open')

    await expect(breaker.execute(() => Promise.reject(new Error('still down')))).rejects.toThrow('still down')
    expect(breaker.state()).toBe('open')
    expect(breaker.metrics().nextAttemptAt).toBe(5000)
  })

  test('respects slidingWindowMs, isFailure predicate, forceOpen, forceClose, and reset', async () => {
    let nowMs = 1000
    const breaker = createCircuitBreaker({
      name: 'search',
      failureThreshold: 2,
      slidingWindowMs: 1000,
      resetTimeoutMs: 3000,
      isFailure: err => !(err instanceof Error && err.message === '404'),
      now: () => nowMs,
    })

    // Non-failure errors (404) do not trip breaker
    await expect(breaker.execute(() => Promise.reject(new Error('404')))).rejects.toThrow('404')
    await expect(breaker.execute(() => Promise.reject(new Error('404')))).rejects.toThrow('404')
    expect(breaker.state()).toBe('closed')
    expect(breaker.metrics().failures).toBe(0)

    // Failure 1 at t=1000, then advance past window -> failure 2 at t=2500 does not trip
    await expect(breaker.execute(() => Promise.reject(new Error('500')))).rejects.toThrow('500')
    nowMs += 1500
    await expect(breaker.execute(() => Promise.reject(new Error('500')))).rejects.toThrow('500')
    expect(breaker.state()).toBe('closed')

    // Another failure within window trips open
    nowMs += 200
    await expect(breaker.execute(() => Promise.reject(new Error('500')))).rejects.toThrow('500')
    expect(breaker.state()).toBe('open')

    // forceClose & forceOpen & reset
    breaker.forceClose()
    expect(breaker.state()).toBe('closed')
    breaker.forceOpen()
    nowMs += 999999
    expect(breaker.state()).toBe('open') // stays open when forced
    breaker.reset()
    expect(breaker.state()).toBe('closed')
    expect(breaker.metrics().totalCalls).toBe(0)
  })

  test('CircuitBreakerRegistry and CircuitBreaker.for() manage named breakers', async () => {
    CircuitBreaker.clear()
    const a1 = CircuitBreaker.for('stripe', { failureThreshold: 2 })
    const a2 = CircuitBreaker.for('stripe')
    expect(a1).toBe(a2)

    await a1.execute(() => 'charged')
    expect(CircuitBreaker.registry.names()).toContain('stripe')
    expect(CircuitBreaker.registry.allMetrics().stripe?.successes).toBe(1)

    const customReg = new CircuitBreakerRegistry()
    const b = customReg.for('redis')
    expect(customReg.has('redis')).toBe(true)
    expect(b.metrics().name).toBe('redis')
    customReg.clear()
    expect(customReg.has('redis')).toBe(false)

    CircuitBreaker.clear()
  })
})

test('state observers cannot replace a failed call or trigger fallback for a successful probe', async () => {
  const breaker = createCircuitBreaker({
    failureThreshold: 1,
    resetTimeoutMs: 0,
    onStateChange() { throw new Error('telemetry failed') },
  })
  await expect(breaker.execute(() => { throw new Error('offline') })).rejects.toThrow('offline')
  expect(await breaker.execute(() => 'paid', () => 'retry')).toBe('paid')
  expect(breaker.state()).toBe('closed')
})

test('worker exit without a result rejects the task', async () => {
  await expect(Concurrency.driver('worker').run([() => process.exit(0)])).rejects.toThrow(/exited/)
})

test('the sync driver maps items sequentially even with spare concurrency', async () => {
  const events: number[] = []
  const result = await Concurrency.driver('sync').map([1, 2], async (item) => {
    events.push(item)
    await Promise.resolve()
    events.push(-item)
    return item * 2
  }, { concurrency: 2 })
  expect(events).toEqual([1, -1, 2, -2])
  expect(result).toEqual([2, 4])
})

test('withoutDefer waits for nested inline work even when the scope rejects', async () => {
  const events: string[] = []
  const run = async (fail: boolean) => withoutDefer(async () => {
    Concurrency.defer(async () => {
      await Promise.resolve()
      await Promise.resolve()
      Concurrency.defer(async () => {
        await Bun.sleep(5)
        events.push('done')
      })
    })
    if (fail) throw new Error('scope rejected')
  })
  await run(false)
  expect(events).toEqual(['done'])
  await expect(run(true)).rejects.toThrow('scope rejected')
  expect(events).toEqual(['done', 'done'])
})
