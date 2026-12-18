import type { PersistentSseRingBuffer } from './persistent-sse'

/**
 * Zero-dependency tenant-scoped Server-Sent Events (SSE) hub.
 *
 * Provides per-tenant event fan-out, bounded `Last-Event-ID` ring-buffer
 * replay on reconnect (with optional crash-resilient SQLite persistence via
 * `PersistentSseRingBuffer`), heartbeat keep-alives, and per-tenant subscriber caps
 * without requiring Redis or an external WebSocket server.
 */

export interface SseEventMessage {
  id: string
  event: string
  data: unknown
  timestamp: string
}

export interface SseHubOptions {
  maxBufferPerTenant?: number
  maxSubscribersPerTenant?: number
  heartbeatIntervalMs?: number
  persistence?: PersistentSseRingBuffer
}

export interface SseSubscriber {
  id: string
  tenantId: string
  send: (chunk: string) => void
  close: () => void
}

export interface SseChannelHub {
  publish: (tenantId: string, event: string, data: unknown) => SseEventMessage
  createResponse: (tenantId: string, options?: { lastEventId?: string | null, signal?: AbortSignal }) => Response
  subscriberCount: (tenantId?: string) => number
  recentEvents: (tenantId: string, afterEventId?: string | null) => SseEventMessage[]
}

export function formatSseFrame(message: SseEventMessage): string {
  const safeEvent = message.event.replace(/[\r\n]/g, '')
  const payload = JSON.stringify(message.data)
  return `id: ${message.id}\nevent: ${safeEvent}\ndata: ${payload}\n\n`
}

export function createSseChannelHub(options: SseHubOptions = {}): SseChannelHub {
  const maxBuffer = Math.max(1, options.maxBufferPerTenant ?? 50)
  const maxSubs = Math.max(1, options.maxSubscribersPerTenant ?? 25)
  const heartbeatMs = Math.max(5_000, options.heartbeatIntervalMs ?? 25_000)

  const buffers = new Map<string, SseEventMessage[]>()
  const subscribers = new Map<string, Set<SseSubscriber>>()
  let seq = 0

  function recentEvents(tenantId: string, afterEventId?: string | null): SseEventMessage[] {
    if (options.persistence) {
      return options.persistence.replayAfter(tenantId, afterEventId).map(item => ({
        id: item.id,
        event: item.event,
        data: item.data,
        timestamp: item.timestamp,
      }))
    }
    const list = buffers.get(tenantId) ?? []
    if (!afterEventId)
      return [...list]
    const idx = list.findIndex(item => item.id === afterEventId)
    return idx === -1 ? [...list] : list.slice(idx + 1)
  }

  function publish(tenantId: string, event: string, data: unknown): SseEventMessage {
    let msg: SseEventMessage
    if (options.persistence) {
      const persisted = options.persistence.append(tenantId, event, data)
      msg = {
        id: persisted.id,
        event: persisted.event,
        data: persisted.data,
        timestamp: persisted.timestamp,
      }
    }
    else {
      seq += 1
      msg = {
        id: `${Date.now()}-${seq}`,
        event,
        data,
        timestamp: new Date().toISOString(),
      }
      const buf = buffers.get(tenantId) ?? []
      buf.push(msg)
      if (buf.length > maxBuffer)
        buf.splice(0, buf.length - maxBuffer)
      buffers.set(tenantId, buf)
    }

    const frame = formatSseFrame(msg)
    const subs = subscribers.get(tenantId)
    if (subs) {
      for (const sub of [...subs]) {
        try {
          sub.send(frame)
        }
        catch {
          subs.delete(sub)
        }
      }
    }
    return msg
  }

  function subscriberCount(tenantId?: string): number {
    if (tenantId !== undefined)
      return subscribers.get(tenantId)?.size ?? 0
    let total = 0
    for (const set of subscribers.values())
      total += set.size
    return total
  }

  function createResponse(
    tenantId: string,
    opts: { lastEventId?: string | null, signal?: AbortSignal } = {},
  ): Response {
    const existing = subscribers.get(tenantId)
    if (existing && existing.size >= maxSubs) {
      return Response.json(
        { ok: false, error: 'too_many_streams', message: 'Maximum concurrent SSE streams reached for tenant.' },
        { status: 429, headers: { 'Cache-Control': 'private, no-store' } },
      )
    }

    const encoder = new TextEncoder()
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null
    let registered: SseSubscriber | null = null

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (chunk: string): void => {
          controller.enqueue(encoder.encode(chunk))
        }
        const cleanup = (): void => {
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer)
            heartbeatTimer = null
          }
          if (registered) {
            const set = subscribers.get(tenantId)
            if (set) {
              set.delete(registered)
              if (set.size === 0)
                subscribers.delete(tenantId)
            }
            registered = null
          }
        }
        const close = (): void => {
          cleanup()
          try {
            controller.close()
          }
          catch {}
        }

        registered = {
          id: `sub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          tenantId,
          send,
          close,
        }
        let set = subscribers.get(tenantId)
        if (!set) {
          set = new Set<SseSubscriber>()
          subscribers.set(tenantId, set)
        }
        set.add(registered)

        send(`retry: 5000\n: connected tenant=${tenantId}\n\n`)
        if (opts.lastEventId) {
          for (const missed of recentEvents(tenantId, opts.lastEventId))
            send(formatSseFrame(missed))
        }

        heartbeatTimer = setInterval(() => {
          try {
            send(`: keep-alive ${new Date().toISOString()}\n\n`)
          }
          catch {
            cleanup()
          }
        }, heartbeatMs)

        if (opts.signal)
          opts.signal.addEventListener('abort', close, { once: true })
      },
      cancel() {
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer)
          heartbeatTimer = null
        }
        if (registered) {
          const set = subscribers.get(tenantId)
          if (set) {
            set.delete(registered)
            if (set.size === 0)
              subscribers.delete(tenantId)
          }
          registered = null
        }
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'private, no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    })
  }

  return {
    publish,
    createResponse,
    subscriberCount,
    recentEvents,
  }
}
