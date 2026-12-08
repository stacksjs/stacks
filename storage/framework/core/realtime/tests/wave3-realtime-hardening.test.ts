import { afterEach, describe, expect, it } from 'bun:test'
import { BroadcastServer } from 'ts-broadcasting'
import { createMemoryInvalidationBus } from '../src/invalidation-bus'
import { createMemoryClusterBroker, createRedisClusterFanout } from '../src/redis-cluster'
import { pruneExpired, recordBroadcast, replaySince, setReplayBuffer } from '../src/replay-buffer'
import { createBroadcastHub, resolveTrustedClientIp, setClusterFanout, setServer } from '../src/server-instance'
import { createBroadcastResponse } from '../src/stream'

describe('Wave 3 realtime hardening', () => {
  afterEach(() => {
    setClusterFanout(null)
    setServer(null)
    setReplayBuffer(null)
  })

  it('keeps SSE stream alive on resync with >64 subscribed channels (#96)', async () => {
    createBroadcastHub()
    const bus = createMemoryInvalidationBus()
    const channels = Array.from({ length: 80 }, (_, i) => `private-item.${i}`)
    let closed = false

    const res = await createBroadcastResponse({
      channels,
      invalidations: bus,
      maxPending: 64,
      authorize: () => true,
      onClose: () => { closed = true },
    })

    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    const connected = decoder.decode((await reader.read()).value)
    expect(connected).toContain('connected')

    bus.resync()
    const chunk = decoder.decode((await reader.read()).value)
    expect(closed).toBe(false)
    expect(chunk).toContain('private-item.0')
    expect(chunk).toContain('private-item.79')

    await reader.cancel()
    await bus.close()
  })

  it('rejects arbitrary non-IP strings in X-Forwarded-For / X-Real-IP (#97)', () => {
    const req = new Request('http://localhost/ws', {
      headers: {
        'x-forwarded-for': 'not-an-ip, <script>alert(1)</script>, garbage-token',
        'x-real-ip': 'also-not-an-ip',
      },
    })
    expect(resolveTrustedClientIp(req, '127.0.0.1')).toBe('127.0.0.1')

    const mixedReq = new Request('http://localhost/ws', {
      headers: {
        'x-forwarded-for': '203.0.113.42, forged-token',
      },
    })
    expect(resolveTrustedClientIp(mixedReq, '127.0.0.1')).toBe('203.0.113.42')
  })

  it('forwards exclude socket IDs across cluster fan-out hooks (#98)', async () => {
    const hub = createMemoryClusterBroker()
    const fanoutA = createRedisClusterFanout({ nodeId: 'node-a', transport: hub.createNodeTransport() })
    const fanoutB = createRedisClusterFanout({ nodeId: 'node-b', transport: hub.createNodeTransport() })
    await fanoutA.start()
    await fanoutB.start()

    const received: Array<{ channel: string, event: string, exclude?: string | string[] }> = []
    fanoutB.onRemoteMessage((env) => {
      received.push({ channel: env.channel, event: env.event, exclude: env.exclude })
    })

    const server = new BroadcastServer({})
    setServer(server)
    setClusterFanout(fanoutA)

    server.broadcast('chat.1', 'message.sent', { text: 'hi' }, 'socket-sender-1')
    await Bun.sleep(15)

    expect(received).toHaveLength(1)
    expect(received[0]!.exclude).toBe('socket-sender-1')

    await fanoutA.close()
    await fanoutB.close()
  })

  it('evicts expired replay messages cleanly without O(k^2) shift loops (#111)', async () => {
    setReplayBuffer({ channels: ['feed', 'feed2'], maxPerChannel: 500, ttlMs: 20 })
    for (let i = 0; i < 200; i++) {
      recordBroadcast('feed', 'tick', { i })
    }
    await Bun.sleep(30)
    expect(replaySince('feed', 0)).toEqual([])

    recordBroadcast('feed2', 'tick', { ok: true })
    await Bun.sleep(30)
    pruneExpired()
    expect(replaySince('feed2', 0)).toEqual([])
  })
})
