import type { SqliteKvStore } from './sqlite-store'
import { createHash, randomBytes } from 'node:crypto'

/**
 * Honey-Credential / Canary Token Tripwire backed by `SqliteKvStore`.
 *
 * Plants inert, prefixed decoy tokens (`stx_canary_...` / `of_canary_...`) in
 * configs, backup archives, or honey endpoints. Any presentation immediately
 * triggers a critical intrusion alert without ever granting access.
 */

export interface CanaryTokenRecord {
  canaryId: string
  tokenHash: string
  tenantId: string
  placementLabel: string
  createdAt: string
  triggeredCount: number
  lastTriggeredAt: string | null
}

export function createCanaryTokenManager(
  kv: SqliteKvStore,
  options: { prefix?: string, namespace?: string } = {},
) {
  const prefix = options.prefix ?? 'stx_canary_'
  const namespace = options.namespace ?? 'canary_tokens'

  return {
    mintCanary(tenantId: string | number, placementLabel: string, nowMs: number = Date.now()): {
      plaintext: string
      record: CanaryTokenRecord
    } {
      const plaintext = `${prefix}${randomBytes(20).toString('base64url')}`
      const tokenHash = createHash('sha256').update(plaintext).digest('hex')
      const record: CanaryTokenRecord = {
        canaryId: `cnr-${tokenHash.slice(0, 12)}`,
        tokenHash,
        tenantId: String(tenantId),
        placementLabel: placementLabel.trim().slice(0, 120) || 'Decoy credential',
        createdAt: new Date(nowMs).toISOString(),
        triggeredCount: 0,
        lastTriggeredAt: null,
      }
      kv.set(namespace, tokenHash, record, null, nowMs)
      return { plaintext, record }
    },

    inspectPresentedToken(candidate: string, nowMs: number = Date.now()): { tripped: boolean, record?: CanaryTokenRecord } {
      const clean = candidate.trim()
      if (!clean.startsWith(prefix))
        return { tripped: false }

      const hash = createHash('sha256').update(clean).digest('hex')
      const existing = kv.get<CanaryTokenRecord>(namespace, hash, nowMs)
      if (!existing)
        return { tripped: false }

      const updated: CanaryTokenRecord = {
        ...existing,
        triggeredCount: existing.triggeredCount + 1,
        lastTriggeredAt: new Date(nowMs).toISOString(),
      }
      kv.set(namespace, hash, updated, null, nowMs)
      return { tripped: true, record: updated }
    },

    listCanaries(tenantId: string | number, nowMs: number = Date.now()): CanaryTokenRecord[] {
      const tid = String(tenantId)
      return kv.list<CanaryTokenRecord>(namespace, nowMs)
        .map(item => item.value)
        .filter(c => c.tenantId === tid)
    },
  }
}
