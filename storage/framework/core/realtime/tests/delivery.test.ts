import { afterEach, expect, test } from 'bun:test'
import { emitToUser } from '../src/emit'
import { createMemoryClusterBroker, createRedisClusterFanout } from '../src/redis-cluster'
import { createBroadcastHub, setClusterFanout, setServer } from '../src/server-instance'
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
