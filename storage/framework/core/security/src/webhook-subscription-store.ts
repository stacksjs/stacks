import type { SqliteKvStore } from './sqlite-store'
import { randomBytes, randomUUID } from 'node:crypto'

/**
 * Durable tenant-scoped webhook subscription, delivery receipt, and
 * circuit-breaker store backed by `SqliteKvStore`.
 */

export interface StoredWebhookSubscription {
  id: string
  tenantId: string
  url: string
  events: string[]
  secret: string
  enabled: boolean
  consecutiveFailures: number
  circuitOpenedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface StoredWebhookDeliveryReceipt {
  id: string
  subscriptionId: string
  tenantId: string
  event: string
  statusCode: number | null
  ok: boolean
  error?: string
  durationMs: number
  deliveredAt: string
}

export interface WebhookSubscriptionStore {
  create: (input: {
    tenantId: string | number
    url: string
    events: string[]
    secret?: string
    nowMs?: number
  }) => StoredWebhookSubscription
  list: (tenantId: string | number) => StoredWebhookSubscription[]
  remove: (tenantId: string | number, subscriptionId: string) => boolean
  recordDelivery: (
    tenantId: string | number,
    receipt: Omit<StoredWebhookDeliveryReceipt, 'id' | 'tenantId' | 'deliveredAt'> & { deliveredAt?: string },
    nowMs?: number,
  ) => StoredWebhookDeliveryReceipt
  listDeliveries: (tenantId: string | number, limit?: number) => StoredWebhookDeliveryReceipt[]
}

export function createWebhookSubscriptionStore(
  kv: SqliteKvStore,
  options: {
    namespace?: string
    maxSubscriptionsPerTenant?: number
    maxReceiptsPerTenant?: number
    circuitBreakerThreshold?: number
  } = {},
): WebhookSubscriptionStore {
  const subNs = options.namespace ?? 'webhook_subscriptions'
  const receiptNs = `${subNs}__receipts`
  const maxSubs = Math.max(1, Math.floor(options.maxSubscriptionsPerTenant ?? 25))
  const maxReceipts = Math.max(10, Math.floor(options.maxReceiptsPerTenant ?? 100))
  const breakerThreshold = Math.max(2, Math.floor(options.circuitBreakerThreshold ?? 5))

  function tenantKey(tenantId: string | number): string {
    return String(tenantId)
  }

  return {
    create(input): StoredWebhookSubscription {
      const nowMs = input.nowMs ?? Date.now()
      const tKey = tenantKey(input.tenantId)
      const parsed = new URL(input.url)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new RangeError('Webhook URL must use http:// or https://')
      }

      const events = [...new Set(input.events.map(e => e.trim()).filter(Boolean))]
      if (events.length === 0) {
        throw new RangeError('Webhook subscription requires at least one event')
      }

      const nowIso = new Date(nowMs).toISOString()
      const sub: StoredWebhookSubscription = {
        id: randomUUID(),
        tenantId: tKey,
        url: parsed.toString(),
        events,
        secret: input.secret?.trim() || `whsec_${randomBytes(24).toString('base64url')}`,
        enabled: true,
        consecutiveFailures: 0,
        circuitOpenedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      }

      kv.transaction(() => {
        const list = kv.get<StoredWebhookSubscription[]>(subNs, tKey, nowMs) ?? []
        if (list.length >= maxSubs) {
          throw new RangeError(`Tenant ${tKey} reached max webhook subscriptions (${maxSubs})`)
        }

        kv.set(subNs, tKey, [...list, sub], null, nowMs)
      })
      return sub
    },

    list(tenantId): StoredWebhookSubscription[] {
      return kv.get<StoredWebhookSubscription[]>(subNs, tenantKey(tenantId)) ?? []
    },

    remove(tenantId, subscriptionId): boolean {
      const tKey = tenantKey(tenantId)
      return kv.transaction(() => {
        const list = kv.get<StoredWebhookSubscription[]>(subNs, tKey) ?? []
        const next = list.filter(item => item.id !== subscriptionId)
        if (next.length === list.length)
          return false

        kv.set(subNs, tKey, next)
        return true
      })
    },

    recordDelivery(tenantId, input, nowMs: number = Date.now()): StoredWebhookDeliveryReceipt {
      const tKey = tenantKey(tenantId)
      const nowIso = input.deliveredAt ?? new Date(nowMs).toISOString()
      const receipt: StoredWebhookDeliveryReceipt = {
        id: randomUUID(),
        tenantId: tKey,
        subscriptionId: input.subscriptionId,
        event: input.event,
        statusCode: input.statusCode,
        ok: input.ok,
        ...(input.error ? { error: input.error } : {}),
        durationMs: Number.isFinite(input.durationMs) ? Math.max(0, Math.round(input.durationMs)) : 0,
        deliveredAt: nowIso,
      }

      kv.transaction(() => {
        const receipts = kv.get<StoredWebhookDeliveryReceipt[]>(receiptNs, tKey, nowMs) ?? []
        const nextReceipts = [receipt, ...receipts].slice(0, maxReceipts)
        kv.set(receiptNs, tKey, nextReceipts, 30 * 86_400, nowMs)

        const subs = kv.get<StoredWebhookSubscription[]>(subNs, tKey, nowMs) ?? []
        const idx = subs.findIndex(s => s.id === input.subscriptionId)

        if (idx !== -1) {
          const current = subs[idx]!
          const failures = input.ok ? 0 : current.consecutiveFailures + 1
          const tripped = !input.ok && failures >= breakerThreshold
          const nextSubs = [...subs]
          nextSubs[idx] = {
            ...current,
            consecutiveFailures: failures,
            enabled: tripped ? false : current.enabled,
            circuitOpenedAt: tripped ? nowIso : (input.ok ? null : current.circuitOpenedAt),
            updatedAt: nowIso,
          }
          kv.set(subNs, tKey, nextSubs, null, nowMs)
        }
      })

      return receipt
    },

    listDeliveries(tenantId, limit: number = 50): StoredWebhookDeliveryReceipt[] {
      const safeLimit = Math.max(1, Math.min(maxReceipts, Math.floor(limit)))
      return (kv.get<StoredWebhookDeliveryReceipt[]>(receiptNs, tenantKey(tenantId)) ?? []).slice(0, safeLimit)
    },
  }
}
