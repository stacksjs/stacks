/**
 * Generalized Multi-Tenant Delegated RBAC Evaluator.
 *
 * Combines direct tenant ownership with time-bounded, resource-ID-scoped
 * collaborator grants so SaaS, cooperative, and field-operations apps enforce
 * least-privilege access uniformly.
 */

export interface DelegatedTenantGrant {
  tenantId: number
  role: string
  resourceIds?: number[] | null
  expiresAt?: string | null
  revokedAt?: string | null
}

export interface DelegatedAccessDecision {
  allowed: boolean
  via: 'owner' | 'delegated' | 'denied'
  role: string | null
  reason?: string
}

export function mergeAccessibleTenantIds(
  ownedTenantIds: readonly number[],
  grants: readonly DelegatedTenantGrant[],
  now: Date = new Date(),
): number[] {
  const nowMs = now.getTime()
  const out = new Set<number>()
  for (const id of ownedTenantIds) {
    if (Number.isSafeInteger(id) && id > 0)
      out.add(id)
  }
  for (const grant of grants) {
    if (grant.revokedAt)
      continue
    if (grant.expiresAt && new Date(grant.expiresAt).getTime() <= nowMs)
      continue
    if (Number.isSafeInteger(grant.tenantId) && grant.tenantId > 0)
      out.add(grant.tenantId)
  }
  return [...out]
}

export function evaluateDelegatedAccess(input: {
  tenantId: number
  permission: string
  resourceId?: number | null
  ownedTenantIds: readonly number[]
  grants: readonly DelegatedTenantGrant[]
  rolePermissions: Record<string, readonly string[]>
  now?: Date
}): DelegatedAccessDecision {
  if (input.ownedTenantIds.includes(input.tenantId))
    return { allowed: true, via: 'owner', role: 'owner' }

  const nowMs = (input.now ?? new Date()).getTime()
  const matching = input.grants.filter(g =>
    g.tenantId === input.tenantId
    && !g.revokedAt
    && (!g.expiresAt || new Date(g.expiresAt).getTime() > nowMs),
  )

  for (const grant of matching) {
    if (grant.resourceIds && grant.resourceIds.length > 0 && input.resourceId && !grant.resourceIds.includes(input.resourceId))
      continue
    const perms = input.rolePermissions[grant.role] ?? []
    if (perms.includes('*') || perms.includes(input.permission))
      return { allowed: true, via: 'delegated', role: grant.role }
  }

  return {
    allowed: false,
    via: 'denied',
    role: null,
    reason: `Missing permission "${input.permission}" for tenant ${input.tenantId}.`,
  }
}
