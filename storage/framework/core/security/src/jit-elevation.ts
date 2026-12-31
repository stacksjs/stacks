import { randomUUID } from 'node:crypto'

export type JitGrantStatus = 'pending_approval' | 'active' | 'expired' | 'revoked'

export interface JitElevationGrant {
  id: string
  actorId: string
  scope: string
  reason: string
  ticketId: string | null
  requireDualApproval: boolean
  approvedBy: string | null
  status: JitGrantStatus
  createdAt: string
  expiresAt: string
  revokedAt: string | null
  revokedBy: string | null
  revokeReason: string | null
}

export interface RequestJitElevationInput {
  actorId: string
  scope: string
  reason: string
  ticketId?: string | null
  ttlSeconds?: number
  requireDualApproval?: boolean
  nowMs?: number
}

export interface JitElevationOptions {
  maxTtlSeconds?: number
  defaultTtlSeconds?: number
}

export interface JitElevationManager {
  requestElevation: (input: RequestJitElevationInput) => JitElevationGrant
  approveElevation: (grantId: string, approverId: string, nowMs?: number) => JitElevationGrant
  revokeElevation: (grantId: string, revokedBy: string, reason?: string, nowMs?: number) => JitElevationGrant
  isElevated: (actorId: string, scope: string, nowMs?: number) => boolean
  listActive: (nowMs?: number) => JitElevationGrant[]
  auditLog: (nowMs?: number) => JitElevationGrant[]
}

export function createJitElevationManager(options: JitElevationOptions = {}): JitElevationManager {
  const maxTtlSeconds = options.maxTtlSeconds ?? 1800
  const defaultTtlSeconds = options.defaultTtlSeconds ?? 900
  const grants = new Map<string, JitElevationGrant>()

  function refreshStatus(grant: JitElevationGrant, nowMs: number): JitElevationGrant {
    if ((grant.status === 'active' || grant.status === 'pending_approval') && nowMs >= Date.parse(grant.expiresAt)) {
      grant.status = 'expired'
    }

    return grant
  }

  function requestElevation(input: RequestJitElevationInput): JitElevationGrant {
    if (!input.reason || input.reason.trim().length < 6) {
      throw new Error('Break-glass elevation requires a descriptive reason (min 6 characters)')
    }

    const nowMs = input.nowMs ?? Date.now()
    const ttl = Math.max(60, Math.min(maxTtlSeconds, input.ttlSeconds ?? defaultTtlSeconds))
    const requireDualApproval = input.requireDualApproval ?? true
    const grant: JitElevationGrant = {
      id: `jit_${randomUUID().slice(0, 12)}`,
      actorId: input.actorId.trim(),
      scope: input.scope.trim(),
      reason: input.reason.trim(),
      ticketId: input.ticketId ? input.ticketId.trim() : null,
      requireDualApproval,
      approvedBy: requireDualApproval ? null : input.actorId.trim(),
      status: requireDualApproval ? 'pending_approval' : 'active',
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttl * 1000).toISOString(),
      revokedAt: null,
      revokedBy: null,
      revokeReason: null,
    }
    grants.set(grant.id, grant)
    return { ...grant }
  }

  function approveElevation(grantId: string, approverId: string, nowMs = Date.now()): JitElevationGrant {
    const grant = grants.get(grantId)
    if (!grant) throw new Error(`Unknown JIT grant: ${grantId}`)

    refreshStatus(grant, nowMs)

    if (grant.status !== 'pending_approval') {
      throw new Error(`Cannot approve JIT grant in status ${grant.status}`)
    }

    if (approverId.trim().toLowerCase() === grant.actorId.trim().toLowerCase()) {
      throw new Error('Dual-approval elevation cannot be self-approved')
    }

    grant.approvedBy = approverId.trim()
    grant.status = 'active'
    return { ...grant }
  }

  function revokeElevation(grantId: string, revokedBy: string, reason = 'manual_revocation', nowMs = Date.now()): JitElevationGrant {
    const grant = grants.get(grantId)
    if (!grant) throw new Error(`Unknown JIT grant: ${grantId}`)

    grant.status = 'revoked'
    grant.revokedAt = new Date(nowMs).toISOString()
    grant.revokedBy = revokedBy.trim()
    grant.revokeReason = reason.trim()
    return { ...grant }
  }

  function isElevated(actorId: string, scope: string, nowMs = Date.now()): boolean {
    for (const grant of grants.values()) {
      refreshStatus(grant, nowMs)

      if (grant.status === 'active' && grant.actorId === actorId && (grant.scope === scope || grant.scope === '*')) {
        return true
      }
    }

    return false
  }

  function listActive(nowMs = Date.now()): JitElevationGrant[] {
    const out: JitElevationGrant[] = []

    for (const grant of grants.values()) {
      refreshStatus(grant, nowMs)
      if (grant.status === 'active') out.push({ ...grant })
    }

    return out
  }

  function auditLog(nowMs = Date.now()): JitElevationGrant[] {
    return [...grants.values()].map(g => ({ ...refreshStatus(g, nowMs) }))
  }

  return {
    requestElevation,
    approveElevation,
    revokeElevation,
    isElevated,
    listActive,
    auditLog,
  }
}
