import type { SqliteKvStore } from './sqlite-store'

/**
 * Crash-Safe Inbound Webhook Deduplicator & Dead-Letter Queue (DLQ) backed by `SqliteKvStore`.
 *
 * Guarantees at-most-once processing for retried inbound webhooks by recording
 * processed delivery IDs with TTL expiry, and persists failed payloads into a
 * bounded per-tenant dead-letter queue for safe replay.
 */

export interface DeadLetterEntry<TPayload = Record<string, unknown>> {
  deliveryId: string
  tenantId: string
  topic: string
  payload: TPayload
  error: string
  attempts: number
  failedAt: string
}

export function createWebhookIdempotencyGuard(
  kv: SqliteKvStore,
  options: { namespacePrefix?: string, dedupTtlSeconds?: number } = {},
) {
  const prefix = options.namespacePrefix ?? 'inbound_wh'
  const dedupNs = `${prefix}:seen`
  const dlqNs = `${prefix}:dlq`
  const dedupTtl = Math.max(60, Math.floor(options.dedupTtlSeconds ?? 86_400))

  return {
    claimDelivery(deliveryId: string, nowMs: number = Date.now()): boolean {
      const id = deliveryId.trim().slice(0, 128)
      if (!id)
        return false
      if (kv.get<{ claimedAt: number }>(dedupNs, id, nowMs))
        return false
      kv.set(dedupNs, id, { claimedAt: nowMs }, dedupTtl, nowMs)
      return true
    },

    releaseDelivery(deliveryId: string): void {
      kv.delete(dedupNs, deliveryId.trim().slice(0, 128))
    },

    enqueueDeadLetter<TPayload = Record<string, unknown>>(
      entry: Omit<DeadLetterEntry<TPayload>, 'attempts' | 'failedAt'>,
      nowMs: number = Date.now(),
    ): DeadLetterEntry<TPayload> {
      const key = `${entry.tenantId}:${entry.deliveryId}`
      const existing = kv.get<DeadLetterEntry<TPayload>>(dlqNs, key, nowMs)
      const record: DeadLetterEntry<TPayload> = {
        ...entry,
        attempts: (existing?.attempts ?? 0) + 1,
        failedAt: new Date(nowMs).toISOString(),
      }
      kv.set(dlqNs, key, record, 14 * 86_400, nowMs)
      return record
    },

    listDeadLetters<TPayload = Record<string, unknown>>(
      tenantId: string | number,
      nowMs: number = Date.now(),
    ): DeadLetterEntry<TPayload>[] {
      const p = `${String(tenantId)}:`
      return kv.list<DeadLetterEntry<TPayload>>(dlqNs, nowMs)
        .filter(item => item.key.startsWith(p))
        .map(item => item.value)
    },

    ackDeadLetter(tenantId: string | number, deliveryId: string): boolean {
      return kv.delete(dlqNs, `${String(tenantId)}:${deliveryId}`)
    },
  }
}
