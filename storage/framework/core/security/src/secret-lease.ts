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

export function createSecretLeaseManager(options: { defaultTtlMs?: number, maxTtlMs?: number, maxLeases?: number } = {}): SecretLeaseManager {
  const rawDefault = typeof options.defaultTtlMs === 'number' && Number.isFinite(options.defaultTtlMs) ? options.defaultTtlMs : 15 * 60_000
  const rawMax = typeof options.maxTtlMs === 'number' && Number.isFinite(options.maxTtlMs) ? options.maxTtlMs : 4 * 3_600_000
  const defaultTtlMs = Math.max(1000, rawDefault)
  const maxTtlMs = Math.max(defaultTtlMs, rawMax)
  const maxLeases = Math.max(100, Math.floor(options.maxLeases ?? 10_000))
  const leases = new Map<string, SecretLease>()

  function prune(nowMs: number): void {
    for (const [id, lease] of leases.entries()) {
      if (lease.revoked || nowMs >= lease.expiresAtMs)
        leases.delete(id)
    }

    while (leases.size >= maxLeases) {
      const oldest = leases.keys().next().value
      if (oldest === undefined) break

      leases.delete(oldest)
    }
  }

  function issueLease(input: {
    prefix: string
    subjectId: string
    scope: string
    ttlMs?: number
    nowMs?: number
  }): SecretLease {

    const now = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now()
    const rawTtl = typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) ? input.ttlMs : defaultTtlMs
    const ttl = Math.max(1000, Math.min(maxTtlMs, rawTtl))
    if (leases.size >= maxLeases)
      prune(now)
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
    const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now()
    const lease = leases.get(leaseId)
    if (!lease) return false

    if (lease.revoked || safeNow >= lease.expiresAtMs) {
      leases.delete(leaseId)
      return false
    }

    return true
  }

  function renewLease(leaseId: string, extendMs = defaultTtlMs, nowMs = Date.now()): SecretLease | null {
    const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now()
    const safeExtend = Number.isFinite(extendMs) ? extendMs : defaultTtlMs
    const lease = leases.get(leaseId)
    if (!lease || lease.revoked || safeNow >= lease.expiresAtMs) return null

    lease.expiresAtMs = Math.min(lease.maxExpiresAtMs, safeNow + Math.max(1000, safeExtend))
    return { ...lease }
  }

  function revokeLease(leaseId: string): boolean {
    const lease = leases.get(leaseId)
    if (!lease) return false

    lease.revoked = true
    leases.delete(leaseId)
    return true
  }

  function revokeByPrefix(prefix: string): number {
    const clean = String(prefix ?? '').trim()
    if (clean.length < 2) {
      throw new RangeError('revokeByPrefix requires a prefix of at least 2 characters')
    }

    let count = 0

    for (const [id, lease] of leases.entries()) {
      if (!lease.revoked && lease.prefix.startsWith(clean)) {
        lease.revoked = true
        leases.delete(id)
        count += 1
      }
    }

    return count
  }

  function activeCount(nowMs = Date.now()): number {
    const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now()
    prune(safeNow)
    return leases.size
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
