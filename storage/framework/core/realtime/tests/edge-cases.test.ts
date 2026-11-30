import { describe, expect, test } from 'bun:test'
import {
  createMemoryDurableReplayStore,
  createMemoryInvalidationBus,
  DurableReplayError,
  InvalidationError,
  recordBroadcast,
  replaySince,
  setReplayBuffer,
} from '../src'

describe('@stacksjs/realtime replay buffer, durable replay & invalidation edge cases', () => {
  test('in-memory replay buffer enforces per-channel capacity, private prefix matching, and monotonic sequences', () => {
    setReplayBuffer({ channels: ['orders.*'], maxPerChannel: 3, ttlMs: 60_000 })
    try {
      // Non-matching channel is not buffered
      expect(recordBroadcast('chat.general', 'msg', { text: 'hi' })).toBeNull()

      // private-orders.42 matches 'orders.*'
      const s1 = recordBroadcast('private-orders.42', 'updated', { step: 1 })
      const s2 = recordBroadcast('private-orders.42', 'updated', { step: 2 })
      const s3 = recordBroadcast('private-orders.42', 'updated', { step: 3 })
      const s4 = recordBroadcast('private-orders.42', 'updated', { step: 4 })

      expect(s1).not.toBeNull()
      expect(s2).toBe(s1! + 1)
      expect(s3).toBe(s2! + 1)
      expect(s4).toBe(s3! + 1)

      // Only the latest 3 survive (s1 evicted)
      const missed = replaySince('private-orders.42', s1!)
      expect(missed.map(m => m.seq)).toEqual([s2!, s3!, s4!])
      expect(replaySince('private-orders.42', s4!)).toEqual([])
    }
    finally {
      setReplayBuffer({ channels: [] })
    }
  })

  test('durable replay store enforces idempotency conflicts, rejects invalid channels, and replays strictly after cursor', async () => {
    const store = createMemoryDurableReplayStore({ maxEvents: 5 })
    const a1 = await store.append({ channel: 'room:1', event: 'joined', data: { user: 'a' }, idempotencyKey: 'op-1' })
    const dup = await store.append({ channel: 'room:1', event: 'joined', data: { user: 'a' }, idempotencyKey: 'op-1' })
    expect(dup.duplicate).toBe(true)
    expect(dup.message.seq).toBe(a1.message.seq)

    // Reusing an idempotencyKey with different data must fail with idempotency conflict
    await expect(store.append({
      channel: 'room:1',
      event: 'joined',
      data: { user: 'evil' },
      idempotencyKey: 'op-1',
    })).rejects.toThrow(DurableReplayError)

    const a2 = await store.append({ channel: 'room:1', event: 'msg', data: { text: 'hi' }, idempotencyKey: 'op-2' })
    const page = await store.replay({ channel: 'room:1', after: a1.cursor, limit: 10 })
    expect(page.messages).toHaveLength(1)
    expect(page.messages[0]?.seq).toBe(a2.message.seq)

    await expect(store.append({ channel: '', event: 'x', data: {}, idempotencyKey: 'op-3' })).rejects.toThrow(TypeError)
  })

  test('invalidation bus rejects empty/invalid topics, delivers notices, and stops after unsubscribe or close', async () => {
    const bus = createMemoryInvalidationBus()
    const received: string[] = []
    const unsubscribe = await bus.subscribe({
      channels: ['orders'],
      onInvalidate(notice) {
        if (notice.reason === 'hint')
          received.push(...notice.channels)
      },
    })

    await bus.publish('orders')
    await Bun.sleep(10)
    expect(received).toEqual(['orders'])

    unsubscribe()
    await bus.publish('orders')
    await Bun.sleep(10)
    expect(received).toEqual(['orders'])

    await expect(bus.publish('')).rejects.toThrow(TypeError)
    await bus.close()
    await expect(bus.publish('orders')).rejects.toThrow(InvalidationError)
  })
})
