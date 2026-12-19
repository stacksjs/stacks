import { describe, expect, spyOn, test } from 'bun:test'
import { createEmitter, deferEvents, scope } from '../src'

interface DeepEvents {
  'alpha': { n: number }
  'beta': { label: string }
  'order:created': { id: number }
  'order:cancelled': { id: number }
  'user:updated': { id: number }
  'signal': undefined
}

describe('@stacksjs/events deep edge cases', () => {
  test('off() deletes empty listener buckets from emitter.all with zero leaked keys (on, once, duplicate registrations, wildcard)', () => {
    const bus = createEmitter<DeepEvents>()
    const h1 = () => {}
    const h2 = () => {}

    // Duplicate registration of same handler removed completely and bucket deleted
    bus.on('alpha', h1)
    bus.on('alpha', h1)
    expect(bus.listenerCount('alpha')).toBe(2)
    bus.off('alpha', h1)
    expect(bus.listenerCount('alpha')).toBe(0)
    expect(bus.all.has('alpha')).toBe(false)

    // Removing one of two leaves bucket intact; removing second deletes bucket
    bus.on('alpha', h1)
    bus.on('alpha', h2)
    bus.off('alpha', h1)
    expect(bus.all.has('alpha')).toBe(true)
    expect(bus.listenerCount('alpha')).toBe(1)
    bus.off('alpha', h2)
    expect(bus.all.has('alpha')).toBe(false)

    // once() firing cleans up its empty bucket automatically
    bus.once('beta', () => {})
    expect(bus.all.has('beta')).toBe(true)
    bus.emit('beta', { label: 'go' })
    expect(bus.all.has('beta')).toBe(false)

    // Wildcard '*' and glob pattern buckets also clean up on off()
    const wc = () => {}
    const pat = () => {}
    bus.on('*', wc)
    bus.on('order:*', pat)
    bus.off('*', wc)
    bus.off('order:*', pat)
    expect(bus.all.size).toBe(0)

    // off(type) without handler deletes entire bucket; off on unknown type is a safe no-op
    bus.on('alpha', h1)
    bus.on('alpha', h2)
    bus.off('alpha')
    expect(bus.all.has('alpha')).toBe(false)
    expect(() => bus.off('alpha', h1)).not.toThrow()
  })

  test('once() executes strictly once under deep recursive re-emit across emit, emitAsync, emitAndCollect, and wildcard *', async () => {
    const bus = createEmitter<DeepEvents>()
    let syncCalls = 0
    bus.once('alpha', (evt) => {
      syncCalls++
      if (evt.n < 5)
        bus.emit('alpha', { n: evt.n + 1 })
    })
    bus.emit('alpha', { n: 1 })
    expect(syncCalls).toBe(1)
    expect(bus.all.has('alpha')).toBe(false)

    // Wildcard once() under recursive emit of a different event
    let wildcardCalls = 0
    bus.once('*', (type) => {
      wildcardCalls++
      if (type === 'alpha')
        bus.emit('beta', { label: 'nested' })
    })
    bus.emit('alpha', { n: 99 })
    expect(wildcardCalls).toBe(1)
    expect(bus.all.has('*')).toBe(false)

    // Async recursive re-emit via emitAsync
    let asyncCalls = 0
    bus.once('order:created', async (evt) => {
      asyncCalls++
      await bus.emitAsync('order:created', { id: evt.id + 1 })
      return 'once-result'
    })
    const results = await bus.emitAsync('order:created', { id: 1 })
    expect(asyncCalls).toBe(1)
    expect(results).toEqual(['once-result'])
    expect(bus.all.has('order:created')).toBe(false)

    // emitAndCollectInPlace with once()
    let inPlaceCalls = 0
    bus.once('order:cancelled', () => {
      inPlaceCalls++
      bus.emitAndCollectInPlace('order:cancelled', { id: 2 })
      return false
    })
    const outcomes = bus.emitAndCollectInPlace('order:cancelled', { id: 1 })
    expect(Array.isArray(outcomes)).toBe(true)
    expect(inPlaceCalls).toBe(1)
    expect(outcomes).toEqual([{ ok: true, value: false }])
  })

  test('wildcards and globs run in exact -> pattern -> * order, never double-fire on exact match, and support priority', async () => {
    const bus = createEmitter<DeepEvents>()
    const trace: string[] = []

    bus.on('order:created', () => { trace.push('exact-low') }, { priority: 1 })
    bus.on('order:created', () => { trace.push('exact-high') }, { priority: 10 })
    bus.on('order:*', (type) => { trace.push(`glob-prefix:${String(type)}`) }, { priority: 5 })
    bus.on('*:created', (type) => { trace.push(`glob-suffix:${String(type)}`) })
    bus.on('*', (type) => { trace.push(`star-low:${String(type)}`) }, { priority: 0 })
    bus.on('*', (type) => { trace.push(`star-high:${String(type)}`) }, { priority: 20 })

    bus.emit('order:created', { id: 7 })
    expect(trace).toEqual([
      'exact-high',
      'exact-low',
      'glob-prefix:order:created',
      'glob-suffix:order:created',
      'star-high:order:created',
      'star-low:order:created',
    ])

    // Same ordering under emitAndCollect
    trace.length = 0
    const collected = await bus.emitAndCollect('order:created', { id: 8 })
    expect(collected).toHaveLength(6)
    expect(trace).toEqual([
      'exact-high',
      'exact-low',
      'glob-prefix:order:created',
      'glob-suffix:order:created',
      'star-high:order:created',
      'star-low:order:created',
    ])
  })

  test('removing a later sibling or adding a new listener during dispatch does not mutate the active snapshot', async () => {
    const bus = createEmitter<DeepEvents>()
    const seen: string[] = []

    const lateAdded = () => { seen.push('late-added') }
    const h2 = () => { seen.push('h2') }
    const h1 = () => {
      seen.push('h1')
      bus.off('alpha', h2)
      bus.on('alpha', lateAdded)
    }

    bus.on('alpha', h1)
    bus.on('alpha', h2)

    // First emit: snapshot has [h1, h2] -> h2 STILL runs, lateAdded does NOT run yet
    bus.emit('alpha', { n: 1 })
    expect(seen).toEqual(['h1', 'h2'])

    // Second emit: snapshot has [h1, lateAdded] -> h2 is gone, lateAdded runs
    seen.length = 0
    bus.emit('alpha', { n: 2 })
    expect(seen).toEqual(['h1', 'late-added'])

    // Removing all listeners inside an exact handler during emitAsync leaves remaining exact snapshot intact
    const asyncBus = createEmitter<DeepEvents>()
    const asyncSeen: string[] = []
    asyncBus.on('beta', async () => {
      asyncSeen.push('first')
      asyncBus.removeAllListeners('beta')
    })
    asyncBus.on('beta', async () => {
      asyncSeen.push('second')
    })
    await asyncBus.emitAsync('beta', { label: 'go' })
    expect(asyncSeen).toEqual(['first', 'second'])
    expect(asyncBus.listenerCount('beta')).toBe(0)
  })

  test('error isolation: sync throws, non-Error throws, and async rejections never block sibling, pattern, or wildcard listeners', async () => {
    const errSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const bus = createEmitter<DeepEvents>()
      const ran: string[] = []

      bus.on('order:created', () => {
        ran.push('sync-throw')
        throw new Error('sync fail')
      })
      bus.on('order:created', () => {
        ran.push('string-throw')
        // eslint-disable-next-line no-throw-literal
        throw 'bare-string-error'
      })
      bus.on('order:created', async () => {
        ran.push('async-reject')
        throw new Error('async fail')
      })
      bus.on('order:created', () => {
        ran.push('survivor')
        return false
      })
      bus.on('order:*', () => {
        ran.push('pattern-survivor')
      })
      bus.on('*', () => {
        ran.push('wildcard-survivor')
      })

      // Fire-and-forget emit isolates every failure
      bus.emit('order:created', { id: 1 })
      await Bun.sleep(10)
      expect(ran).toEqual([
        'sync-throw',
        'string-throw',
        'async-reject',
        'survivor',
        'pattern-survivor',
        'wildcard-survivor',
      ])

      // emitAndCollect captures every failure as { ok: false, error: Error } including non-Error throws
      ran.length = 0
      const outcomes = await bus.emitAndCollect('order:created', { id: 2 })
      expect(outcomes).toHaveLength(6)
      expect(outcomes[0]?.ok).toBe(false)
      expect(!outcomes[0]!.ok && outcomes[0]!.error.message).toBe('sync fail')
      expect(outcomes[1]?.ok).toBe(false)
      expect(!outcomes[1]!.ok && outcomes[1]!.error.message).toBe('bare-string-error')
      expect(outcomes[2]?.ok).toBe(false)
      expect(!outcomes[2]!.ok && outcomes[2]!.error.message).toBe('async fail')
      expect(outcomes[3]).toEqual({ ok: true, value: false })
      expect(outcomes[4]).toEqual({ ok: true, value: undefined })
      expect(outcomes[5]).toEqual({ ok: true, value: undefined })

      // emitAndCollectInPlace switches to a Promise on first async handler and preserves all outcomes
      const mixed = bus.emitAndCollectInPlace('order:created', { id: 3 })
      expect(mixed).toBeInstanceOf(Promise)
      const resolved = await mixed
      expect(resolved).toHaveLength(6)
      expect(resolved.filter(o => !o.ok)).toHaveLength(3)
      expect(resolved.filter(o => o.ok)).toHaveLength(3)
    }
    finally {
      errSpy.mockRestore()
    }
  })

  test('defer() and nested deferEvents() flush in FIFO order on resolve, discard on throw, and respect selective filters', async () => {
    const bus = createEmitter<DeepEvents>()
    const delivered: string[] = []

    bus.on('alpha', e => { delivered.push(`alpha:${e.n}`) })
    bus.on('beta', e => { delivered.push(`beta:${e.label}`) })

    // Selective defer: only 'alpha' is buffered; 'beta' dispatches immediately
    const ret = await bus.defer(async () => {
      bus.emit('alpha', { n: 1 })
      bus.emit('beta', { label: 'immediate' })
      expect(delivered).toEqual(['beta:immediate'])
      bus.emit('alpha', { n: 2 })
      return 'ok'
    }, ['alpha'])
    expect(ret).toBe('ok')
    expect(delivered).toEqual(['beta:immediate', 'alpha:1', 'alpha:2'])

    // Throwing inside defer discards all buffered events
    delivered.length = 0
    await expect(bus.defer(async () => {
      bus.emit('alpha', { n: 10 })
      bus.emit('beta', { label: 'discarded' })
      throw new Error('tx rollback')
    })).rejects.toThrow('tx rollback')
    expect(delivered).toEqual([])

    // Nested deferEvents promotes inner buffered events into outer frame until outer resolves
    delivered.length = 0
    await deferEvents(async () => {
      await deferEvents(async () => {
        bus.emit('alpha', { n: 100 })
      })
      // Still deferred because outer scope has not resolved yet!
      expect(delivered).toEqual([])
      bus.emit('alpha', { n: 200 })
    })
    expect(delivered).toEqual(['alpha:100', 'alpha:200'])

    // Undefined payload signal events are never dropped
    let signalFired = 0
    bus.on('signal', () => { signalFired++ })
    bus.emit('signal')
    expect(signalFired).toBe(1)

    // Scoped emitter isolates two tenants sharing one underlying bus
    const tenantA = scope(bus, 'tenant:a')
    const tenantB = scope(bus, 'tenant:b')
    const tenantLog: string[] = []
    tenantA.on('ping', v => { tenantLog.push(`a:${String(v)}`) })
    tenantB.on('ping', v => { tenantLog.push(`b:${String(v)}`) })
    tenantA.emit('ping', 1)
    tenantB.emit('ping', 2)
    expect(tenantLog).toEqual(['a:1', 'b:2'])
  })
})

