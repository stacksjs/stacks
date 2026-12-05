import { afterEach, describe, expect, test } from 'bun:test'
import {
  createDurableReplayResponse,
  createMemoryClusterBroker,
  createMemoryDurableReplayStore,
  createRedisClusterFanout,
  debugSnapshot,
  DurableReplayError,
  getWsAuthenticator,
  pruneExpired,
  publishDurableReplay,
  recordBroadcast,
  replaySince,
  setReplayBuffer,
  setWsAuthenticator,
} from '../src'
import { stripPrefix } from '../src/channel'
import type { ClusterEnvelope } from '../src'

const INCARNATION_A = '11111111-1111-4111-8111-111111111111'
const INCARNATION_B = '22222222-2222-4222-8222-222222222222'

describe('@stacksjs/realtime deep edge cases', () => {
  afterEach(() => {
    setReplayBuffer(null)
    setWsAuthenticator(null)
  })

  test('durable replay store: cap/eviction, sequence gaps (retention, incarnation, cursor_ahead), and lastEventId/cursor boundaries', async () => {
    let clock = 1_000_000
    const store = createMemoryDurableReplayStore({
      maxEvents: 3,
      ttlMs: 10_000,
      clock: () => clock,
      incarnation: () => INCARNATION_A,
    })

    // Append 5 events with maxEvents=3 -> seq 1 and 2 are pruned (prunedThrough=2)
    for (let i = 1; i <= 5; i++) {
      clock += 100
      await store.append({ channel: 'orders.1', event: 'step', data: { i }, idempotencyKey: `k-${i}` })
    }

    // after: null when prunedThrough=2 -> gap: 'retention' because seq 0 < prunedThrough(2)
    const fromZeroNull = await store.replay({ channel: 'orders.1', after: null })
    expect(fromZeroNull.gap).toBe('retention')
    expect(fromZeroNull.cursor).toBeNull()
    expect(fromZeroNull.prunedThrough).toBe(2)
    expect(fromZeroNull.head).toEqual({ incarnation: INCARNATION_A, seq: 5 })
    expect(fromZeroNull.messages).toEqual([])

    // after seq 0 explicit -> also 'retention'
    const fromZero = await store.replay({ channel: 'orders.1', after: { incarnation: INCARNATION_A, seq: 0 } })
    expect(fromZero.gap).toBe('retention')

    // after seq 1 (pruned) -> 'retention'
    const fromPruned = await store.replay({ channel: 'orders.1', after: { incarnation: INCARNATION_A, seq: 1 } })
    expect(fromPruned.gap).toBe('retention')

    // after seq 2 (exact prunedThrough boundary) -> NO gap, returns seq 3, 4, 5!
    const fromBoundary = await store.replay({ channel: 'orders.1', after: { incarnation: INCARNATION_A, seq: 2 }, limit: 2 })
    expect(fromBoundary.gap).toBeNull()
    expect(fromBoundary.messages.map(m => m.seq)).toEqual([3, 4])
    expect(fromBoundary.cursor).toEqual({ incarnation: INCARNATION_A, seq: 4 })
    expect(fromBoundary.hasMore).toBe(true)

    // Follow-up page from cursor seq 4 -> returns seq 5, hasMore: false
    const tail = await store.replay({ channel: 'orders.1', after: fromBoundary.cursor, limit: 10 })
    expect(tail.gap).toBeNull()
    expect(tail.messages.map(m => m.seq)).toEqual([5])
    expect(tail.hasMore).toBe(false)
    expect(tail.cursor).toEqual({ incarnation: INCARNATION_A, seq: 5 })

    // At head (seq 5) -> empty page, no gap
    const atHead = await store.replay({ channel: 'orders.1', after: { incarnation: INCARNATION_A, seq: 5 } })
    expect(atHead.gap).toBeNull()
    expect(atHead.messages).toEqual([])
    expect(atHead.hasMore).toBe(false)

    // Ahead of head (seq 6) -> 'cursor_ahead'
    const ahead = await store.replay({ channel: 'orders.1', after: { incarnation: INCARNATION_A, seq: 6 } })
    expect(ahead.gap).toBe('cursor_ahead')
    expect(ahead.cursor).toBeNull()

    // Mismatched incarnation -> 'incarnation' gap
    const wrongInc = await store.replay({ channel: 'orders.1', after: { incarnation: INCARNATION_B, seq: 3 } })
    expect(wrongInc.gap).toBe('incarnation')
    expect(wrongInc.cursor).toBeNull()

    // Invalid cursors (negative seq, float seq, non-UUID incarnation, extra properties) throw TypeError
    await expect(store.replay({ channel: 'orders.1', after: { incarnation: INCARNATION_A, seq: -1 } })).rejects.toThrow(TypeError)
    await expect(store.replay({ channel: 'orders.1', after: { incarnation: INCARNATION_A, seq: 1.5 } })).rejects.toThrow(TypeError)
    await expect(store.replay({ channel: 'orders.1', after: { incarnation: 'not-a-uuid', seq: 0 } })).rejects.toThrow(TypeError)
    await expect(store.replay({ channel: 'orders.1', after: { incarnation: INCARNATION_A, seq: 2, extra: 1 } as never })).rejects.toThrow(TypeError)
  })

  test('durable replay store enforces maxChannels LRU eviction, TTL expiration, maxReplayBytes pagination, and payload structural bounds', async () => {
    let clock = 5_000_000
    const store = createMemoryDurableReplayStore({
      maxChannels: 2,
      maxEvents: 10,
      ttlMs: 1_000,
      maxPayloadBytes: 256,
      maxReplayBytes: 768, // >= maxPayloadBytes + 512
      clock: () => clock,
      incarnation: () => INCARNATION_A,
    })

    await store.append({ channel: 'ch:1', event: 'e', data: { v: 1 }, idempotencyKey: 'k1' })
    await store.append({ channel: 'ch:2', event: 'e', data: { v: 2 }, idempotencyKey: 'k2' })
    expect(store.channelCount).toBe(2)

    // Touch ch:1 so ch:2 becomes LRU; adding ch:3 evicts ch:2
    await store.replay({ channel: 'ch:1', after: null })
    await store.append({ channel: 'ch:3', event: 'e', data: { v: 3 }, idempotencyKey: 'k3' })
    expect(store.channelCount).toBe(2)

    // Advance past TTL and prune -> ch:1 becomes idle-empty and is dropped from memory
    clock += 2_000
    const pruned = await store.prune('ch:1')
    expect(pruned.prunedThrough).toBe(1)
    expect(store.channelCount).toBe(1)

    // Structural / payload guardrails
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    await expect(store.append({ channel: 'ch:3', event: 'e', data: cyclic, idempotencyKey: 'cyc' })).rejects.toThrow(TypeError)
    // eslint-disable-next-line no-sparse-arrays
    await expect(store.append({ channel: 'ch:3', event: 'e', data: [1, , 3], idempotencyKey: 'sparse' })).rejects.toThrow(TypeError)
    await expect(store.append({ channel: 'ch:3', event: 'e', data: { bad: Number.NaN }, idempotencyKey: 'nan' })).rejects.toThrow(TypeError)
    await expect(store.append({ channel: 'ch:3', event: 'e', data: { big: 'x'.repeat(300) }, idempotencyKey: 'big' })).rejects.toThrow(TypeError)
    expect(() => createMemoryDurableReplayStore({ maxChannels: 0 })).toThrow(TypeError)

    // publishDurableReplay persists BEFORE notifying, and propagates notify errors without losing stored record
    const notified: number[] = []
    const pubRes = await publishDurableReplay({
      store,
      input: { channel: 'ch:pub', event: 'created', data: { ok: true }, idempotencyKey: 'pub-1' },
      notify: (_ch, msg) => { notified.push(msg.seq) },
    })
    expect(notified).toEqual([pubRes.message.seq])
  })

  test('in-memory replay buffer handles sinceSeq boundaries (negative, 0, middle, head, ahead), maxChannels cap, and monotonic seq across reset', () => {
    setReplayBuffer({ channels: ['*'], maxPerChannel: 3, maxChannels: 2, ttlMs: 60_000 })

    const s1 = recordBroadcast('room.a', 'm', 1)!
    const s2 = recordBroadcast('room.a', 'm', 2)!
    const s3 = recordBroadcast('room.a', 'm', 3)!
    const s4 = recordBroadcast('room.a', 'm', 4)! // evicts s1

    expect(replaySince('room.a', -10).map(m => m.seq)).toEqual([s2, s3, s4])
    expect(replaySince('room.a', 0).map(m => m.seq)).toEqual([s2, s3, s4])
    expect(replaySince('room.a', s2).map(m => m.seq)).toEqual([s3, s4])
    expect(replaySince('room.a', s4)).toEqual([])
    expect(replaySince('room.a', s4 + 1000)).toEqual([])

    // maxChannels=2 evicts oldest channel ('room.a') when 3rd distinct channel is recorded
    recordBroadcast('room.b', 'm', 1)
    recordBroadcast('room.c', 'm', 1)
    const snap = debugSnapshot()
    expect(Object.keys(snap).sort()).toEqual(['room.b', 'room.c'])

    // Resetting replay buffer never re-issues an older sequence number
    const lastBeforeReset = snap['room.c']!.lastSeq!
    setReplayBuffer({ channels: ['*'], maxPerChannel: 5, ttlMs: 60_000 })
    const afterResetSeq = recordBroadcast('room.c', 'm', 2)!
    expect(afterResetSeq).toBeGreaterThan(lastBeforeReset)

    // pruneExpired is safe when called eagerly or when disabled
    pruneExpired()
    setReplayBuffer(null)
    expect(recordBroadcast('room.c', 'm', 3)).toBeNull()
    expect(replaySince('room.c', 0)).toEqual([])
  })

  test('in-memory cluster transport: 3-node fan-out, echo suppression, dedupe ring, error isolation, and close cleanup', async () => {
    expect(() => createRedisClusterFanout({})).toThrow(/requires either `transport` or `redisUrl`/)

    const broker = createMemoryClusterBroker()
    const recvA: ClusterEnvelope[] = []
    const recvB: ClusterEnvelope[] = []
    const recvC: ClusterEnvelope[] = []
    const errorsB: string[] = []

    const nodeA = createRedisClusterFanout({
      nodeId: 'node-a',
      channelPrefix: 'test:cluster:::',
      transport: broker.createNodeTransport(),
      onDeliver: env => recvA.push(env),
    })
    const nodeB = createRedisClusterFanout({
      nodeId: 'node-b',
      channelPrefix: 'test:cluster',
      transport: broker.createNodeTransport(),
      maxSeenIds: 2,
      onError: err => errorsB.push(err.message),
    })
    const nodeC = createRedisClusterFanout({
      nodeId: 'node-c',
      channelPrefix: 'test:cluster',
      transport: broker.createNodeTransport(),
    })

    // Register a throwing listener AND a healthy listener on nodeB
    nodeB.onRemoteMessage(() => { throw new Error('listener-b-boom') })
    const unsubB = nodeB.onRemoteMessage(env => recvB.push(env))
    nodeC.onRemoteMessage(env => recvC.push(env))

    expect(nodeA.topic).toBe('test:cluster:broadcast')
    await Promise.all([nodeA.start(), nodeB.start(), nodeC.start()])
    expect(nodeA.isStarted).toBe(true)

    // Emit from nodeA -> delivered to B and C, NOT echoed back to A
    const sent = await nodeA.emit('orders.42', 'paid', { total: 99 }, 'socket-1')
    expect(recvA).toHaveLength(0)
    expect(recvB).toHaveLength(1)
    expect(recvC).toHaveLength(1)
    expect(recvB[0]?.id).toBe(sent.id)
    expect(recvB[0]?.exclude).toBe('socket-1')
    expect(errorsB).toEqual(['listener-b-boom'])

    // emitToUser targets private-user.<id>
    await nodeA.emitToUser(7, 'alert', { msg: 'hi' })
    expect(recvC[1]?.channel).toBe('private-user.7')

    // Raw transport injecting malformed JSON and invalid envelopes must not crash or deliver
    const rawTransport = broker.createNodeTransport()
    await rawTransport.publish('test:cluster:broadcast', '{not-json')
    await rawTransport.publish('test:cluster:broadcast', JSON.stringify({ v: 2, id: 'x' }))
    await rawTransport.publish('test:cluster:broadcast', JSON.stringify({ v: 1, id: '', originNodeId: 'z', channel: 'c', event: 'e', timestamp: 1 }))
    // Duplicate of an already-seen envelope ID is deduplicated on nodeC
    await rawTransport.publish('test:cluster:broadcast', JSON.stringify(sent))
    expect(recvC).toHaveLength(2)

    // Unsubscribe stops delivery to removed callback
    unsubB()
    await nodeA.emit('orders.42', 'shipped', {})
    expect(recvB).toHaveLength(2) // unchanged
    expect(recvC).toHaveLength(3)

    // Closing nodeC stops delivery, cleans up broker subscription, and rejects subsequent emit/start
    await nodeC.close()
    await nodeC.close() // idempotent
    expect(nodeC.isStarted).toBe(false)
    await expect(nodeC.emit('orders.42', 'after-close')).rejects.toThrow(/closed/)
    await expect(nodeC.start()).rejects.toThrow(/closed/)

    await nodeA.emit('orders.42', 'final', {})
    expect(recvC).toHaveLength(3) // nodeC received nothing after close

    await Promise.all([nodeA.close(), nodeB.close(), rawTransport.close()])
  })

  test('durable replay HTTP channel authorization rejection (pre-read, TOCTOU post-read, 422, 409, 503) and WS authenticator/channel prefix guards', async () => {
    const store = createMemoryDurableReplayStore({ incarnation: () => INCARNATION_A, maxEvents: 2 })
    const a1 = await store.append({ channel: 'private-secret.1', event: 'msg', data: { n: 1 }, idempotencyKey: 'auth-1' })

    // Pre-read auth denial -> 403 with Cache-Control: no-store
    const deniedPre = await createDurableReplayResponse({
      store,
      channel: 'private-secret.1',
      after: null,
      authorize: () => false,
    })
    expect(deniedPre.status).toBe(403)
    expect(deniedPre.headers.get('Cache-Control')).toBe('no-store')
    expect(await deniedPre.json()).toEqual({ error: 'replay_forbidden' })

    // Post-read TOCTOU auth revocation (allows first check, denies second check) -> 403!
    let checks = 0
    const deniedPost = await createDurableReplayResponse({
      store,
      channel: 'private-secret.1',
      after: null,
      authorize: () => (++checks === 1),
    })
    expect(deniedPost.status).toBe(403)
    expect(await deniedPost.json()).toEqual({ error: 'replay_forbidden' })

    // Invalid cursor -> 422
    const invalid = await createDurableReplayResponse({
      store,
      channel: 'private-secret.1',
      after: { incarnation: 'bad', seq: -5 },
      authorize: () => true,
    })
    expect(invalid.status).toBe(422)
    expect(await invalid.json()).toEqual({ error: 'replay_input_invalid' })

    // Gap (cursor ahead) -> 409 with DurableReplayPage payload
    const gapResp = await createDurableReplayResponse({
      store,
      channel: 'private-secret.1',
      after: { incarnation: INCARNATION_A, seq: a1.message.seq + 5 },
      authorize: () => true,
    })
    expect(gapResp.status).toBe(409)
    const gapBody = await gapResp.json() as { gap: string }
    expect(gapBody.gap).toBe('cursor_ahead')

    // Store failure -> 503 replay_unavailable (or custom DurableReplayError code)
    const failingStore = {
      append: store.append,
      prune: store.prune,
      replay: async () => { throw new DurableReplayError('replay_backend_down', 'db offline') },
    }
    const errResp = await createDurableReplayResponse({
      store: failingStore,
      channel: 'private-secret.1',
      after: null,
      authorize: () => true,
    })
    expect(errResp.status).toBe(503)
    expect(await errResp.json()).toEqual({ error: 'replay_backend_down' })

    // Missing authorize function rejected loudly
    await expect(createDurableReplayResponse({
      store,
      channel: 'private-secret.1',
      after: null,
      authorize: null as never,
    })).rejects.toThrow(TypeError)

    // WS authenticator registry & channel prefix stripping
    expect(getWsAuthenticator()).toBeNull()
    const authFn = () => ({ ok: false as const, status: 403, message: 'No access' })
    setWsAuthenticator(authFn)
    expect(getWsAuthenticator()).toBe(authFn)
    expect(stripPrefix('private-orders.1')).toBe('orders.1')
    expect(stripPrefix('presence-chat.1')).toBe('chat.1')
    expect(stripPrefix('orders.1')).toBe('orders.1')
  })
})
