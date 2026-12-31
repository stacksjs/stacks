import type { RedisClient } from 'bun'
import { randomUUID } from 'node:crypto'

export interface ClusterEnvelope {
  v: 1
  id: string
  originNodeId: string
  channel: string
  event: string
  data?: unknown
  exclude?: string | string[]
  timestamp: number
}

/**
 * Pluggable Pub/Sub transport interface for WebSocket cluster fan-out.
 *
 * Allows wiring either Bun's native Redis Pub/Sub client or an in-memory
 * test broker without requiring a live Redis server during unit tests.
 */
export interface ClusterPubSubTransport {
  connect?(): Promise<void>
  publish(topic: string, message: string): Promise<number | void>
  subscribe(topic: string, onMessage: (message: string, topic: string) => void): Promise<void>
  unsubscribe?(topic: string): Promise<void>
  close(): Promise<void>
}

export interface RedisClusterFanoutOptions {
  /** Redis connection URL (e.g. `redis://127.0.0.1:6379`). Required unless `transport` is provided. */
  redisUrl?: string
  /** Topic prefix used for Redis Pub/Sub channels (default: `'stacks:ws:cluster'`). */
  channelPrefix?: string
  /** Unique identifier for this server node (default: `randomUUID()`). */
  nodeId?: string
  /** Custom Pub/Sub transport (takes precedence over `redisUrl`). */
  transport?: ClusterPubSubTransport
  /** Maximum number of recently seen envelope IDs kept for deduplication (default: 4096). */
  maxSeenIds?: number
  /** Optional callback invoked whenever a non-local cluster envelope is received. */
  onDeliver?: (envelope: ClusterEnvelope) => void
  /** Optional error observer for async transport errors. */
  onError?: (error: Error) => void
}

export interface RedisClusterFanout {
  readonly nodeId: string
  readonly topic: string
  readonly isStarted: boolean
  /** Connect to the Pub/Sub transport and start listening for remote cluster broadcasts. */
  start(onDeliver?: (envelope: ClusterEnvelope) => void): Promise<void>
  /** Publish a channel broadcast envelope to all other nodes in the cluster. */
  emit(channel: string, event: string, data?: unknown, exclude?: string | string[]): Promise<ClusterEnvelope>
  /** Publish a user-targeted (`private-user.{userId}`) broadcast envelope across the cluster. */
  emitToUser(userId: string | number, event: string, data?: unknown, exclude?: string | string[]): Promise<ClusterEnvelope>
  /** Register an additional handler for incoming remote envelopes; returns an unsubscribe function. */
  onRemoteMessage(handler: (envelope: ClusterEnvelope) => void): () => void
  /** Unsubscribe and close the underlying transport. */
  close(): Promise<void>
}

/**
 * Shared in-memory Pub/Sub broker for multi-node cluster unit tests.
 * Create one broker and call `broker.createNodeTransport()` per simulated node.
 */
export interface MemoryClusterBroker {
  createNodeTransport(): ClusterPubSubTransport
  readonly publishedCount: number
}

export function createMemoryClusterBroker(): MemoryClusterBroker {
  const subscribers = new Map<string, Set<(message: string, topic: string) => void>>()
  let published = 0

  return {
    get publishedCount(): number {
      return published
    },
    createNodeTransport(): ClusterPubSubTransport {
      const localHandlers = new Map<string, Set<(message: string, topic: string) => void>>()
      let closed = false

      return {
        async connect(): Promise<void> {},
        async publish(topic: string, message: string): Promise<number> {
          if (closed) throw new Error('[realtime/cluster] Transport is closed')

          published++
          const listeners = subscribers.get(topic)
          if (!listeners || listeners.size === 0) return 0

          let delivered = 0

          for (const handler of [...listeners]) {
            delivered++
            handler(message, topic)
          }

          return delivered
        },
        async subscribe(topic: string, onMessage: (message: string, topic: string) => void): Promise<void> {
          if (closed) throw new Error('[realtime/cluster] Transport is closed')
          let set = subscribers.get(topic)
          if (!set) {
            set = new Set()
            subscribers.set(topic, set)
          }
          set.add(onMessage)

          let localSet = localHandlers.get(topic)
          if (!localSet) {
            localSet = new Set()
            localHandlers.set(topic, localSet)
          }
          localSet.add(onMessage)
        },
        async unsubscribe(topic: string): Promise<void> {
          const localSet = localHandlers.get(topic)
          const globalSet = subscribers.get(topic)

          if (localSet && globalSet) {
            for (const fn of localSet) globalSet.delete(fn)
          }

          localHandlers.delete(topic)
        },
        async close(): Promise<void> {
          closed = true

          for (const [topic, localSet] of localHandlers.entries()) {
            const globalSet = subscribers.get(topic)

            if (globalSet) {
              for (const fn of localSet) globalSet.delete(fn)
            }
          }

          localHandlers.clear()
        },
      }
    },
  }
}