describe('deferred scope lifetime', () => {
  for (const abort of [false, true]) {
    test(`detached tasks can emit after a scope ${abort ? 'rejects' : 'resolves'}`, async () => {
      const bus = createEmitter<{ step: number }>()
      const seen: number[] = []
      const gate = Promise.withResolvers<void>()
      let detached: Promise<void> | undefined
      bus.on('step', n => { seen.push(n) })
      const scopeResult = bus.defer(() => {
        bus.emit('step', 1)
        detached = gate.promise.then(() => bus.emit('step', 2))
        if (abort) throw new Error('aborted')
      })
      if (abort) await expect(scopeResult).rejects.toThrow('aborted')
      else await scopeResult
      gate.resolve()
      await detached
      expect(seen).toEqual(abort ? [2] : [1, 2])
    })
  }
})

test('a selective nested defer keeps the parent queue in emission order', async () => {
  const bus = createEmitter<{ a: number, b: number }>()
  const seen: unknown[] = []
  bus.on('*', (name, n) => { seen.push([name, n]) })
  await deferEvents(async () => {
    bus.emit('a', 1)
    await bus.defer(async () => {
      bus.emit('a', 2)
      await bus.emitAsync('b', 3)
      bus.emit('a', 4)
    }, ['a'])
    expect(seen).toEqual([])
  })
  expect(seen).toEqual([['a', 1], ['a', 2], ['b', 3], ['a', 4]])
})

