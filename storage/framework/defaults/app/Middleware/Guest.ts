import { Auth } from '@stacksjs/auth/authentication'
import { authCookieName } from '@stacksjs/auth/cookie'
import {
  extractRememberCookie,
  getDefaultRememberTokenStore,
  REMEMBER_COOKIE_NAME,
  verifyRememberCookie,
} from '@stacksjs/auth/remember-me'
import { sessionUser } from '@stacksjs/auth/session-auth'
import { HttpError } from '@stacksjs/error-handling/http-error'
import { applySecurityHeaders, isApiRequest, Middleware, parseBearerToken } from '@stacksjs/router'

function rejectAuthenticated(request: { method?: string, headers?: Headers, url?: string }): never {
  const method = typeof request?.method === 'string' ? request.method.toUpperCase() : 'GET'

  if (method === 'GET' && request?.headers && !isApiRequest(request as Parameters<typeof isApiRequest>[0])) {
    const headers = new Headers({
      'Location': '/',
      'Cache-Control': 'private, no-store',
    })
    applySecurityHeaders(headers)
    throw new Response(null, { status: 302, headers })
  }

  throw new HttpError(403, 'You are already authenticated.')
}

/**
 * Guest Middleware
 *
 * Ensures that the request is NOT authenticated. Useful for routes
 * that should only be accessible to unauthenticated users (e.g., login, register).
 *
 * Top-level HTML browser GET navigations redirect signed-in users `302` → `/`
 * (matching `stxPageAuthMiddleware`'s `guest` gate), while API/JSON and
 * non-GET requests receive `403 Forbidden`.
 *
 * Usage:
 * route.get('/login', 'LoginAction').middleware('guest')
 * route.post('/register', 'RegisterAction').middleware('guest')
 */
export default new Middleware({
  name: 'guest',
  priority: 1,

  async handle(request) {
    if (request._currentAccessToken || request._authenticatedUser) {
      rejectAuthenticated(request)
    }

    const header
      = (typeof request.header === 'function' && request.header('authorization'))
        || request.headers?.get?.('authorization')
    const bearer = parseBearerToken(typeof header === 'string' ? header : null)

    if (bearer && await Auth.getUserFromToken(bearer).catch(() => null)) {
      rejectAuthenticated(request)
    }

    const cookieToken = request.cookie?.(authCookieName())

    if (cookieToken && await Auth.getUserFromToken(cookieToken).catch(() => null)) {
      rejectAuthenticated(request)
    }

    const sessionId = request.cookie?.('session_id')

    if (sessionId && await sessionUser(sessionId).catch(() => null)) {
      rejectAuthenticated(request)
    }

    const rawRememberCookie = request.cookie?.(REMEMBER_COOKIE_NAME)
      ?? extractRememberCookie(request as unknown as Request)

    if (rawRememberCookie) {
      const verified = await verifyRememberCookie(rawRememberCookie, getDefaultRememberTokenStore(), { rotate: false, ownerType: 'users' }).catch(() => null)

      if (verified?.valid && verified.userId !== undefined) {
        rejectAuthenticated(request)
      }
    }
  },
})
