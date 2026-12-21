import process from 'node:process'
import { HttpError } from '@stacksjs/error-handling'
import { Middleware } from '@stacksjs/router'

function isDevelopmentEnv(): boolean {
  const env = (process.env.APP_ENV || process.env.NODE_ENV || '').trim().toLowerCase()
  return env === 'development'
}

/**
 * Token Abilities Middleware
 *
 * This middleware checks if the current token has the required abilities/scopes.
 * Must be used after the 'auth' middleware.
 *
 * Usage:
 * - Add 'abilities:read,write' middleware to routes that require specific abilities
 * - The abilities are passed as a comma-separated string after the colon
 *
 * Example:
 * route.get('/admin', 'AdminAction').middleware('auth').middleware('abilities:admin')
 * route.post('/posts', 'CreatePostAction').middleware('auth').middleware('abilities:posts:create')
 */
export default new Middleware({
  name: 'abilities',
  priority: 2, // Run after auth middleware

  async handle(request) {
    // Get the required abilities from middleware parameters
    // This would be passed like 'abilities:read,write'
    const requiredAbilities = (request._middlewareParams?.abilities?.split(',') || [])
      .map((a: string) => a.trim())
      .filter(Boolean)

    if (requiredAbilities.length === 0) {
      throw new HttpError(500, 'Abilities middleware requires at least one ability parameter')
    }

    // Get the current access token
    const token = request._currentAccessToken

    if (!token) {
      throw new HttpError(401, 'Unauthenticated.')
    }

    // `scopes`, which every token row carries: the Auth middleware stamps a
    // `PersonalAccessToken`, whose `abilities` copy them, and
    // `currentAccessToken()` the plain row, which has no `abilities` at all.
    const tokenAbilities: readonly string[] = Array.isArray(token.scopes) ? token.scopes : []

    // Wildcard grants all permissions
    if (tokenAbilities.includes('*')) {
      return
    }

    // Check if token has ALL required abilities
    for (const ability of requiredAbilities) {
      if (!tokenAbilities.includes(ability.trim())) {
        const message = isDevelopmentEnv()
          ? `Missing required ability: ${ability.trim()}`
          : 'Forbidden.'
        throw new HttpError(403, message)
      }
    }
  },
})