test('thenable listener results are awaited even when they expose no catch method', async () => {
  const bus = createEmitter<{ save: undefined }>()
  const veto = Promise.resolve(false as const)
  const thenable = { then: veto.then.bind(veto) }
  bus.on('save', () => thenable as Promise<false>)
  expect(await bus.emitAsync('save', undefined)).toEqual([false])
  expect(await bus.emitAndCollect('save', undefined)).toEqual([{ ok: true, value: false }])
  expect(await bus.emitAndCollectInPlace('save', undefined)).toEqual([{ ok: true, value: false }])
})

test('fire-and-forget reports rejected thenables from pattern listeners', async () => {
  const errors = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const bus = createEmitter<{ 'order:new': number }>()
    const failure = new Error('listener failed')
    bus.on('order:*', () => ({
      then(resolve: unknown, reject: (err: Error) => void) { reject(failure) },
    } as unknown as Promise<void>))
    bus.emit('order:new', 1)
    await Bun.sleep(0)
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('order:new'), failure)
  }
  finally {
    errors.mockRestore()
  }
})

test('unprintable rejection reasons cannot prevent collecting sibling outcomes', async () => {
  const bus = createEmitter<{ ready: undefined }>()
  const reason = Object.create(null)
  bus.on('ready', () => Promise.reject(reason))
  bus.on('ready', () => false)
  for (const mode of ['emitAndCollect', 'emitAndCollectInPlace'] as const) {
    const outcomes = await bus[mode]('ready', undefined)
    expect(outcomes).toEqual([{ ok: false, error: expect.any(Error) }, { ok: true, value: false }])
    if (!outcomes[0]!.ok) expect(outcomes[0]!.error.cause).toBe(reason)
  }
})

for (const mode of ['emit', 'emitAsync', 'emitAndCollect', 'emitAndCollectInPlace'] as const) {
  test(`${mode} passes name and payload once when emitting a wildcard or glob key`, async () => {
    const bus = createEmitter<Record<string, number>>()
    const seen: unknown[] = []
    bus.on('order:*', (name, value) => { seen.push(['glob', name, value]) })
    bus.on('*', (name, value) => { seen.push(['all', name, value]) })
    await bus[mode]('*', 1)
    await bus[mode]('order:*', 2)
    expect(seen).toEqual([['all', '*', 1], ['glob', 'order:*', 2], ['all', 'order:*', 2]])
  })
}
