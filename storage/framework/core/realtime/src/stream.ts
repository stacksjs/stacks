import { AsyncResource } from 'node:async_hooks'
import type { InvalidationBus, InvalidationNotice } from './invalidation-bus'
import { getServer, serverLifetimeSignal } from './server-instance'

export interface BroadcastStreamMetadata {
  readonly channel: string
  readonly event: string
  readonly data: unknown
}

export interface BroadcastStreamOptions {
  /** Server-selected channel names. Never take these directly from a query. */
  channels: readonly string[]
  /** Checked in the subscriber's async context on initial subscribe, data delivery, and reauthorize intervals. */
  authorize: () => boolean | Promise<boolean>
  signal?: AbortSignal
  heartbeatMs?: number
  /**
   * Minimum milliseconds between re-running `authorize()` on idle heartbeat ticks.
   * Default: 60_000 ms (avoids per-heartbeat DB authorization queries while still
   * revoking idle streams on a coarse cadence). Data events always authorize.
   */
  reauthorizeIntervalMs?: number
  maxPending?: number
  /** Opt-in metadata-only cross-worker hints; local-only callers remain unchanged. */
  invalidations?: InvalidationBus
  /** Synchronous local observation after enqueue, not remote receipt. Never mutate the chunk. */
  onEnqueue?: (chunk: Uint8Array, broadcast: BroadcastStreamMetadata | null) => void
  /** Called once after native subscription cleanup. */
  onClose?: () => void
}

const sharedStreamEncoder = new TextEncoder()
const HEARTBEAT_FRAME_BYTES = sharedStreamEncoder.encode(': heartbeat\n\n')
const CONNECTED_FRAME_BYTES = sharedStreamEncoder.encode(': connected\n\n')

type ChannelBroadcastListener = (payload: BroadcastStreamMetadata, encodedFrame: Uint8Array) => void

interface ServerChannelDispatcher {
  subscribersByChannel: Map<string, Set<ChannelBroadcastListener>>
  detachHook: (() => void) | null
}

const serverDispatchers = new WeakMap<object, ServerChannelDispatcher>()

function subscribeChannels(
  server: NonNullable<ReturnType<typeof getServer>>,
  channels: ReadonlySet<string>,
  listener: ChannelBroadcastListener,
): () => void {
  let dispatcher = serverDispatchers.get(server)
  if (!dispatcher) {
    dispatcher = {
      subscribersByChannel: new Map(),
      detachHook: null,
    }
    serverDispatchers.set(server, dispatcher)
  }

  if (!dispatcher.detachHook) {
    const active = dispatcher
    active.detachHook = server.addBroadcastHook(({ channel, event, data }) => {
      const listeners = active.subscribersByChannel.get(channel)
      if (!listeners || listeners.size === 0)
        return
      // Serialize & UTF-8 encode once per broadcast across all subscribers on this channel.
      let encoded: Uint8Array
      try {
        encoded = sharedStreamEncoder.encode(`data: ${JSON.stringify({ channel, event, data })}\n\n`)
      }
      catch {
        return
      }
      const meta: BroadcastStreamMetadata = { channel, event, data }
      for (const subscriber of [...listeners]) {
        try {
          subscriber(meta, encoded)
        }
        catch {
          // Isolate each subscriber so one failure never drops sibling listeners.
        }
      }
    })
  }

  for (const channel of channels) {
    let listeners = dispatcher.subscribersByChannel.get(channel)
    if (!listeners) {
      listeners = new Set()
      dispatcher.subscribersByChannel.set(channel, listeners)
    }
    listeners.add(listener)
  }

  let removed = false
  return () => {
    if (removed)
      return
    removed = true
    for (const channel of channels) {
      const listeners = dispatcher!.subscribersByChannel.get(channel)
      if (!listeners)
        continue
      listeners.delete(listener)
      if (listeners.size === 0)
        dispatcher!.subscribersByChannel.delete(channel)
    }
    if (dispatcher!.subscribersByChannel.size === 0 && dispatcher!.detachHook) {
      const detach = dispatcher!.detachHook
      dispatcher!.detachHook = null
      detach()
    }
  }
}

