import { randomUUID } from 'node:crypto'

export interface SecretLease {
  leaseId: string
  prefix: string
  subjectId: string
  scope: string
  issuedAtMs: number
  expiresAtMs: number
  maxExpiresAtMs: number
  revoked: boolean
}

export interface SecretLeaseManager {
  issueLease: (input: { prefix: string, subjectId: string, scope: string, ttlMs?: number, nowMs?: number }) => SecretLease
  isLeaseValid: (leaseId: string, nowMs?: number) => boolean
  renewLease: (leaseId: string, extendMs?: number, nowMs?: number) => SecretLease | null
  revokeLease: (leaseId: string) => boolean
  revokeByPrefix: (prefix: string) => number
  activeCount: (nowMs?: number) => number
}

export function createSecretLeaseManager(options: { defaultTtlMs?: number, maxTtlMs?: number } = {}): SecretLeaseManager {
  const defaultTtlMs = Math.max(1000, options.defaultTtlMs ?? 15 * 60_000)
  const maxTtlMs = Math.max(defaultTtlMs, options.maxTtlMs ?? 4 * 3_600_000)
  const leases = new Map<string, SecretLease>()

  function issueLease(input: {
    prefix: string
    subjectId: string
    scope: string
    ttlMs?: number
    nowMs?: number
  }): SecretLease {
    const now = input.nowMs ?? Date.now()
    const ttl = Math.max(1000, Math.min(maxTtlMs, input.ttlMs ?? defaultTtlMs))
    const lease: SecretLease = {
      leaseId: `ls_${input.prefix.replace(/[^a-z0-9_-]/gi, '')}_${randomUUID().slice(0, 10)}`,
      prefix: input.prefix,
      subjectId: input.subjectId,
      scope: input.scope,
      issuedAtMs: now,
      expiresAtMs: now + ttl,
      maxExpiresAtMs: now + maxTtlMs,
      revoked: false,
    }
    leases.set(lease.leaseId, lease)
    return { ...lease }
  }

  function isLeaseValid(leaseId: string, nowMs = Date.now()): boolean {
    const lease = leases.get(leaseId)
    return Boolean(lease && !lease.revoked && nowMs < lease.expiresAtMs)
  }

  function renewLease(leaseId: string, extendMs = defaultTtlMs, nowMs = Date.now()): SecretLease | null {
    const lease = leases.get(leaseId)
    if (!lease || lease.revoked || nowMs >= lease.expiresAtMs) return null
    lease.expiresAtMs = Math.min(lease.maxExpiresAtMs, nowMs + Math.max(1000, extendMs))
    return { ...lease }
  }

  function revokeLease(leaseId: string): boolean {
    const lease = leases.get(leaseId)
    if (!lease) return false
    lease.revoked = true
    return true
  }

  function revokeByPrefix(prefix: string): number {
    let count = 0
    for (const lease of leases.values()) {
      if (!lease.revoked && lease.prefix.startsWith(prefix)) {
        lease.revoked = true
        count += 1
      }
    }
    return count
  }

  function activeCount(nowMs = Date.now()): number {
    return [...leases.values()].filter(l => !l.revoked && nowMs < l.expiresAtMs).length
  }

  return {
    issueLease,
    isLeaseValid,
    renewLease,
    revokeLease,
    revokeByPrefix,
    activeCount,
  }
}
