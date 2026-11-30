import { authenticatedUser } from '@stacksjs/auth/middleware'
import { HttpError } from '@stacksjs/error-handling'
import { Middleware } from '@stacksjs/router'

let rbacModule: typeof import('@stacksjs/auth/rbac') | undefined

/**
 * Role Middleware
 *
 * Checks if the authenticated user has the required role(s).
 * Must be used after the 'auth' middleware.
 *
 * Usage:
 * - 'role:admin' — requires the admin role
 * - 'role:admin,editor' — requires any of the listed roles
 *
 * Examples:
 * route.get('/admin', 'AdminAction').middleware('auth').middleware('role:admin')
 * route.get('/content', 'ContentAction').middleware('auth').middleware('role:admin,editor')
 */
export default new Middleware({
  name: 'role',
  priority: 3,

  async handle(request) {
    const requiredRoles = (request._middlewareParams?.role?.split(',') || [])
      .map((r: string) => r.trim())
      .filter(Boolean)

    if (requiredRoles.length === 0) {
      throw new HttpError(500, 'Role middleware requires at least one role parameter')
    }

    const user = await authenticatedUser(request)

    if (!user) {
      throw new HttpError(401, 'Unauthenticated.')
    }

    // Dynamically import to avoid circular dependency
    const { hasAnyRole } = rbacModule ??= await import('@stacksjs/auth/rbac')

    const hasRequired = await hasAnyRole(user, requiredRoles)

    if (!hasRequired) {
      throw new HttpError(403, `User does not have any of the required roles: ${requiredRoles.join(', ')}`)
    }
  },
})
