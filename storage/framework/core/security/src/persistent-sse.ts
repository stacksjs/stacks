import type { SqliteKvStore } from './sqlite-store'

/**
 * Crash-resilient Server-Sent Events (SSE) ring-buffer backed by `SqliteKvStore`.
 *
 * Retains the most recent `maxEventsPerTenant` events per tenant so clients
 * reconnecting with `Last-Event-ID` after a server restart or mobile dead-zone
 * recover missed alerts cleanly without requiring external Redis.
 */

export interface PersistentSseEvent<TData = Record<string, unknown>> {
  id: string
  tenantId: string
  event: string
  data: TData
  timestamp: string
}

export interface PersistentSseRingBuffer {
  append: <TData = Record<string, unknown>>(
    tenantId: string | number,
    event: string,
    data: TData,
    nowMs?: number,
  ) => PersistentSseEvent<TData>
  replayAfter: <TData = Record<string, unknown>>(
    tenantId: string | number,
    afterEventId?: string | null,
    nowMs?: number,
  ) => PersistentSseEvent<TData>[]
  list: <TData = Record<string, unknown>>(
    tenantId: string | number,
    nowMs?: number,
  ) => PersistentSseEvent<TData>[]
  clear: (tenantId: string | number) => void
}

export function createPersistentSseRingBuffer(
  kv: SqliteKvStore,
  options: { namespace?: string, maxEventsPerTenant?: number, ttlSeconds?: number } = {},
): PersistentSseRingBuffer {
  const namespace = options.namespace ?? 'sse_ring_buffer'
  const seqNamespace = `${namespace}__seq`
  const maxEvents = Math.max(5, Math.min(500, Math.floor(options.maxEventsPerTenant ?? 50)))
  const ttlSeconds = Math.max(60, Math.floor(options.ttlSeconds ?? 86_400))

  function tenantKey(tenantId: string | number): string {
    return String(tenantId)
  }

  return {
    append<TData = Record<string, unknown>>(
      tenantId: string | number,
      event: string,
      data: TData,
      nowMs: number = Date.now(),
    ): PersistentSseEvent<TData> {
      const key = tenantKey(tenantId)
      const safeEvent = event.replace(/[\r\n]/g, '')
      const runAppend = (): PersistentSseEvent<TData> => {
        const prevSeqRaw = kv.get<number>(seqNamespace, key, nowMs)
        const nextSeq = (typeof prevSeqRaw === 'number' && Number.isSafeInteger(prevSeqRaw) && prevSeqRaw >= 0 ? prevSeqRaw : 0) + 1
        kv.set(seqNamespace, key, nextSeq, null, nowMs)

        const entry: PersistentSseEvent<TData> = {
          id: `${nowMs}-${nextSeq}`,
          tenantId: key,
          event: safeEvent,
          data,
          timestamp: new Date(nowMs).toISOString(),
        }
        const existing = kv.get<PersistentSseEvent<TData>[]>(namespace, key, nowMs) ?? []
        const next = [...existing, entry]
        if (next.length > maxEvents)
          next.splice(0, next.length - maxEvents)
        kv.set(namespace, key, next, ttlSeconds, nowMs)
        return entry
      }
      return typeof kv.transaction === 'function' ? kv.transaction(runAppend) : runAppend()
    },

    replayAfter<TData = Record<string, unknown>>(
      tenantId: string | number,
      afterEventId?: string | null,
      nowMs = Date.now(),
    ): PersistentSseEvent<TData>[] {
      const list = kv.get<PersistentSseEvent<TData>[]>(namespace, tenantKey(tenantId), nowMs) ?? []
      if (!afterEventId)
        return list

      const idx = list.findIndex(item => item.id === afterEventId)
      return idx === -1 ? list : list.slice(idx + 1)
    },

    list<TData = Record<string, unknown>>(
      tenantId: string | number,
      nowMs = Date.now(),
    ): PersistentSseEvent<TData>[] {
      return kv.get<PersistentSseEvent<TData>[]>(namespace, tenantKey(tenantId), nowMs) ?? []
    },

    clear(tenantId: string | number): void {
      kv.delete(namespace, tenantKey(tenantId))
    },
  }
}
