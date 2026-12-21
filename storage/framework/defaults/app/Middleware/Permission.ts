import process from 'node:process'
import { authenticatedUser } from '@stacksjs/auth/middleware'
import { HttpError } from '@stacksjs/error-handling'
import { Middleware } from '@stacksjs/router'

let rbacModule: typeof import('@stacksjs/auth/rbac') | undefined

function isDevelopmentEnv(): boolean {
  const env = (process.env.APP_ENV || process.env.NODE_ENV || '').trim().toLowerCase()
  return env === 'development'
}

/**
 * Permission Middleware
 *
 * Checks if the authenticated user has the required permission(s).
 * Checks both direct permissions and permissions inherited via roles.
 * Must be used after the 'auth' middleware.
 *
 * Usage:
 * - 'permission:edit-posts' — requires the edit-posts permission
 * - 'permission:edit-posts,delete-posts' — requires any of the listed permissions
 *
 * Examples:
 * route.put('/posts/:id', 'UpdatePostAction').middleware('auth').middleware('permission:edit-posts')
 * route.delete('/posts/:id', 'DeletePostAction').middleware('auth').middleware('permission:delete-posts')
 */
export default new Middleware({
  name: 'permission',
  priority: 3,

  async handle(request) {
    const requiredPermissions = (request._middlewareParams?.permission?.split(',') || [])
      .map((p: string) => p.trim())
      .filter(Boolean)

    if (requiredPermissions.length === 0) {
      throw new HttpError(500, 'Permission middleware requires at least one permission parameter')
    }

    const user = await authenticatedUser(request)

    if (!user) {
      throw new HttpError(401, 'Unauthenticated.')
    }

    const { hasAnyPermission } = rbacModule ??= await import('@stacksjs/auth/rbac')

    const hasRequired = await hasAnyPermission(user, requiredPermissions)

    if (!hasRequired) {
      const message = isDevelopmentEnv()
        ? `User does not have any of the required permissions: ${requiredPermissions.join(', ')}`
        : 'Forbidden.'
      throw new HttpError(403, message)
    }
  },
})
