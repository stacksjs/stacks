import type { SqliteKvStore } from './sqlite-store'
import { randomUUID } from 'node:crypto'

/**
 * Generalized Multi-Tenant Delegated RBAC Evaluator & Durable Grant Store.
 *
 * Combines direct tenant ownership with time-bounded, resource-ID-scoped
 * collaborator grants so SaaS, cooperative, and field-operations apps enforce
 * least-privilege access uniformly.
 */

export interface DelegatedTenantGrant {
  id?: string
  tenantId: number
  subjectEmail?: string
  role: string
  resourceIds?: number[] | null
  expiresAt?: string | null
  revokedAt?: string | null
  createdAt?: string
  grantedBy?: string
}

export interface StoredDelegatedTenantGrant extends DelegatedTenantGrant {
  id: string
  subjectEmail: string
  createdAt: string
}

export interface DelegatedGrantStore {
  listForTenant: (tenantId: number, options?: { includeRevoked?: boolean, nowMs?: number }) => StoredDelegatedTenantGrant[]
  listForSubject: (subjectEmail: string, options?: { includeRevoked?: boolean, nowMs?: number }) => StoredDelegatedTenantGrant[]
  grant: (input: {
    tenantId: number
    subjectEmail: string
    role: string
    resourceIds?: number[] | null
    expiresAt?: string | null
    grantedBy?: string
    nowMs?: number
  }) => StoredDelegatedTenantGrant
  revoke: (tenantId: number, grantId: string, nowMs?: number) => StoredDelegatedTenantGrant | null
}

export interface DelegatedAccessDecision {
  allowed: boolean
  via: 'owner' | 'delegated' | 'denied'
  role: string | null
  reason?: string
}

function isGrantExpired(expiresAt: string | null | undefined, nowMs: number): boolean {
  if (!expiresAt)
    return false

  const ms = Date.parse(expiresAt)
  // Fail closed on malformed/unparseable expiration timestamps.
  return !Number.isFinite(ms) || ms <= nowMs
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
    if (isGrantExpired(grant.expiresAt, nowMs))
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
    && !isGrantExpired(g.expiresAt, nowMs),
  )

  for (const grant of matching) {
    if (grant.resourceIds && grant.resourceIds.length > 0) {
      if (input.resourceId === undefined || input.resourceId === null || !grant.resourceIds.includes(input.resourceId))
        continue
    }

    const perms = Object.hasOwn(input.rolePermissions, grant.role)
      ? input.rolePermissions[grant.role]!
      : []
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

export function createDelegatedGrantStore(
  kv: SqliteKvStore,
  options: { namespace?: string, maxActiveGrantsPerTenant?: number } = {},
): DelegatedGrantStore {
  const namespace = options.namespace ?? 'delegated_rbac_grants'
  const subjectIndexNs = `${namespace}__by_subject`
  const maxActive = Math.max(1, Math.floor(options.maxActiveGrantsPerTenant ?? 100))

  function normalizeEmail(raw: string): string {
    return raw.trim().toLowerCase()
  }

  function isActive(grant: StoredDelegatedTenantGrant, nowMs: number): boolean {
    return !grant.revokedAt && !isGrantExpired(grant.expiresAt, nowMs)
  }

  return {
    listForTenant(tenantId, opts = {}): StoredDelegatedTenantGrant[] {
      const nowMs = opts.nowMs ?? Date.now()
      const all = kv.get<StoredDelegatedTenantGrant[]>(namespace, String(tenantId), nowMs) ?? []
      return opts.includeRevoked ? all : all.filter(g => isActive(g, nowMs))
    },

    listForSubject(subjectEmail, opts = {}): StoredDelegatedTenantGrant[] {
      const nowMs = opts.nowMs ?? Date.now()
      const email = normalizeEmail(subjectEmail)
      if (!email)
        return []

      const tenantIds = kv.get<number[]>(subjectIndexNs, email, nowMs) ?? []
      const results: StoredDelegatedTenantGrant[] = []

      for (const tid of tenantIds) {
        const grants = kv.get<StoredDelegatedTenantGrant[]>(namespace, String(tid), nowMs) ?? []

        for (const g of grants) {
          if (normalizeEmail(g.subjectEmail) !== email)
            continue

          if (opts.includeRevoked || isActive(g, nowMs))
            results.push(g)
        }
      }

      return results
    },

    grant(input): StoredDelegatedTenantGrant {
      const nowMs = input.nowMs ?? Date.now()
      const email = normalizeEmail(input.subjectEmail)
      if (!email || !email.includes('@')) {
        throw new RangeError('Delegated grant requires a valid subjectEmail')
      }

      if (!Number.isSafeInteger(input.tenantId) || input.tenantId <= 0) {
        throw new RangeError('Delegated grant requires a positive integer tenantId')
      }

      if (input.expiresAt !== undefined && input.expiresAt !== null && !Number.isFinite(Date.parse(input.expiresAt))) {
        throw new RangeError('Delegated grant expiresAt must be a valid ISO timestamp')
      }

      const entry: StoredDelegatedTenantGrant = {
        id: randomUUID(),
        tenantId: input.tenantId,
        subjectEmail: email,
        role: input.role.trim(),
        resourceIds: input.resourceIds ? [...input.resourceIds] : null,
        expiresAt: input.expiresAt ?? null,
        revokedAt: null,
        createdAt: new Date(nowMs).toISOString(),
        ...(input.grantedBy ? { grantedBy: input.grantedBy } : {}),
      }

      kv.transaction(() => {
        const key = String(input.tenantId)
        const existing = kv.get<StoredDelegatedTenantGrant[]>(namespace, key, nowMs) ?? []
        const activeCount = existing.filter(g => isActive(g, nowMs)).length
        if (activeCount >= maxActive) {
          throw new RangeError(`Tenant ${input.tenantId} reached max active delegated grants (${maxActive})`)
        }

        kv.set(namespace, key, [...existing, entry], null, nowMs)

        const indexed = kv.get<number[]>(subjectIndexNs, email, nowMs) ?? []

        if (!indexed.includes(input.tenantId)) {
          kv.set(subjectIndexNs, email, [...indexed, input.tenantId], null, nowMs)
        }
      })

      return entry
    },

    revoke(tenantId, grantId, nowMs: number = Date.now()): StoredDelegatedTenantGrant | null {
      return kv.transaction(() => {
        const key = String(tenantId)
        const existing = kv.get<StoredDelegatedTenantGrant[]>(namespace, key, nowMs) ?? []
        const idx = existing.findIndex(g => g.id === grantId)
        if (idx === -1)
          return null

        const target = existing[idx]!
        if (target.revokedAt)
          return target

        const updated: StoredDelegatedTenantGrant = {
          ...target,
          revokedAt: new Date(nowMs).toISOString(),
        }
        const next = [...existing]
        next[idx] = updated
        kv.set(namespace, key, next, null, nowMs)
        return updated
      })
    },
  }
}