function supportsBunRedisPubSub(): boolean {
  const client = (globalThis.Bun as unknown as { RedisClient?: { prototype?: Record<string, unknown> } } | undefined)?.RedisClient
  return Boolean(
    client?.prototype
    && ['connect', 'close', 'publish', 'subscribe', 'unsubscribe'].every(m => typeof client.prototype![m] === 'function'),
  )
}

/**
 * Native Bun Redis Pub/Sub transport using separate publisher and subscriber
 * connections (Redis requires dedicated connections once in Pub/Sub mode).
 */
export function createBunRedisClusterTransport(redisUrl: string): ClusterPubSubTransport {
  if (!supportsBunRedisPubSub()) {
    throw new Error('[realtime/cluster] Bun native RedisClient Pub/Sub is unavailable in this runtime')
  }

  const Client = globalThis.Bun.RedisClient
  const publisher: RedisClient = new Client(redisUrl)
  const subscriber: RedisClient = new Client(redisUrl)
  const activeSubscriptions = new Map<string, (message: string, topic: string) => void>()
  const subscribedTopics = new Set<string>()
  let connected = false
  let closed = false
  let connectingPromise: Promise<void> | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectAttempt = 0

  const scheduleReconnect = (): void => {
    if (closed || reconnectTimer !== null || activeSubscriptions.size === 0)
      return

    const delayMs = Math.min(15_000, 500 * (2 ** Math.min(reconnectAttempt, 5)))
    reconnectAttempt++
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (closed || activeSubscriptions.size === 0)
        return

      void ensureConnected().catch(() => {
        if (!closed && activeSubscriptions.size > 0)
          scheduleReconnect()
      })
    }, delayMs)
    ;(reconnectTimer as { unref?: () => void }).unref?.()
  }

  // Watch for subscriber disconnect so active subscriptions are automatically restored
  // even when no local publish() occurs to wake ensureConnected().
  const subWithLifecycle = subscriber as unknown as {
    onclose?: ((err?: unknown) => void) | null
    on?: (event: string, listener: (...args: unknown[]) => void) => void
  }
  const handleSubscriberClose = (): void => {
    subscribedTopics.clear()
    connected = false
    if (!closed && activeSubscriptions.size > 0)
      scheduleReconnect()
  }

  if ('onclose' in subscriber || typeof subWithLifecycle.onclose === 'undefined') {
    const prevOnClose = typeof subWithLifecycle.onclose === 'function' ? subWithLifecycle.onclose : null
    subWithLifecycle.onclose = (err?: unknown) => {
      prevOnClose?.(err)
      handleSubscriberClose()
    }
  }

  if (typeof subWithLifecycle.on === 'function') {
    subWithLifecycle.on('close', handleSubscriberClose)
  }

  async function subscribeTopicOnce(topic: string): Promise<void> {
    if (subscribedTopics.has(topic))
      return

    subscribedTopics.add(topic)

    try {
      await subscriber.subscribe(topic, (msg: string, ch: string) => {
        const handler = activeSubscriptions.get(topic)
        handler?.(msg, ch)
      })
    }
    catch (err) {
      subscribedTopics.delete(topic)
      throw err
    }
  }

  async function ensureConnected(): Promise<void> {
    if (closed) throw new Error('[realtime/cluster] Redis cluster transport is closed')
    if (connected && publisher.connected && subscriber.connected) return

    if (connectingPromise) {
      await connectingPromise
      return
    }

    connectingPromise = (async () => {
      if (!subscriber.connected)
        subscribedTopics.clear()
      await Promise.all([
        publisher.connected ? Promise.resolve() : publisher.connect(),
        subscriber.connected ? Promise.resolve() : subscriber.connect(),
      ])
      connected = true
      reconnectAttempt = 0

      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      // Re-subscribe any active topics not currently subscribed on this connection.
      for (const topic of activeSubscriptions.keys()) {
        await subscribeTopicOnce(topic)
      }
    })().finally(() => {
      connectingPromise = null
    })

    await connectingPromise
  }

  return {
    async connect(): Promise<void> {
      await ensureConnected()
    },
    async publish(topic: string, message: string): Promise<number> {
      await ensureConnected()
      return await publisher.publish(topic, message)
    },
    async subscribe(topic: string, onMessage: (message: string, topic: string) => void): Promise<void> {
      activeSubscriptions.set(topic, onMessage)
      await ensureConnected()
      await subscribeTopicOnce(topic)
    },
    async unsubscribe(topic: string): Promise<void> {
      activeSubscriptions.delete(topic)
      const wasSubscribed = subscribedTopics.delete(topic)
      if (closed || !subscriber.connected || !wasSubscribed) return

      await subscriber.unsubscribe(topic)
    },
    async close(): Promise<void> {
      if (closed) return

      closed = true
      connected = false

      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }

      activeSubscriptions.clear()
      subscribedTopics.clear()
      publisher.close()
      subscriber.close()
    },
  }
}

