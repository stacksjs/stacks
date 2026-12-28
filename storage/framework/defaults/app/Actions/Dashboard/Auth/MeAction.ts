import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { getUserRoles } from '@stacksjs/auth'
import { Auth } from '@stacksjs/auth/authentication'
import { authCookieName } from '@stacksjs/auth/cookie'
import { sessionUser } from '@stacksjs/auth/session-auth'
import { isLocalDeployment } from '@stacksjs/env'
import { parseBearerToken } from '@stacksjs/router/middleware'
import type { DashboardCapabilities } from './dashboard-capabilities'
import { dashboardOperationalError } from '../dashboard-response'
import { dashboardCapabilities } from './dashboard-capabilities'

interface MeResponse {
  user: {
    id: number
    name: string | null
    email: string | null
  } | null
  roles: string[]
  /**
   * Permissive defaults for the un-authenticated case (e.g. the dev dashboard
   * on localhost where no bearer token is required). Surfaces are role-gated
   * via `useRole()` which falls back to these when `user` is null, so the
   * dashboard remains usable without auth.
   */
  unauthenticated?: true
  /** Whether the server is running in a local dev deployment where unauthenticated dev UI is permitted. */
  localDev?: boolean
  /**
   * Which of the dashboard shell's own features this viewer may use, by the
   * same rule as the routes that serve them. The shell offers only these, so
   * a viewer without the admin role is not shown sidebar ordering that its
   * request would be refused.
   */
  capabilities: DashboardCapabilities
}

/**
 * `GET /api/dashboard/auth/me`
 *
 * Returns the currently-authenticated user plus the names of every role
 * they hold. Powers the dashboard's `useRole()` composable
 * ([stacksjs/stacks#1843](https://github.com/stacksjs/stacks/issues/1843))
 * which gates dev-mode surfaces like CI tracking (#1844) and (eventually)
 * client-mode hiding of infra surfaces.
 *
 * Auth model: this endpoint is intentionally **not** behind the `auth`
 * middleware. The dashboard runs locally for `buddy dev --dashboard` with
 * no bearer token at all, and we don't want every dashboard load to flash
 * a 401 in the network tab. Instead:
 *
 *   - If the request carries a valid bearer token, the framework's auth
 *     middleware already populated `request.user()` - we return that user
 *     plus their roles.
 *   - If not, we return `{ user: null, roles: [], unauthenticated: true }`.
 *     The composable's "no auth → assume dev" default kicks in client-side,
 *     so the dashboard stays usable.
 *
 * In production where the dashboard sits behind auth, deploy with the
 * `auth` middleware applied to the `/api/dashboard` group — the endpoint
 * will then return real user/role data and `useRole()` will see the
 * server-side identity.
 */
export default new Action({
  name: 'Dashboard Auth Me',
  description: 'Returns the authenticated user + their RBAC roles for dashboard role gating.',
  method: 'GET',
  apiResponse: true,
  async handle(request: RequestInstance) {
    let user: { id?: number | string | null, name?: unknown, email?: string | null } | null | undefined = await request.user()

    // Soft-auth resolution: `/api/dashboard/auth/me` intentionally runs without
    // mandatory `auth` middleware so local dev works with no token. When a
    // signed-in caller DOES present a valid bearer token, auth cookie, or
    // session cookie, resolve their real identity so role-gated sidebar items
    // and capabilities reflect their actual RBAC roles (#3507).
    if (!user) {
      try {
        const authHeader = (typeof request.header === 'function' ? request.header('authorization') : undefined)
          ?? request.headers?.get?.('authorization')
          ?? null
        const reqWithCookie = request as RequestInstance & {
          cookie?: (name: string) => string | undefined
          cookies?: Record<string, string | undefined>
        }
        const readCookie = (name: string): string | undefined =>
          typeof reqWithCookie.cookie === 'function'
            ? reqWithCookie.cookie(name)
            : reqWithCookie.cookies?.[name]
        const token = parseBearerToken(typeof authHeader === 'string' ? authHeader : null)
          ?? readCookie(authCookieName())
          ?? null

        if (token) {
          const resolved = await Auth.getUserFromToken(token)
          if (resolved)
            user = resolved
        }
        if (!user) {
          const sessionId = readCookie('session_id')
          if (sessionId) {
            const resolved = await sessionUser(sessionId)
            if (resolved)
              user = resolved
          }
        }
      }
      catch {
        // Invalid or expired credentials degrade gracefully to unauthenticated.
      }
    }

    if (!user || !Number.isInteger(Number(user.id))) {
      const res: MeResponse = {
        user: null,
        roles: [],
        unauthenticated: true,
        localDev: isLocalDeployment(),
        capabilities: dashboardCapabilities(null),
      }
      return res
    }

    const userId = Number(user.id)

    let roles: string[]
    try {
      const records = await getUserRoles(userId)
      roles = records.map(r => r.name)
    }
    catch (error) {
      return dashboardOperationalError(error, 'Dashboard identity could not be loaded.', 'MeAction')
    }

    const res: MeResponse = {
      user: {
        id: userId,
        name: typeof user.name === 'string' ? user.name : null,
        email: user.email ?? null,
      },
      roles,
      capabilities: dashboardCapabilities(roles),
    }
    return res
  },
})
