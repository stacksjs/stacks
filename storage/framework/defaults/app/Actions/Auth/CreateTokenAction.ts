import { Action } from '@stacksjs/actions/runtime'
import { announceSecurityEvent, createToken, currentAccessToken, getUserRoles } from '@stacksjs/auth'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'
import { DASHBOARD_ADMIN_ROLES } from '../Dashboard/dashboard-response'
import { normalizeTokenExpiry, normalizeTokenScopes, scopesBeyond, wantsRefreshToken } from './token-request'

const PRIVILEGED_TOKEN_SCOPES = new Set(['admin', 'deploy'])
const ADMIN_ROLE_SET = new Set<string>(DASHBOARD_ADMIN_ROLES)

export default new Action({
  name: 'CreateTokenAction',
  description: 'Create a new personal access token with custom scopes',
  method: 'POST',
  async handle(request: RequestInstance) {
    const user = await request.user()

    if (!user) {
      return response.unauthorized('Authentication required')
    }

    const name = String(request.get('name') || 'access-token')
    const scopes = request.get('scopes') || ['*']
    const expiresInMinutes = normalizeTokenExpiry(request.get('expires_in_minutes'))
    const withRefreshToken = wantsRefreshToken(request.get('with_refresh_token'))

    await request.validate({
      name: {
        rule: schema.string().min(1).max(255).optional(),
        message: {
          min: 'Token name must be at least 1 character',
          max: 'Token name must be at most 255 characters',
        },
      },
    })

    if (expiresInMinutes === null)
      return response.badRequest('Token expiry must be between 1 minute and 1 year')

    const scopeArray = normalizeTokenScopes(scopes)

    if (scopeArray.length === 0)
      return response.badRequest('At least one valid token scope is required')

    // A token cannot create a token with scopes it does not hold, `*` included
    // (see scopesBeyond). A cookie session has no token and may grant anything.
    const caller = await currentAccessToken()
    if (scopesBeyond(caller?.scopes ?? null, scopeArray).length > 0)
      return response.forbidden('A token cannot create a token with scopes it does not hold.')

    // Privileged administrative scopes (`admin`, `deploy`) require an admin RBAC role
    // even when called with a wildcard login token or cookie session.
    const requestedPrivileged = scopeArray.filter(scope => PRIVILEGED_TOKEN_SCOPES.has(scope.toLowerCase()))
    if (requestedPrivileged.length > 0) {
      let isAdmin = false
      try {
        const userRoles = await getUserRoles(Number(user.id))
        isAdmin = userRoles.some(role => ADMIN_ROLE_SET.has(String(role.name || '').trim().toLowerCase()))
      }
      catch {
        isAdmin = false
      }
      if (!isAdmin)
        return response.forbidden('Only administrators may mint tokens with privileged scopes.')
    }

    try {
      const result = await createToken(Number(user.id), name, scopeArray, {
        expiresInMinutes,
        withRefreshToken,
        refreshExpiresInDays: 30,
      })
      // A token made by hand, for the security log (stacksjs/stacks#3608).
      // Sign-ins mint theirs through createToken too, and are logged as sign-ins.
      announceSecurityEvent('user:token-created', { id: Number(user.id), tokenId: result.accessToken.id, name: result.accessToken.name })

      return response.json({
        access_token: result.plainTextToken,
        ...(result.refreshToken ? { refresh_token: result.refreshToken } : {}),
        token_type: 'Bearer',
        expires_in: result.expiresIn,
        token: {
          id: result.accessToken.id,
          name: result.accessToken.name,
          scopes: result.accessToken.scopes,
          expires_at: result.accessToken.expiresAt?.toISOString() || null,
        },
      }, { headers: { 'Cache-Control': 'private, no-store', 'Pragma': 'no-cache' } })
    }
    catch (error: unknown) {
      console.error('[CreateTokenAction] failed to create token:', error)
      return response.serverError('Failed to create token')
    }
  },
})
