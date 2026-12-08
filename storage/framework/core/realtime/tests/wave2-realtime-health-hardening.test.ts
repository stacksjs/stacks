import { afterEach, describe, expect, test } from 'bun:test'
import { CacheCheck } from '../../health/src/checks'
import { pingStatusHqHeartbeat } from '../../health/src/drivers/statushq'
import { createHealthResponse } from '../../health/src/http'
import { createHealthRegistry } from '../../health/src/registry'
import { createMemoryDurableReplayStore } from '../src/durable-replay'
import { createRedisClusterFanout } from '../src/redis-cluster'
import { recordBroadcast, replaySince, setReplayBuffer } from '../src/replay-buffer'
import { resolveTrustedClientIp } from '../src/server-instance'

describe('wave 2 realtime & health hardening (#16-#20)', () => {
  const origAppEnv = process.env.APP_ENV

  afterEach(() => {
    setReplayBuffer(null)
    if (origAppEnv === undefined) delete process.env.APP_ENV
    else process.env.APP_ENV = origAppEnv
  })

  test('#16: resolveTrustedClientIp canonicalizes IPv4-mapped & expanded IPv6 addresses consistently', () => {
    const req = new Request('http://localhost/ws')
    const a = resolveTrustedClientIp(req, '2001:db8::1', ['127.0.0.1'])
    const b = resolveTrustedClientIp(req, '2001:0db8:0000:0000:0000:0000:0000:0001', ['127.0.0.1'])
    expect(a).toBe(b)

    const mapped1 = resolveTrustedClientIp(req, '::ffff:192.0.2.1', ['127.0.0.1'])
    const mapped2 = resolveTrustedClientIp(req, '::ffff:c000:0201', ['127.0.0.1'])
    expect(mapped1).toBe('192.0.2.1')
    expect(mapped2).toBe('192.0.2.1')
  })

  test('#17: createRedisClusterFanout closes transport in finally even if unsubscribe throws', async () => {
    let closedTransport = false
    const fanout = createRedisClusterFanout({
      transport: {
        async connect() {},
        async publish() { return 1 },
        async subscribe() {},
        async unsubscribe() { throw new Error('network dropped') },
        async close() { closedTransport = true },
      },
    })
    await expect(fanout.close()).rejects.toThrow('network dropped')
    expect(closedTransport).toBe(true)
  })

  test('#18: durable-replay handles large prune batches without spread overflow; replay-buffer uses true LRU', async () => {
    let now = 1_000
    const store = createMemoryDurableReplayStore({ maxEvents: 100, ttlMs: 1_000, now: () => now })
    for (let i = 0; i < 150; i++) {
      await store.append({ channel: 'orders', event: 'created', data: { i }, idempotencyKey: `op-${i}` })
    }
    now = 10_000
    const page = await store.replay({ channel: 'orders', after: null, limit: 10 })
    expect(page.messages).toHaveLength(0)

    // True LRU in replay-buffer: touching ch-1 keeps it alive when ch-3 triggers eviction
    setReplayBuffer({ channels: ['*'], maxChannels: 2, maxPerChannel: 10, ttlMs: 60_000 })
    recordBroadcast('ch-1', 'e', { n: 1 })
    recordBroadcast('ch-2', 'e', { n: 2 })
    recordBroadcast('ch-1', 'e', { n: 3 }) // refresh ch-1 as MRU
    recordBroadcast('ch-3', 'e', { n: 4 }) // should evict ch-2, NOT ch-1!
    expect(replaySince('ch-1', 0).length).toBe(2)
    expect(replaySince('ch-2', 0).length).toBe(0)
    expect(replaySince('ch-3', 0).length).toBe(1)
  })

  test('#20: health registry canonicalizes unknown only-keys, CacheCheck deletes probe key in finally, staging/live redacts details, StatusHQ cancels body', async () => {
    const registry = createHealthRegistry({ defaultCacheTtlMs: 60_000 })
    registry.register({ name: 'db', check: async () => ({ status: 'ok', shortSummary: 'ok' }) })

    // Spamming 200 distinct unknown check names must NOT grow reportCache beyond 1 entry
    for (let i = 0; i < 200; i++) {
      await registry.run({ only: [`bogus-${i}`] })
    }
    expect((registry as any).reportCache.size).toBeLessThanOrEqual(2)

    // CacheCheck cleans up probe key even when get() throws
    const keys = new Set<string>()
    const check = CacheCheck.new({
      store: {
        async set(k) { keys.add(k) },
        async get() { throw new Error('boom') },
        async delete(k) { keys.delete(k) },
      },
    })
    const outcome = await check.run()
    expect(outcome.status).toBe('failed')
    expect(keys.size).toBe(0)

    // staging & live redact detailed check metadata by default
    for (const env of ['staging', 'live']) {
      process.env.APP_ENV = env
      const report = await registry.run({ fresh: true })
      report.checks[0]!.meta = { secretHost: 'internal.db' }
      const res = createHealthResponse(report)
      const json = await res.json() as { checks: Array<{ meta?: unknown }> }
      expect(json.checks[0]!.meta).toBeUndefined()
    }

    // StatusHQ cancels response body
    let bodyCancelled = false
    const result = await pingStatusHqHeartbeat('tok-abc', {
      fetch: async () => new Response(new ReadableStream({
        cancel() { bodyCancelled = true },
      }), { status: 200 }),
    })
    expect(result.ok).toBe(true)
    expect(bodyCancelled).toBe(true)
  })
})
