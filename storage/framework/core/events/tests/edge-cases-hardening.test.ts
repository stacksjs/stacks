import { describe, expect, test } from 'bun:test'
import {
  createEmitter,
  deferEvents,
  defineListener,
  dispatch,
  registerListener,
  scope,
} from '../src'

interface HardeningEvents {
  'order:created': { id: number }
  'order:updated': { id: number }
  'cart+promo:applied': { code: string }
  'report[2026]:ready': { path: string }
  [key: symbol]: { tag: string }
}

describe('@stacksjs/events hardening edge cases', () => {
  test('registerListener forwards actual payload and fired event name for wildcard * and glob patterns', () => {
    const received: Array<{ payload: unknown, eventName: unknown }> = []
    const unsubGlob = registerListener(defineListener({
      listensTo: 'user:*',
      handle: (payload, eventName) => {
        received.push({ payload, eventName })
      },
    }))
    const unsubStar = registerListener(defineListener({
      listensTo: '*',
      handle: (payload, eventName) => {
        received.push({ payload, eventName })
      },
    }))

    try {
      const payload = { id: 42, email: 'alice@example.com' }
      dispatch('user:registered', payload)
      expect(received).toEqual([
        { payload, eventName: 'user:registered' },
        { payload, eventName: 'user:registered' },
      ])
    }
    finally {
      unsubGlob()
      unsubStar()
    }

    // After unsubscribe, neither listener fires
    received.length = 0
    dispatch('user:registered', { id: 43, email: 'bob@example.com' })
    expect(received).toEqual([])
  })

  test('Symbol events never match string glob patterns and Symbol keys containing * are exact-only', () => {
    const bus = createEmitter<HardeningEvents>()
    const symA = Symbol('order:created')
    const symStar = Symbol('order:*')
    const hits: string[] = []

    bus.on('*order*', () => { hits.push('string-glob') })
    bus.on(symA, () => { hits.push('symA') })
    bus.on(symStar, () => { hits.push('symStar') })
    bus.on('*', (type) => { hits.push(`wildcard:${String(type)}`) })

    // Emitting symA must fire symA and '*', NOT '*order*' and NOT symStar
    bus.emit(symA, { tag: 'a' })
    expect(hits).toEqual(['symA', 'wildcard:Symbol(order:created)'])

    // Emitting string 'order:created' must fire '*order*' and '*', NOT symStar
    hits.length = 0
    bus.emit('order:created', { id: 1 })
    expect(hits).toEqual(['string-glob', 'wildcard:order:created'])
  })

  test('adding or removing pattern/wildcard listeners mid-dispatch never mutates the in-flight snapshot across emit, emitAsync, emitAndCollect', async () => {
    for (const mode of ['emit', 'emitAsync', 'emitAndCollect'] as const) {
      const bus = createEmitter<HardeningEvents>()
      const ran: string[] = []

      const existingWildcard = () => { ran.push('existing-wildcard') }
      const latePattern = () => { ran.push('late-pattern') }
      const lateWildcard = () => { ran.push('late-wildcard') }

      bus.on('order:created', () => {
        ran.push('exact')
        bus.on('order:*', latePattern)
        bus.on('*', lateWildcard)
        bus.off('*', existingWildcard)
      })
      bus.on('order:*', () => {
        ran.push('existing-pattern')
        bus.on('o*', () => { ran.push('late-pattern-2') })
      })
      bus.on('*', existingWildcard)

      if (mode === 'emit')
        bus.emit('order:created', { id: 1 })
      else if (mode === 'emitAsync')
        await bus.emitAsync('order:created', { id: 1 })
      else
        await bus.emitAndCollect('order:created', { id: 1 })

      // Snapshot taken before any handler ran: existing-wildcard runs, late additions do not
      expect(ran).toEqual(['exact', 'existing-pattern', 'existing-wildcard'])
    }
  })

  test('glob patterns escape regex metacharacters safely (+, [, (, ?, $)', () => {
    const bus = createEmitter<HardeningEvents>()
    const hits: string[] = []

    bus.on('cart+promo:*', (type) => { hits.push(`promo:${String(type)}`) })
    bus.on('report[2026]:*', (type) => { hits.push(`report:${String(type)}`) })

    bus.emit('cart+promo:applied', { code: 'SAVE10' })
    bus.emit('report[2026]:ready', { path: '/tmp/r.pdf' })
    expect(hits).toEqual([
      'promo:cart+promo:applied',
      'report:report[2026]:ready',
    ])
  })

  test('once() can be cancelled via off() using the original handler reference before firing', () => {
    const bus = createEmitter<HardeningEvents>()
    let calls = 0
    const handler = () => { calls++ }

    bus.once('order:created', handler)
    expect(bus.listenerCount('order:created')).toBe(1)

    bus.off('order:created', handler)
    expect(bus.listenerCount('order:created')).toBe(0)
    expect(bus.all.has('order:created')).toBe(false)

    bus.emit('order:created', { id: 99 })
    expect(calls).toBe(0)
  })

  test('per-bucket priority isolation, negative priorities, and non-finite priority fallback to 0', () => {
    const bus = createEmitter<HardeningEvents>()
    const order: string[] = []
    const shared = () => { order.push('shared') }

    // Same handler registered with different priorities on two events
    bus.on('order:created', () => { order.push('normal') })
    bus.on('order:created', shared, { priority: 10 })
    bus.on('order:created', () => { order.push('low') }, { priority: -5 })
    bus.on('order:created', () => { order.push('nan') }, { priority: Number.NaN })
    bus.on('order:created', () => { order.push('inf') }, { priority: Number.POSITIVE_INFINITY })

    bus.on('order:updated', () => { order.push('upd-normal') })
    bus.on('order:updated', shared, { priority: -10 })

    bus.emit('order:created', { id: 1 })
    // shared (10) first, then priority-0 group in insertion order (normal, nan, inf), then low (-5)
    expect(order).toEqual(['shared', 'normal', 'nan', 'inf', 'low'])

    order.length = 0
    bus.emit('order:updated', { id: 1 })
    expect(order).toEqual(['upd-normal', 'shared'])
  })

  test('deferEvents isolates concurrent async scopes and flushes emitAsync/emitAndCollect/emitAndCollectInPlace', async () => {
    const bus = createEmitter<HardeningEvents>()
    const delivered: string[] = []
    bus.on('order:created', async (e) => {
      await Bun.sleep(2)
      delivered.push(`created:${e.id}`)
    })
    bus.on('order:updated', (e) => {
      delivered.push(`updated:${e.id}`)
    })

    // Run two concurrent defer scopes; scope A throws (discarded), scope B succeeds (flushed)
    const [resA, resB] = await Promise.allSettled([
      deferEvents(async () => {
        bus.emit('order:updated', { id: 999 })
        await Bun.sleep(15)
        throw new Error('rollback A')
      }),
      deferEvents(async () => {
        await bus.emitAsync('order:created', { id: 1 })
        await bus.emitAndCollect('order:created', { id: 2 })
        bus.emitAndCollectInPlace('order:updated', { id: 3 })
        await Bun.sleep(5)
        expect(delivered).toEqual([])
        return 'committed'
      }),
    ])

    expect(resA.status).toBe('rejected')
    expect(resB).toEqual({ status: 'fulfilled', value: 'committed' })
    expect(delivered).toEqual(['created:1', 'created:2', 'updated:3'])

    // Scoped emitter supports off(), once(), emitAsync(), emitAndCollect(), listenerCount()
    const scoped = scope(bus, 'tenant1')
    const seen: unknown[] = []
    const h = (v: unknown) => { seen.push(v); return 'ok' }
    scoped.once('ping', h)
    expect(scoped.listenerCount('ping')).toBe(1)
    const out = await scoped.emitAndCollect('ping', { x: 1 })
    expect(out).toEqual([{ ok: true, value: 'ok' }])
    expect(scoped.listenerCount('ping')).toBe(0)
  })
})
