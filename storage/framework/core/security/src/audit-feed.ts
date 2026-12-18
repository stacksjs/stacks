import type { SqliteKvStore } from './sqlite-store'
import { createHash } from 'node:crypto'
import { scrubSecretsFromObject } from './secret-scanner'

/**
 * Secret-scrubbed, hash-chained per-tenant security audit feed backed by `SqliteKvStore`.
 *
 * Gives users and administrators a tamper-evident activity log of high-impact
 * security actions (2FA changes, API key creation/revocation, Emergency Halts,
 * device enrollment, emergency pass grants, and session revocations).
 */

export interface TenantAuditEntry {
  seq: number
  tenantId: string
  actor: string
  action: string
  target: string
  outcome: 'allow' | 'deny' | 'warn'
  ipMasked: string
  metadata: Record<string, unknown>
  timestamp: string
  previousHash: string
  entryHash: string
}

function hashAuditEntry(entry: Omit<TenantAuditEntry, 'entryHash'>): string {
  return createHash('sha256')
    .update(JSON.stringify({
      seq: entry.seq,
      tenantId: entry.tenantId,
      actor: entry.actor,
      action: entry.action,
      target: entry.target,
      outcome: entry.outcome,
      ipMasked: entry.ipMasked,
      metadata: entry.metadata,
      timestamp: entry.timestamp,
      previousHash: entry.previousHash,
    }))
    .digest('hex')
}

export function maskIpAddress(rawIp?: string | null): string {
  if (!rawIp)
    return 'unknown'
  const ip = rawIp.trim()
  if (ip.includes('.')) {
    const parts = ip.split('.')
    if (parts.length === 4)
      return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`
  }
  if (ip.includes(':')) {
    const parts = ip.split(':').filter(Boolean)
    return `${parts.slice(0, 3).join(':')}::/48`
  }
  return 'masked'
}

export function createTenantAuditFeed(
  kv: SqliteKvStore,
  options: { namespace?: string, maxEntriesPerTenant?: number } = {},
) {
  const namespace = options.namespace ?? 'tenant_audit_feed'
  const maxEntries = Math.max(20, Math.min(2000, Math.floor(options.maxEntriesPerTenant ?? 250)))

  return {
    record(
      tenantId: string | number,
      input: {
        actor: string
        action: string
        target: string
        outcome?: 'allow' | 'deny' | 'warn'
        ip?: string | null
        metadata?: Record<string, unknown>
      },
      nowMs = Date.now(),
    ): TenantAuditEntry {
      const tid = String(tenantId)
      const list = kv.get<TenantAuditEntry[]>(namespace, tid, nowMs) ?? []
      const last = list[list.length - 1]
      const seq = (last?.seq ?? 0) + 1
      const previousHash = last?.entryHash ?? 'GENESIS'
      const body: Omit<TenantAuditEntry, 'entryHash'> = {
        seq,
        tenantId: tid,
        actor: input.actor.trim().slice(0, 120) || 'system',
        action: input.action.trim().slice(0, 80) || 'unknown',
        target: input.target.trim().slice(0, 120) || 'holding',
        outcome: input.outcome ?? 'allow',
        ipMasked: maskIpAddress(input.ip),
        metadata: scrubSecretsFromObject(input.metadata ?? {}),
        timestamp: new Date(nowMs).toISOString(),
        previousHash,
      }
      const entry: TenantAuditEntry = { ...body, entryHash: hashAuditEntry(body) }
      const next = [...list, entry]
      if (next.length > maxEntries)
        next.splice(0, next.length - maxEntries)
      kv.set(namespace, tid, next, null, nowMs)
      return entry
    },

    list(tenantId: string | number, limit = 50, nowMs = Date.now()): TenantAuditEntry[] {
      const list = kv.get<TenantAuditEntry[]>(namespace, String(tenantId), nowMs) ?? []
      return list.slice(-Math.max(1, Math.min(500, Math.floor(limit)))).reverse()
    },

    verifyChain(tenantId: string | number, nowMs = Date.now()): { valid: boolean, count: number, brokenAtSeq?: number } {
      const list = kv.get<TenantAuditEntry[]>(namespace, String(tenantId), nowMs) ?? []
      for (let i = 0; i < list.length; i++) {
        const item = list[i]
        const { entryHash, ...rest } = item
        if (hashAuditEntry(rest) !== entryHash)
          return { valid: false, count: list.length, brokenAtSeq: item.seq }
        if (i > 0 && item.previousHash !== list[i - 1].entryHash)
          return { valid: false, count: list.length, brokenAtSeq: item.seq }
      }
      return { valid: true, count: list.length }
    },
  }
}