function isValidEnvelope(value: unknown): value is ClusterEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false

  const obj = value as Record<string, unknown>
  return (
    obj.v === 1
    && typeof obj.id === 'string'
    && obj.id.length > 0
    && typeof obj.originNodeId === 'string'
    && obj.originNodeId.length > 0
    && typeof obj.channel === 'string'
    && obj.channel.length > 0
    && typeof obj.event === 'string'
    && obj.event.length > 0
    && typeof obj.timestamp === 'number'
  )
}

/**
 * Create a Redis Pub/Sub WebSocket cluster fan-out coordinator.
 *
 * Broadcasts emitted on one node are published as JSON envelopes tagged with
 * `originNodeId`. Every remote node subscribed to the same prefix receives the
 * envelope and forwards it to its local WebSocket subscribers, while the
 * originating node drops its own echo (preventing duplicate delivery).
 */
export function createRedisClusterFanout(options: RedisClusterFanoutOptions = {}): RedisClusterFanout {
  const nodeId = options.nodeId || randomUUID()
  const channelPrefix = (options.channelPrefix || 'stacks:ws:cluster').replace(/:+$/, '')
  const topic = `${channelPrefix}:broadcast`
  const maxSeenIds = options.maxSeenIds ?? 4096

  const transport: ClusterPubSubTransport = options.transport
    ?? (options.redisUrl ? createBunRedisClusterTransport(options.redisUrl) : (() => {
      throw new Error('[realtime/cluster] createRedisClusterFanout requires either `transport` or `redisUrl`')
    })())

  const remoteListeners = new Set<(envelope: ClusterEnvelope) => void>()

  if (options.onDeliver) {
    remoteListeners.add(options.onDeliver)
  }

  const seenIds = new Set<string>()
  let starting: Promise<void> | undefined
  let started = false
  let closed = false

  function rememberId(id: string): boolean {
    if (seenIds.has(id)) return false

    if (seenIds.size >= maxSeenIds) {
      const oldest = seenIds.values().next().value
      if (oldest !== undefined) seenIds.delete(oldest)
    }

    seenIds.add(id)
    return true
  }

  function handleIncoming(rawMessage: string): void {
    if (closed) return

    let parsed: unknown

    try {
      parsed = JSON.parse(rawMessage)
    }
    catch {
      return
    }

    if (!isValidEnvelope(parsed)) return

    // Deduplicate: never re-deliver our own broadcast locally
    if (parsed.originNodeId === nodeId) return
    if (!rememberId(parsed.id)) return

    for (const listener of [...remoteListeners]) {
      try {
        listener(parsed)
      }
      catch (err) {
        options.onError?.(err instanceof Error ? err : new Error(String(err)))
      }
    }
  }

  return {
    get nodeId(): string {
      return nodeId
    },
    get topic(): string {
      return topic
    },
    get isStarted(): boolean {
      return started
    },
    async start(onDeliver?: (envelope: ClusterEnvelope) => void): Promise<void> {
      if (closed) throw new Error('[realtime/cluster] Fan-out instance has been closed')
      if (onDeliver) {
        remoteListeners.add(onDeliver)
      }
      if (started) return
      starting ??= (async () => {
        await transport.connect?.()
        if (closed) throw new Error('[realtime/cluster] Fan-out instance has been closed')

        await transport.subscribe(topic, handleIncoming)
        if (closed) throw new Error('[realtime/cluster] Fan-out instance has been closed')

        started = true
      })().finally(() => { starting = undefined })
      await starting
    },
    async emit(
      channel: string,
      event: string,
      data?: unknown,
      exclude?: string | string[],
    ): Promise<ClusterEnvelope> {
      if (closed) throw new Error('[realtime/cluster] Fan-out instance has been closed')

      const envelope: ClusterEnvelope = {
        v: 1,
        id: randomUUID(),
        originNodeId: nodeId,
        channel,
        event,
        ...(data !== undefined ? { data } : {}),
        ...(exclude !== undefined ? { exclude } : {}),
        timestamp: Date.now(),
      }
      // Our own echoes are rejected by origin. Reserve the ID window for remote messages.
      await transport.publish(topic, JSON.stringify(envelope))
      return envelope
    },
    async emitToUser(
      userId: string | number,
      event: string,
      data?: unknown,
      exclude?: string | string[],
    ): Promise<ClusterEnvelope> {
      return this.emit(`private-user.${userId}`, event, data, exclude)
    },
    onRemoteMessage(handler: (envelope: ClusterEnvelope) => void): () => void {
      remoteListeners.add(handler)
      return () => {
        remoteListeners.delete(handler)
      }
    },
    async close(): Promise<void> {
      if (closed) return

      closed = true
      started = false
      remoteListeners.clear()
      seenIds.clear()

      try {
        await transport.unsubscribe?.(topic)
      }
      finally {
        await transport.close()
      }
    },
  }
}
