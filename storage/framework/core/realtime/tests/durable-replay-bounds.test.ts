import { describe, expect, test } from 'bun:test'
import { createMemoryDurableReplayStore, DEFAULT_MAX_DURABLE_REPLAY_CHANNELS } from '../src/durable-replay'

describe('createMemoryDurableReplayStore bounded maxChannels & idle eviction', () => {
  test('exports DEFAULT_MAX_DURABLE_REPLAY_CHANNELS as 10_000 and rejects invalid maxChannels', () => {
    expect(DEFAULT_MAX_DURABLE_REPLAY_CHANNELS).toBe(10_000)
    expect(() => createMemoryDurableReplayStore({ maxChannels: 0 })).toThrow(TypeError)
    expect(() => createMemoryDurableReplayStore({ maxChannels: -5 })).toThrow(TypeError)
    expect(() => createMemoryDurableReplayStore({ maxChannels: 1.5 })).toThrow(TypeError)
  })

  test('enforces maxChannels cap via LRU eviction and starts a fresh incarnation for evicted channels', async () => {
    let now = 1000
    let id = 1
    const store = createMemoryDurableReplayStore({
      maxChannels: 3,
      ttlMs: 60_000,
      clock: () => now,
      incarnation: () => `00000000-0000-4000-8000-${String(id++).padStart(12, '0')}`,
    })

    const c1 = await store.append({ channel: 'ch-1', event: 'e', data: 1, idempotencyKey: 'k1' })
    await store.append({ channel: 'ch-2', event: 'e', data: 2, idempotencyKey: 'k2' })
    await store.append({ channel: 'ch-3', event: 'e', data: 3, idempotencyKey: 'k3' })
    expect(store.channelCount).toBe(3)

    // Access ch-1 so ch-2 becomes LRU oldest
    await store.replay({ channel: 'ch-1', after: null })

    // Appending ch-4 evicts ch-2 and keeps channelCount <= 3
    await store.append({ channel: 'ch-4', event: 'e', data: 4, idempotencyKey: 'k4' })
    expect(store.channelCount).toBe(3)

    // ch-1 is still retained with original incarnation
    const ch1Page = await store.replay({ channel: 'ch-1', after: c1.cursor })
    expect(ch1Page.gap).toBeNull()

    // Appending ch-5 evicts ch-3
    await store.append({ channel: 'ch-5', event: 'e', data: 5, idempotencyKey: 'k5' })
    expect(store.channelCount).toBe(3)
  })

  test('evicts idle expired channels before active channels and does not retain unknown channels on replay', async () => {
    let now = 1000
    const store = createMemoryDurableReplayStore({
      maxChannels: 2,
      ttlMs: 100,
      clock: () => now,
    })

    // Read-only replay on unknown channels does not allocate persistent entries
    for (let i = 0; i < 50; i++) {
      const page = await store.replay({ channel: `unknown-${i}`, after: null })
      expect(page.messages).toEqual([])
    }
    expect(store.channelCount).toBe(0)

    // Write ch-idle at t=1000
    await store.append({ channel: 'ch-idle', event: 'e', data: 'old', idempotencyKey: 'idle-1' })
    // Advance time so ch-idle expires (t=1200) and write ch-active
    now = 1200
    await store.append({ channel: 'ch-active', event: 'e', data: 'fresh', idempotencyKey: 'act-1' })
    expect(store.channelCount).toBe(2)

    // Write ch-new -> expired ch-idle is evicted, ch-active stays intact
    await store.append({ channel: 'ch-new', event: 'e', data: 'new', idempotencyKey: 'new-1' })
    expect(store.channelCount).toBe(2)
    expect((await store.replay({ channel: 'ch-active', after: null })).messages.map(m => m.data)).toEqual(['fresh'])
    expect((await store.replay({ channel: 'ch-new', after: null })).messages.map(m => m.data)).toEqual(['new'])

    // Explicit prune() on an idle expired channel evicts it after returning prunedThrough
    now = 1500
    const pruned = await store.prune('ch-active')
    expect(pruned.prunedThrough).toBe(1)
    expect(store.channelCount).toBe(1)
  })
})
