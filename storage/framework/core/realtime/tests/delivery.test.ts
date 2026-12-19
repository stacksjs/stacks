import { afterEach, expect, test } from 'bun:test'
import { createMemoryInvalidationBus } from '../src/invalidation-bus'
import { createBroadcastResponse } from '../src/stream'
import { emitToUser, emitToUsers } from '../src/emit'
import { createMemoryClusterBroker, createRedisClusterFanout } from '../src/redis-cluster'
import { createBroadcastHub, setClusterFanout, setServer, stopServer } from '../src/server-instance'
import { recordBroadcast, replaySince, setReplayBuffer } from '../src/replay-buffer'

afterEach(() => {
  setClusterFanout(null)
  setServer(null)
  setReplayBuffer(null)
})

test('replay preserves the original payload when a producer reuses its object', () => {
  setReplayBuffer({ channels: ['orders'] })
  const data = { order: { status: 'paid' } }
  recordBroadcast('orders', 'changed', data)
  data.order.status = 'shipped'
  recordBroadcast('orders', 'changed', data)
  expect(replaySince('orders', 0).map(message => message.data)).toEqual([
    { order: { status: 'paid' } },
    { order: { status: 'shipped' } },
  ])
})

test('a replay consumer cannot change the next reader’s sequence or payload', () => {
  setReplayBuffer({ channels: ['orders'] })
  const seq = recordBroadcast('orders', 'changed', { count: 1 })
  const [message] = replaySince('orders', 0)
  Object.assign(message!.data as object, { count: 5 })
  message!.seq = 0
  expect(replaySince('orders', 0)).toMatchObject([{ seq, data: { count: 1 } }])
})

test('local replies from a remote broadcast hook cross the cluster exactly once', async () => {
  const broker = createMemoryClusterBroker()
  const local = createRedisClusterFanout({ transport: broker.createNodeTransport() })
  const peer = createRedisClusterFanout({ transport: broker.createNodeTransport() })
  const server = createBroadcastHub()
  const replies: string[] = []
  try {
    await local.start()
    await peer.start(message => replies.push(message.event))
    setClusterFanout(local)
    server.addBroadcastHook(({ event }) => {
      if (event === 'paid')
        server.broadcast('orders', 'confirmed')
      return undefined
    })
    await peer.emit('orders', 'paid')
    expect(replies).toEqual(['confirmed'])
    expect(broker.publishedCount).toBe(2)
  }
  finally {
    await Promise.all([local.close(), peer.close()])
  }
})

test('user-targeted events always use the private user channel even with shared presence options', () => {
  createBroadcastHub()
  setReplayBuffer({ channels: ['*'] })
  emitToUser(1, 'updated', {}, { presence: true })
  expect(replaySince('presence-user.1', 0)).toEqual([])
  expect(replaySince('private-user.1', 0)).toHaveLength(1)
})

test('stopping the hub closes its streams and releases invalidation subscriptions', async () => {
  createBroadcastHub()
  const bus = createMemoryInvalidationBus()
  let closed = 0
  const response = await createBroadcastResponse({
    channels: ['orders'], authorize: () => true, invalidations: bus, onClose() { closed++ },
  })
  const reader = response.body!.getReader()
  try {
    await reader.read()
    await stopServer()
    expect(closed).toBe(1)
    expect((await reader.read()).done).toBe(true)
    expect((await bus.publish('orders')).subscriberConnections).toBe(0)
  }
  finally {
    await reader.cancel()
    await bus.close()
  }
})

test('an older pending shutdown leaves a replacement hub live', async () => {
  createBroadcastHub()
  const stopping = stopServer()
  setServer(null)
  const replacement = createBroadcastHub()
  await stopping
  expect(createBroadcastHub()).toBe(replacement)
})

test('concurrent starts share a subscription and cannot resurrect a closed fanout', async () => {
  const ready = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  let subscriptions = 0
  const fanout = createRedisClusterFanout({
    transport: {
      async subscribe() {
        subscriptions++
        entered.resolve()
        await ready.promise
      },
      async publish() {},
      async close() {},
    },
  })
  const starts = Promise.allSettled([fanout.start(), fanout.start()])
  await entered.promise
  await fanout.close()
  ready.resolve()
  const results = await starts
  expect(subscriptions).toBe(1)
  expect(fanout.isStarted).toBe(false)
  expect(results.map(result => result.status)).toEqual(['rejected', 'rejected'])
})

test('local traffic cannot evict remote duplicate protection', async () => {
  const broker = createMemoryClusterBroker()
  const source = broker.createNodeTransport()
  const fanout = createRedisClusterFanout({ maxSeenIds: 1, transport: broker.createNodeTransport() })
  const received: string[] = []
  try {
    await fanout.start(message => received.push(message.event))
    const frame = JSON.stringify({
      v: 1, originNodeId: 'remote', id: 'order-1', timestamp: Date.now(), channel: 'orders', event: 'paid',
    })
    await source.publish(fanout.topic, frame)
    await fanout.emit('orders', 'local')
    await source.publish(fanout.topic, frame)
    expect(received).toEqual(['paid'])
  }
  finally {
    await Promise.all([source.close(), fanout.close()])
  }
})

test('one stream can transfer its data frame without detaching a sibling’s bytes', async () => {
  const server = createBroadcastHub()
  const stream = () => createBroadcastResponse({ channels: ['orders'], authorize: () => true })
  const first = (await stream()).body!.getReader()
  const second = (await stream()).body!.getReader()
  try {
    await Promise.all([first.read(), second.read()])
    server.broadcast('orders', 'paid')
    const chunk = (await first.read()).value!
    structuredClone(chunk, { transfer: [chunk.buffer] })
    expect(new TextDecoder().decode((await second.read()).value)).toContain('paid')
  }
  finally {
    await Promise.all([first.cancel(), second.cancel()])
  }
})

test('overlapping recipient lists yield one event per private user channel', () => {
  createBroadcastHub()
  setReplayBuffer({ channels: ['*'] })
  emitToUsers([1, '1', 2, 2], 'notice')
  expect(replaySince('private-user.1', 0)).toHaveLength(1)
  expect(replaySince('private-user.2', 0)).toHaveLength(1)
})

test('streams keep the original disconnect signal if options are reused during setup', async () => {
  createBroadcastHub()
  const first = new AbortController()
  const second = new AbortController()
  let closed = 0
  const options = {
    channels: ['orders'], authorize: () => true, signal: first.signal, onClose() { closed++ },
  }
  const pending = createBroadcastResponse(options)
  options.signal = second.signal
  const stream = await pending
  try {
    first.abort()
    expect(closed).toBe(1)
  }
  finally {
    await stream.body!.cancel()
  }
})
