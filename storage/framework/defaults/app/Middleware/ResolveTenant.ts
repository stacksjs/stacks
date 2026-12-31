import type { EnhancedRequest, MiddlewareHandler } from '@stacksjs/bun-router'
import type { TenantId } from '@stacksjs/orm'
import { resolveMembershipForUser, tenantNamesForUser } from '@stacksjs/auth'
import { authenticatedUser } from '@stacksjs/auth/middleware'
import { HttpError } from '@stacksjs/error-handling'
import { Tenancy } from '@stacksjs/orm'
import { Middleware } from '@stacksjs/router'

const SAFE_TENANT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/
const IGNORED_SUBDOMAINS = new Set(['www', 'api', 'app', 'admin', 'mail'])

export interface TenantMiddlewareRequest {
  url?: string
  header?: (name: string) => string | null | undefined
  headers?: Headers
  _authenticatedUser?: unknown
  _trustedTenantHeader?: boolean
  _middlewareParams?: Record<string, string | undefined>
  _tenantId?: TenantId
}

function readHeader(request: TenantMiddlewareRequest | null | undefined, name: string): string | null {
  const value = (typeof request?.header === 'function' && request.header(name))
    || request?.headers?.get?.(name)
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function normalizeTenantValue(raw: unknown): TenantId | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0)
    return raw

  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed || !SAFE_TENANT_ID_RE.test(trimmed))
      return null

    return trimmed
  }

  return null
}

/**
 * Extract a tenant slug from the request's Host header or URL hostname.
 *
 * Examples:
 * - `acme.example.com` -> `'acme'`
 * - `acme.localhost:3000` -> `'acme'`
 * - `www.example.com`, `example.com`, `localhost`, `127.0.0.1` -> `null`
 */
export function extractSubdomainTenant(request: TenantMiddlewareRequest | null | undefined): string | null {
  const hostHeader = readHeader(request, 'host')
  let hostname = hostHeader ?? ''

  if (!hostname && typeof request?.url === 'string') {
    try {
      hostname = new URL(request.url).hostname
    }
    catch {
      return null
    }
  }

  // Strip port & IPv6 brackets
  hostname = hostname.toLowerCase().trim()
  if (hostname.startsWith('['))
    return null

  const colonIdx = hostname.indexOf(':')
  if (colonIdx !== -1)
    hostname = hostname.slice(0, colonIdx)

  if (!hostname || hostname === 'localhost' || IPV4_RE.test(hostname))
    return null

  const parts = hostname.split('.').filter(Boolean)
  // `acme.localhost` -> 2 parts with localhost TLD
  if (parts.length === 2 && parts[1] === 'localhost') {
    const sub = parts[0]!
    return !IGNORED_SUBDOMAINS.has(sub) && SAFE_TENANT_ID_RE.test(sub) ? sub : null
  }

  // Standard domain requires at least 3 labels (`sub.domain.tld`)
  if (parts.length < 3)
    return null

  const candidate = parts[0]!
  if (!candidate || IGNORED_SUBDOMAINS.has(candidate) || !SAFE_TENANT_ID_RE.test(candidate))
    return null

  return candidate
}

const SUPERADMIN_ROLES = new Set(['superadmin', 'super-admin', 'platform-admin'])

function collectUserTenantIds(user: Record<string, unknown>): Set<string> {
  const allowed = new Set<string>()
  const directFields = [
    user.tenant_id,
    user.tenantId,
    user.current_team_id,
    user.currentTeamId,
    user.team_id,
    user.teamId,
  ]

  for (const raw of directFields) {
    const normalized = normalizeTenantValue(raw)
    if (normalized !== null)
      allowed.add(String(normalized))
  }

  const collections = [user.tenants, user.teams, user.tenantIds, user.teamIds]

  for (const list of collections) {
    if (!Array.isArray(list))
      continue

    for (const entry of list) {
      const candidate = entry && typeof entry === 'object'
        ? (entry as Record<string, unknown>).id ?? (entry as Record<string, unknown>).slug ?? (entry as Record<string, unknown>).tenant_id
        : entry
      const normalized = normalizeTenantValue(candidate)
      if (normalized !== null)
        allowed.add(String(normalized))
    }
  }

  return allowed
}

