/**
 * Explicit multi-tenant scope resolution helpers.
 *
 * Eliminates a common multi-tenant bug where one query honors a caller's
 * `requestedTenantId` while a sibling summary query falls back to `ownedIds[0]`,
 * mixing rows and IDs across two tenants owned by the same user.
 */

export function normalizeTenantIds(ids: readonly unknown[]): number[] {
  const out: number[] = []
  const seen = new Set<number>()

  for (const raw of ids) {
    const n = Number(raw)

    if (Number.isSafeInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n)
      out.push(n)
    }
  }

  return out
}

/**
 * Resolves the active tenant ID from a verified list of owned tenant IDs.
 * If `requestedTenantId` is provided and owned, returns it; if `strict` is
 * true and an unowned ID was requested, returns `null` instead of falling back.
 */
export function resolveScopedTenantId(
  ownedTenantIds: readonly unknown[],
  requestedTenantId?: unknown,
  options: { strict?: boolean } = {},
): number | null {
  const owned = normalizeTenantIds(ownedTenantIds)
  if (owned.length === 0)
    return null

  const requested = requestedTenantId !== undefined && requestedTenantId !== null && String(requestedTenantId).trim() !== ''
    ? Number(requestedTenantId)
    : null

  if (requested !== null) {
    if (Number.isSafeInteger(requested) && owned.includes(requested))
      return requested
    if (options.strict)
      return null
  }

  return owned[0] ?? null
}

export function assertTenantAccess(ownedTenantIds: readonly unknown[], targetTenantId: unknown): number {
  const owned = normalizeTenantIds(ownedTenantIds)
  const target = Number(targetTenantId)
  if (!Number.isSafeInteger(target) || target <= 0 || !owned.includes(target))
    throw new Error('Requested tenant is outside the authenticated user scope.')

  return target
}
