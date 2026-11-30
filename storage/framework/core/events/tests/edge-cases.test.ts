import { describe, expect, test } from 'bun:test'
import { createEmitter, scope } from '../src'

interface EdgeEvents {
  'user:created': { id: number, email: string }
  'user:deleted': { id: number }
  'order:saving': { total: number }
  'cart+promo:applied': { code: string }
  '__proto__': { trap: boolean }
  'constructor': { trap: boolean }
  'toString': { trap: boolean }
}

describe('@stacksjs/events adversarial edge cases', () => {
  test('once() fires exactly once even under re-entrant dispatch and supports off() by original reference', () => {
    const bus = createEmitter<EdgeEvents>()
    let calls = 0

    bus.once('user:created', () => {
      calls++
      if (calls === 1)
        bus.emit('user:created', { id: 2, email: 'reentrant@example.com' })
    })

    bus.emit('user:created', { id: 1, email: 'first@example.com' })
    expect(calls).toBe(1)

    let cancelledCalls = 0
    const handler = (): void => { cancelledCalls++ }
    bus.once('user:deleted', handler)
    bus.off('user:deleted', handler)
    bus.emit('user:deleted', { id: 99 })
    expect(cancelledCalls).toBe(0)
  })

  test('unsubscribing self or a sibling during emit does not skip remaining handlers', () => {
    const bus = createEmitter<EdgeEvents>()
    const order: string[] = []

    const h1 = (): void => {
      order.push('h1')
      bus.off('user:deleted', h1)
    }
    const h2 = (): void => { order.push('h2') }
    const h3 = (): void => { order.push('h3') }

    bus.on('user:deleted', h1)
    bus.on('user:deleted', h2)
    bus.on('user:deleted', h3)

    bus.emit('user:deleted', { id: 10 })
    bus.emit('user:deleted', { id: 11 })

    expect(order).toEqual(['h1', 'h2', 'h3', 'h2', 'h3'])
  })

  test('priority ordering is descending, stable on ties, and ignores NaN/Infinity priorities', () => {
    const bus = createEmitter<EdgeEvents>()
    const order: string[] = []

    bus.on('user:deleted', () => { order.push('default-1') })
    bus.on('user:deleted', () => { order.push('low') }, { priority: -10 })
    bus.on('user:deleted', () => { order.push('high') }, { priority: 100 })
    bus.on('user:deleted', () => { order.push('nan') }, { priority: Number.NaN })
    bus.on('user:deleted', () => { order.push('inf') }, { priority: Number.POSITIVE_INFINITY })
    bus.on('user:deleted', () => { order.push('default-2') })

    bus.emit('user:deleted', { id: 1 })
    expect(order).toEqual(['high', 'default-1', 'nan', 'inf', 'default-2', 'low'])
  })

  test('emitAsync, emitAndCollect, and emitAndCollectInPlace handle cancellation and handler errors', async () => {
    const bus = createEmitter<EdgeEvents>()
    bus.on('order:saving', async ({ total }) => {
      await Bun.sleep(5)
      if (total < 0)
        return false
    })

    const results = await bus.emitAsync('order:saving', { total: -5 })
    expect(results).toContain(false)

    const failingBus = createEmitter<EdgeEvents>()
    failingBus.on('user:created', () => {
      throw new Error('sync boom')
    })
    failingBus.on('user:created', async () => {
      await Bun.sleep(2)
      throw new Error('async boom')
    })
    failingBus.on('user:created', () => false)

    const collected = await failingBus.emitAndCollect('user:created', { id: 1, email: 'a@b.c' })
    expect(collected).toHaveLength(3)
    expect(collected[0]).toMatchObject({ ok: false })
    expect(collected[1]).toMatchObject({ ok: false })
    expect(collected[2]).toEqual({ ok: true, value: false })

    // Synchronous handlers stay synchronous under emitAndCollectInPlace
    const syncBus = createEmitter<EdgeEvents>()
    syncBus.on('order:saving', () => false)
    const inPlace = syncBus.emitAndCollectInPlace('order:saving', { total: 1 })
    expect(Array.isArray(inPlace)).toBe(true)
    if (Array.isArray(inPlace))
      expect(inPlace).toEqual([{ ok: true, value: false }])
  })

  test('prototype-named event keys (__proto__, constructor, toString) work safely without pollution', () => {
    const bus = createEmitter<EdgeEvents>()
    const seen: string[] = []

    bus.on('__proto__', () => { seen.push('__proto__') })
    bus.on('constructor', () => { seen.push('constructor') })
    bus.on('toString', () => { seen.push('toString') })

    bus.emit('__proto__', { trap: true })
    bus.emit('constructor', { trap: true })
    bus.emit('toString', { trap: true })

    expect(seen).toEqual(['__proto__', 'constructor', 'toString'])
    expect(({} as Record<string, unknown>).trap).toBeUndefined()
  })

  test('glob patterns escape regex metacharacters cleanly and do not throw on invalid bracket globs', () => {
    const bus = createEmitter<EdgeEvents>()
    const hits: string[] = []

    bus.on('*', (type) => { hits.push(`*:${String(type)}`) })
    bus.on('cart+promo:*', (type) => { hits.push(`promo:${String(type)}`) })
    bus.on('report[*', () => { hits.push('broken-glob') })

    expect(() => bus.emit('cart+promo:applied', { code: 'SAVE10' })).not.toThrow()
    expect(hits).toContain('promo:cart+promo:applied')
    expect(hits).toContain('*:cart+promo:applied')
    expect(hits).not.toContain('broken-glob')
  })

  test('scoped emitter isolates prefixes and removes listeners via off()', () => {
    const bus = createEmitter<EdgeEvents>()
    const users = scope(bus, 'user')
    let count = 0
    const handler = (): void => { count++ }

    users.on('created', handler)
    expect(users.listenerCount('created')).toBe(1)

    bus.emit('user:created', { id: 1, email: 'a@b.c' })
    expect(count).toBe(1)

    users.off('created', handler)
    expect(users.listenerCount('created')).toBe(0)
    bus.emit('user:created', { id: 2, email: 'b@b.c' })
    expect(count).toBe(1)
  })
})