function isPlatformSuperadmin(user: Record<string, unknown>): boolean {
  const roleVal = user.role
  if (typeof roleVal === 'string' && SUPERADMIN_ROLES.has(roleVal.trim().toLowerCase()))
    return true

  if (Array.isArray(user.roles)) {
    for (const r of user.roles) {
      const name = typeof r === 'string' ? r : (r && typeof r === 'object' ? String((r as Record<string, unknown>).name ?? (r as Record<string, unknown>).slug ?? '') : '')
      if (SUPERADMIN_ROLES.has(name.trim().toLowerCase()))
        return true
    }
  }

  return user.is_superadmin === true || user.isSuperadmin === true
}

/**
 * Resolve the active tenant identifier for an HTTP request.
 *
 * Security model:
 *   1. Resolve the authenticated user first.
 *   2. Explicit `X-Tenant-ID` header is ONLY accepted when:
 *      - an authenticated user belongs to that tenant (or is a platform superadmin), OR
 *      - `request._trustedTenantHeader === true` / `process.env.TRUST_TENANT_HEADER === 'true'`
 *        (explicitly opted-in internal gateway trust).
 *      If an authenticated user supplies a mismatched `X-Tenant-ID`, throws `403`.
 *   3. Host subdomain (`acme.example.com` / `acme.localhost`), verified against
 *      the authenticated user's tenants.
 *   4. Authenticated user's `tenant_id`, `current_team_id`, or `team_id`, else
 *      the team they are working in.
 *
 * A user's tenants are what the user row names plus the teams they are an
 * active member of. The default `users` table names none, so reading only the
 * row let any signed-in user act in any tenant by its subdomain.
 */
export async function resolveTenantId(request: TenantMiddlewareRequest | null | undefined): Promise<TenantId | null> {
  // Resolve authenticated user first so client-supplied headers/subdomains
  // cannot override tenant isolation.
  let user: Record<string, unknown> | null = null

  if (request?._authenticatedUser && typeof request._authenticatedUser === 'object') {
    user = request._authenticatedUser as Record<string, unknown>
  }
  else {
    try {
      const resolved = await authenticatedUser(request as unknown as Parameters<typeof authenticatedUser>[0])
      if (resolved && typeof resolved === 'object')
        user = resolved as unknown as Record<string, unknown>
    }
    catch {
      user = null
    }
  }

  const trustedHeader = request?._trustedTenantHeader === true || process.env.TRUST_TENANT_HEADER === 'true'
  const userTenants = user ? collectUserTenantIds(user) : new Set<string>()
  const superadmin = user ? isPlatformSuperadmin(user) : false
  const userId = typeof user?.id === 'number' || typeof user?.id === 'string' ? user.id : null

  /** Whether the user belongs to `tenant`; null when the app records no tenants to check it against. */
  const belongsTo = async (tenant: TenantId): Promise<boolean | null> => {
    if (userTenants.has(String(tenant)))
      return true

    const teams = userId === null ? null : await tenantNamesForUser(userId)
    if (teams)
      return teams.has(String(tenant))

    return userTenants.size > 0 ? false : null
  }

  // 1. Explicit X-Tenant-ID header (verified against authenticated membership)
  const headerTenant = normalizeTenantValue(readHeader(request, 'x-tenant-id'))

  if (headerTenant !== null) {
    if (trustedHeader || superadmin)
      return headerTenant

    if (user) {
      if (await belongsTo(headerTenant))
        return headerTenant

      throw new HttpError(403, 'Forbidden: X-Tenant-ID does not match authenticated user tenant.')
    }
    // Unauthenticated callers cannot spoof arbitrary tenant IDs via X-Tenant-ID.
  }

  // 2. Subdomain
  const subdomainTenant = extractSubdomainTenant(request)

  if (subdomainTenant !== null) {
    if (user && !superadmin && !trustedHeader && await belongsTo(subdomainTenant) === false)
      throw new HttpError(403, 'Forbidden: tenant subdomain does not match authenticated user tenant.')

    return subdomainTenant
  }

  // 3. Authenticated user's tenant_id / team_id
  if (user) {
    const fromUser = normalizeTenantValue(
      user.tenant_id ?? user.tenantId ?? user.current_team_id ?? user.currentTeamId ?? user.team_id ?? user.teamId,
    )
    if (fromUser !== null)
      return fromUser
    if (userId !== null && await tenantNamesForUser(userId))
      return (await resolveMembershipForUser(userId, request as unknown as Parameters<typeof resolveMembershipForUser>[1]))?.teamId ?? null
  }

  return null
}

