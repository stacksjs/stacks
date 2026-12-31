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
  maxTenants?: number
  heartbeatIntervalMs?: number
  maxDurationMs?: number
  sanitizePayload?: (data: unknown) => unknown
  persistence?: PersistentSseRingBuffer
}

export interface SseSubscriber {
  id: string
  tenantId: string
  userId?: string
  tokenId?: string
  send: (chunk: string) => void
  close: () => void
}

export interface SseChannelHub {
  publish: (tenantId: string, event: string, data: unknown) => SseEventMessage
  createResponse: (
    tenantId: string,
    options?: { lastEventId?: string | null, signal?: AbortSignal, userId?: string, tokenId?: string, maxDurationMs?: number },
  ) => Response
  closeForUser: (userId: string, options?: { tenantId?: string, tokenId?: string }) => number
  subscriberCount: (tenantId?: string) => number
  recentEvents: (tenantId: string, afterEventId?: string | null) => SseEventMessage[]
}

export function formatSseFrame(message: SseEventMessage): string {
  const safeId = String(message.id ?? '').replace(/[\r\n]/g, '')
  const safeEvent = String(message.event ?? 'message').replace(/[\r\n]/g, '')
  const serialized = JSON.stringify(message.data === undefined ? null : message.data)
  const payload = serialized === undefined ? 'null' : serialized
  return `id: ${safeId}\nevent: ${safeEvent}\ndata: ${payload}\n\n`
}

export function createSseChannelHub(options: SseHubOptions = {}): SseChannelHub {
  const maxBuffer = Math.max(1, options.maxBufferPerTenant ?? 50)
  const maxSubs = Math.max(1, options.maxSubscribersPerTenant ?? 25)
  const maxTenants = Math.max(1, options.maxTenants ?? 5_000)
  const heartbeatMs = Math.max(5_000, options.heartbeatIntervalMs ?? 25_000)
  const defaultMaxDurationMs = options.maxDurationMs !== undefined && Number.isFinite(options.maxDurationMs) && options.maxDurationMs > 0
    ? Math.floor(options.maxDurationMs)
    : null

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
    const safeData = options.sanitizePayload ? options.sanitizePayload(data) : data
    let msg: SseEventMessage

    if (options.persistence) {
      const persisted = options.persistence.append(tenantId, event, safeData)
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
        data: safeData,
        timestamp: new Date().toISOString(),
      }
      const buf = buffers.get(tenantId) ?? []
      buf.push(msg)
      if (buf.length > maxBuffer)
        buf.splice(0, buf.length - maxBuffer)
      if (buffers.has(tenantId))
        buffers.delete(tenantId)
      buffers.set(tenantId, buf)

      while (buffers.size > maxTenants) {
        const oldestKey = buffers.keys().next().value
        if (oldestKey === undefined) break

        buffers.delete(oldestKey)
      }
    }

    const frame = formatSseFrame(msg)
    const subs = subscribers.get(tenantId)

    if (subs) {
      for (const sub of [...subs]) {
        try {
          sub.send(frame)
        }
        catch {
          sub.close()
        }
      }
    }

    return msg
  }

  function closeForUser(userId: string, closeOpts: { tenantId?: string, tokenId?: string } = {}): number {
    let closed = 0
    const targetSets = closeOpts.tenantId !== undefined
      ? [subscribers.get(closeOpts.tenantId)].filter((s): s is Set<SseSubscriber> => Boolean(s))
      : [...subscribers.values()]

    for (const set of targetSets) {
      for (const sub of [...set]) {
        if (sub.userId !== userId)
          continue
        if (closeOpts.tokenId !== undefined && sub.tokenId !== closeOpts.tokenId)
          continue

        sub.close()
        closed += 1
      }
    }

    return closed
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
    opts: { lastEventId?: string | null, signal?: AbortSignal, userId?: string, tokenId?: string, maxDurationMs?: number } = {},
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
    let maxDurationTimer: ReturnType<typeof setTimeout> | null = null
    let registered: SseSubscriber | null = null
    let abortHandler: (() => void) | null = null
    const safeTenantLabel = String(tenantId).replace(/[\r\n]/g, '')
    const effectiveMaxDurationMs = opts.maxDurationMs !== undefined && Number.isFinite(opts.maxDurationMs) && opts.maxDurationMs > 0
      ? Math.floor(opts.maxDurationMs)
      : defaultMaxDurationMs

    const cleanup = (): void => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = null
      }

      if (maxDurationTimer) {
        clearTimeout(maxDurationTimer)
        maxDurationTimer = null
      }

      if (abortHandler && opts.signal) {
        opts.signal.removeEventListener('abort', abortHandler)
        abortHandler = null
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

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (chunk: string): void => {
          controller.enqueue(encoder.encode(chunk))
        }
        const close = (): void => {
          cleanup()

          try {
            controller.close()
          }
          catch {}
        }

        if (opts.signal?.aborted) {
          close()
          return
        }

        registered = {
          id: `sub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          tenantId,
          ...(opts.userId !== undefined ? { userId: opts.userId } : {}),
          ...(opts.tokenId !== undefined ? { tokenId: opts.tokenId } : {}),
          send,
          close,
        }
        let set = subscribers.get(tenantId)

        if (!set) {
          set = new Set<SseSubscriber>()
          subscribers.set(tenantId, set)
        }

        set.add(registered)

        send(`retry: 5000\n: connected tenant=${safeTenantLabel}\n\n`)

        if (opts.lastEventId) {
          for (const missed of recentEvents(tenantId, opts.lastEventId))
            send(formatSseFrame(missed))
        }

        heartbeatTimer = setInterval(() => {
          try {
            send(`: keep-alive ${new Date().toISOString()}\n\n`)
          }
          catch {
            close()
          }
        }, heartbeatMs)

        if (effectiveMaxDurationMs !== null) {
          maxDurationTimer = setTimeout(() => {
            try {
              send(': max-duration reached; please reconnect\n\n')
            }
            catch {}
            close()
          }, effectiveMaxDurationMs)
        }

        if (opts.signal) {
          abortHandler = close
          opts.signal.addEventListener('abort', close, { once: true })
        }
      },
      cancel() {
        cleanup()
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
    closeForUser,
    subscriberCount,
    recentEvents,
  }
}
