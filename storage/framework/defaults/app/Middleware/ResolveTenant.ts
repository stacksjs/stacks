import type { EnhancedRequest, MiddlewareHandler } from '@stacksjs/bun-router'
import type { TenantId } from '@stacksjs/orm'
import { authenticatedUser } from '@stacksjs/auth/middleware'
import { HttpError } from '@stacksjs/error-handling'
import { Tenancy } from '@stacksjs/orm'
import { Middleware } from '@stacksjs/router'

const SAFE_TENANT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/
const IGNORED_SUBDOMAINS = new Set(['www', 'api', 'app', 'admin', 'mail'])

function readHeader(request: any, name: string): string | null {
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
export function extractSubdomainTenant(request: any): string | null {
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

/**
 * Resolve the active tenant identifier for an HTTP request.
 *
 * Precedence:
 *   1. `X-Tenant-ID` request header
 *   2. Host subdomain (`acme.example.com` / `acme.localhost`)
 *   3. Authenticated user's `tenant_id`, `team_id`, or `current_team_id`
 */
export async function resolveTenantId(request: any): Promise<TenantId | null> {
  // 1. Explicit X-Tenant-ID header
  const headerTenant = normalizeTenantValue(readHeader(request, 'x-tenant-id'))
  if (headerTenant !== null)
    return headerTenant

  // 2. Subdomain
  const subdomainTenant = extractSubdomainTenant(request)
  if (subdomainTenant !== null)
    return subdomainTenant

  // 3. Authenticated user's tenant_id / team_id
  let user: Record<string, unknown> | null = null
  if (request?._authenticatedUser && typeof request._authenticatedUser === 'object') {
    user = request._authenticatedUser as Record<string, unknown>
  }
  else {
    try {
      const resolved = await authenticatedUser(request)
      if (resolved && typeof resolved === 'object')
        user = resolved as unknown as Record<string, unknown>
    }
    catch {
      user = null
    }
  }

  if (user) {
    const fromUser = normalizeTenantValue(
      user.tenant_id ?? user.tenantId ?? user.current_team_id ?? user.currentTeamId ?? user.team_id ?? user.teamId,
    )
    if (fromUser !== null)
      return fromUser
  }

  return null
}

function isTenantRequired(request: any): boolean {
  const param = request?._middlewareParams?.tenant ?? request?._middlewareParams?.ResolveTenant
  if (typeof param !== 'string')
    return false
  return param.split(',').map(part => part.trim().toLowerCase()).includes('required')
}

/**
 * Execute `fn` within an isolated `Tenancy.run(tenantId, fn)` AsyncLocalStorage
 * context resolved from `request`.
 */
export async function withTenantContext<T>(request: any, fn: () => T | Promise<T>): Promise<T> {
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
    Tenancy.set(tenantId)

    // Ensure the imperative fallback context is cleared once the request finishes.
    const reqAny = request as unknown as { _afterResponse?: Array<() => void> }
    if (!Array.isArray(reqAny._afterResponse))
      reqAny._afterResponse = []
    reqAny._afterResponse.push(() => {
      Tenancy.clear()
    })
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