function isTenantRequired(request: TenantMiddlewareRequest | null | undefined): boolean {
  const param = request?._middlewareParams?.tenant ?? request?._middlewareParams?.ResolveTenant
  if (typeof param !== 'string')
    return false

  return param.split(',').map(part => part.trim().toLowerCase()).includes('required')
}

/**
 * Execute `fn` within an isolated `Tenancy.run(tenantId, fn)` AsyncLocalStorage
 * context resolved from `request`.
 */
export async function withTenantContext<T>(request: TenantMiddlewareRequest, fn: () => T | Promise<T>): Promise<T> {
  const tenantId = await resolveTenantId(request)

  if (tenantId === null) {
    if (isTenantRequired(request))
      throw new HttpError(400, 'Tenant context is required.')

    return await fn()
  }

  request._tenantId = tenantId
  return await Tenancy.run(tenantId, fn)
}

/**
 * Resolve Tenant Middleware (`tenant`)
 *
 * Resolves the tenant from `X-Tenant-ID`, subdomain, or the authenticated
 * user's `tenant_id`/`team_id`, and activates `@stacksjs/orm` `Tenancy` scope.
 * Pass `tenant:required` on a route to reject requests with no tenant context.
 *
 * When mounted globally via `route.use(ResolveTenant)` (or `toRouterHandler()`),
 * wraps downstream execution inside `Tenancy.run(tenantId, next)` for strict
 * AsyncLocalStorage isolation across concurrent requests.
 */
const resolveTenant = new Middleware({
  name: 'ResolveTenant',
  priority: 2,

  async handle(request) {
    const tenantId = await resolveTenantId(request)

    if (tenantId === null) {
      if (isTenantRequired(request))
        throw new HttpError(400, 'Tenant context is required.')

      return
    }

    ;(request as unknown as Record<string, unknown>)._tenantId = tenantId
    // Never call process-global `Tenancy.set()` inside HTTP request handling —
    // concurrent requests would overwrite and clear each other's tenant scope.
    // Register an ALS context wrapper so the router runs the route handler
    // inside `Tenancy.run(tenantId, ...)`.
    const reqAny = request as unknown as { _contextWrappers?: Array<(<T>(fn: () => T) => T)> }
    if (!Array.isArray(reqAny._contextWrappers))
      reqAny._contextWrappers = []
    reqAny._contextWrappers.push(<T>(fn: () => T) => Tenancy.run(tenantId, fn))
  },
})

// Override `toRouterHandler()` so `route.use(ResolveTenant)` wraps `next()`
// directly inside `Tenancy.run(tenantId, ...)` for AsyncLocalStorage isolation.
;(resolveTenant as unknown as { toRouterHandler: () => MiddlewareHandler }).toRouterHandler = (): MiddlewareHandler => {
  return async (req: EnhancedRequest, next) => {
    try {
      const tenantId = await resolveTenantId(req)

      if (tenantId === null) {
        if (isTenantRequired(req))
          throw new HttpError(400, 'Tenant context is required.')

        return await next()
      }

      ;(req as unknown as Record<string, unknown>)._tenantId = tenantId
      return await Tenancy.run(tenantId, () => next())
    }
    catch (thrown) {
      if (thrown instanceof Response)
        return thrown

      throw thrown
    }
  }
}

export default resolveTenant