/** Authenticated SSE transport for the same engine used by emit(), channels and model broadcasts. */
export async function createBroadcastResponse(options: BroadcastStreamOptions): Promise<Response> {
  if (!options.channels.length || typeof options.authorize !== 'function') throw new Error('Broadcast streams require channels and authorization')
  const channels = new Set(options.channels), invalidations = options.invalidations
  // Broadcast hooks run in the emitter's scope; authorization belongs to the subscriber.
  const authorize = AsyncResource.bind(options.authorize, undefined, options)
  const enqueueObserver = options.onEnqueue ? AsyncResource.bind(options.onEnqueue, undefined, options) : undefined
  const closeObserver = options.onClose ? AsyncResource.bind(options.onClose, undefined, options) : undefined
  if (!await authorize()) return new Response('Unauthorized', { status: 401 })
  let lastAuthorizedAt = Date.now()
  const server = getServer()
  if (!server) throw new Error('Broadcast server not initialized')
  const lifetime = serverLifetimeSignal()
  const maxPending = options.maxPending ?? 64
  const reauthorizeIntervalMs = options.reauthorizeIntervalMs ?? 60_000
  if (
    !Number.isSafeInteger(maxPending)
    || maxPending < 1
    || maxPending > 1024
    || (options.heartbeatMs !== undefined && (!Number.isFinite(options.heartbeatMs) || options.heartbeatMs < 1))
    || (options.reauthorizeIntervalMs !== undefined && (Number.isNaN(options.reauthorizeIntervalMs) || options.reauthorizeIntervalMs < 0))
  ) {
    throw new Error('Invalid broadcast stream configuration')
  }
  let cleanup = () => {}
  let releaseInvalidations: (() => void) | undefined
  let hintDelivery: ((notice: InvalidationNotice) => void) | undefined
  let pendingResync = false, invalidationsClosed = false
  if (invalidations) {
    try {
      releaseInvalidations = await invalidations.subscribe({
        channels: [...channels], signal: options.signal,
        onInvalidate(notice) { if (hintDelivery) hintDelivery(notice); else pendingResync = true },
        onClose() { invalidationsClosed = true; cleanup() },
      })
      if (!await authorize()) { releaseInvalidations(); return new Response('Unauthorized', { status: 401 }) }
      lastAuthorizedAt = Date.now()
      if (invalidationsClosed || lifetime.aborted) { releaseInvalidations(); return new Response('Invalidation transport unavailable', { status: 503, headers: { 'Cache-Control': 'no-store' } }) }
    }
    catch { releaseInvalidations?.(); return new Response('Invalidation transport unavailable', { status: 503, headers: { 'Cache-Control': 'no-store' } }) }
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false, pending = 0
      let chain = Promise.resolve()
      let timer: ReturnType<typeof setInterval> | undefined
      let remove = () => {}
      function close() {
        if (closed) return
        closed = true; remove(); const release = releaseInvalidations; releaseInvalidations = undefined; release?.(); clearInterval(timer)
        lifetime.removeEventListener('abort', close)
        options.signal?.removeEventListener('abort', close)
        try { controller.close() } catch { /* already cancelled */ }
        try {
          const result: unknown = closeObserver?.()
          if (result !== undefined) void Promise.resolve(result).catch(() => {})
        }
        catch { /* observer failure must not interrupt cleanup */ }
      }
      function enqueue(chunk: Uint8Array, broadcast: BroadcastStreamMetadata | null = null) {
        if (closed) return
        if ((controller.desiredSize ?? 0) <= 0) { close(); return }
        // A reader may transfer the queued buffer. Never hand out shared
        // heartbeat, connected or broadcast frame storage.
        const queued = chunk.slice()
        controller.enqueue(queued)
        try {
          const result: unknown = enqueueObserver?.(queued, broadcast)
          if (result !== undefined) void Promise.resolve(result).catch(close)
        }
        catch { close() }
      }
      function deliver(chunk: Uint8Array, broadcast: BroadcastStreamMetadata | null = null, checkAuth = true) {
        if (closed) return
        if (++pending > maxPending) { close(); return }
        chain = chain.then(async () => {
          if (closed) return
          if (checkAuth) {
            if (!await authorize()) { close(); return }
            lastAuthorizedAt = Date.now()
          }
          enqueue(chunk, broadcast)
        }).catch(close).finally(() => { pending-- })
      }
      cleanup = close
      remove = subscribeChannels(server, channels, (meta, encodedFrame) => {
        deliver(encodedFrame, meta, true)
      })
      hintDelivery = (notice) => {
        const matching: string[] = []
        for (const channel of notice.channels) {
          if (channels.has(channel))
            matching.push(channel)
        }
        if (matching.length === 0)
          return
        // Coalesce multi-channel resync/invalidation notices into a single SSE chunk
        // so subscribing to > maxPending (64) channels does not kill the stream on resync.
        if (matching.length === 1) {
          const channel = matching[0]!
          const frame = sharedStreamEncoder.encode(`data: ${JSON.stringify({ channel, event: 'invalidated', data: null })}\n\n`)
          deliver(frame, { channel, event: 'invalidated', data: null }, true)
          return
        }
        const combined = matching
          .map(channel => `data: ${JSON.stringify({ channel, event: 'invalidated', data: null })}\n\n`)
          .join('')
        const frame = sharedStreamEncoder.encode(combined)
        deliver(frame, { channel: matching[0]!, event: 'invalidated', data: null }, true)
      }
      lifetime.addEventListener('abort', close, { once: true })
      enqueue(CONNECTED_FRAME_BYTES)
      if (pendingResync) hintDelivery({ channels: [...channels], reason: 'resync' })
      if (!closed) {
        timer = setInterval(() => {
          const shouldReauthorize = Date.now() - lastAuthorizedAt >= reauthorizeIntervalMs
          deliver(HEARTBEAT_FRAME_BYTES, null, shouldReauthorize)
        }, options.heartbeatMs ?? 15000)
        timer.unref?.()
        options.signal?.addEventListener('abort', close, { once: true })
        if (options.signal?.aborted) close()
      }
    },
    cancel() { cleanup() },
  }, { highWaterMark: maxPending })
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' } })
}
