import { afterEach, describe, expect, it } from 'bun:test'
import { BroadcastServer } from 'ts-broadcasting'
import {
  broadcastToCluster,
  type ClusterEnvelope,
  createMemoryClusterBroker,
  createRedisClusterFanout,
  emit,
  emitToUser,
  getClusterFanout,
  setClusterFanout,
  setServer,
} from '../src'

describe('Realtime: Redis Pub/Sub WebSocket Cluster Fan-Out', () => {
  afterEach(() => {
    setClusterFanout(null)
    setServer(null)
  })

  it('fans out channel and user events to remote nodes while deduplicating on originNodeId', async () => {
    const broker = createMemoryClusterBroker()

    const nodeADeliveries: ClusterEnvelope[] = []
    const nodeBDeliveries: ClusterEnvelope[] = []
    const nodeCDeliveries: ClusterEnvelope[] = []

    const nodeA = createRedisClusterFanout({
      nodeId: 'node-a',
      channelPrefix: 'app:ws',
      transport: broker.createNodeTransport(),
      onDeliver: env => nodeADeliveries.push(env),
    })
    const nodeB = createRedisClusterFanout({
      nodeId: 'node-b',
      channelPrefix: 'app:ws',
      transport: broker.createNodeTransport(),
      onDeliver: env => nodeBDeliveries.push(env),
    })
    const nodeC = createRedisClusterFanout({
      nodeId: 'node-c',
      channelPrefix: 'app:ws',
      transport: broker.createNodeTransport(),
      onDeliver: env => nodeCDeliveries.push(env),
    })

    await Promise.all([nodeA.start(), nodeB.start(), nodeC.start()])
    expect(nodeA.topic).toBe('app:ws:broadcast')
    expect(nodeA.isStarted).toBe(true)

    const env1 = await nodeA.emit('orders', 'created', { id: 101 })
    expect(env1.originNodeId).toBe('node-a')
    expect(env1.channel).toBe('orders')

    // Origin node A must NOT receive its own echo; remote nodes B & C receive once
    expect(nodeADeliveries).toHaveLength(0)
    expect(nodeBDeliveries).toHaveLength(1)
    expect(nodeCDeliveries).toHaveLength(1)
    expect(nodeBDeliveries[0].data).toEqual({ id: 101 })

    // emitToUser routes to private-user.{id}
    await nodeB.emitToUser(42, 'notification', { text: 'Hello' })
    expect(nodeADeliveries).toHaveLength(1)
    expect(nodeADeliveries[0].channel).toBe('private-user.42')
    expect(nodeADeliveries[0].event).toBe('notification')
    expect(nodeBDeliveries).toHaveLength(1) // B did not receive its own message
    expect(nodeCDeliveries).toHaveLength(2)

    await Promise.all([nodeA.close(), nodeB.close(), nodeC.close()])
  })

  it('deduplicates replayed envelope IDs and ignores malformed messages', async () => {
    let rawHandler: ((msg: string, topic: string) => void) | undefined
    const received: ClusterEnvelope[] = []

    const fanout = createRedisClusterFanout({
      nodeId: 'node-receiver',
      transport: {
        async publish() { return 1 },
        async subscribe(_topic, handler) { rawHandler = handler },
        async close() {},
      },
      onDeliver: env => received.push(env),
    })

    await fanout.start()

    const validMsg = JSON.stringify({
      v: 1,
      id: 'dup-id-1',
      originNodeId: 'node-sender',
      channel: 'chat',
      event: 'msg',
      data: { body: 'hi' },
      timestamp: Date.now(),
    })

    // First delivery succeeds; second with identical ID is dropped
    rawHandler!(validMsg, fanout.topic)
    rawHandler!(validMsg, fanout.topic)
    // Malformed payloads are ignored safely
    rawHandler!('not-json', fanout.topic)
    rawHandler!(JSON.stringify({ v: 2, id: 'x' }), fanout.topic)

    expect(received).toHaveLength(1)
    expect(received[0].id).toBe('dup-id-1')

    await fanout.close()
  })

  it('wires into server-instance.ts via setClusterFanout and broadcastToCluster without echo loops', async () => {
    const broker = createMemoryClusterBroker()

    // Node A server (local active server)
    const serverA = new BroadcastServer({})
    const nodeAFanout = createRedisClusterFanout({
      nodeId: 'node-a',
      transport: broker.createNodeTransport(),
    })
    await nodeAFanout.start()

    // Node B simulated remote node listening on the same broker
    const nodeBReceived: ClusterEnvelope[] = []
    const nodeBFanout = createRedisClusterFanout({
      nodeId: 'node-b',
      transport: broker.createNodeTransport(),
      onDeliver: env => nodeBReceived.push(env),
    })
    await nodeBFanout.start()

    // Track broadcasts dispatched on serverA
    const serverAEvents: Array<{ channel: string, event: string, data: unknown }> = []
    serverA.addBroadcastHook(({ channel, event, data }) => {
      serverAEvents.push({ channel, event, data })
      return undefined
    })

    setServer(serverA)
    setClusterFanout(nodeAFanout)
    expect(getClusterFanout()).toBe(nodeAFanout)

    // Local emit() fires locally once AND fans out to node B once
    emit('metrics', 'updated', { cpu: 42 })
    expect(serverAEvents).toHaveLength(1)
    expect(nodeBReceived).toHaveLength(1)
    expect(nodeBReceived[0].channel).toBe('metrics')
    expect(nodeBReceived[0].event).toBe('updated')
    expect(nodeBReceived[0].data).toEqual({ cpu: 42 })

    // Local emitToUser() also fans out
    emitToUser(9, 'alert', { level: 'warn' })
    expect(serverAEvents).toHaveLength(2)
    expect(nodeBReceived).toHaveLength(2)
    expect(nodeBReceived[1].channel).toBe('private-user.9')

    // Remote broadcast from node B lands on serverA locally ONCE and does NOT echo back to node B
    const publishedBefore = broker.publishedCount
    await nodeBFanout.emit('rooms.1', 'message', { from: 'node-b' })
    expect(serverAEvents).toHaveLength(3)
    expect(serverAEvents[2]).toEqual({ channel: 'rooms.1', event: 'message', data: { from: 'node-b' } })
    // Only node B published; node A did NOT re-publish an echo
    expect(broker.publishedCount).toBe(publishedBefore + 1)
    expect(nodeBReceived).toHaveLength(2)

    // Explicit broadcastToCluster delivers locally once and to node B once
    const env = await broadcastToCluster('system', 'notice', { msg: 'deploying' })
    expect(env?.channel).toBe('system')
    expect(serverAEvents).toHaveLength(4)
    expect(nodeBReceived).toHaveLength(3)

    await Promise.all([nodeAFanout.close(), nodeBFanout.close()])
  })
})
