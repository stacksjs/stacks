import { Auth } from '@stacksjs/auth/authentication'
import { authCookieName } from '@stacksjs/auth/cookie'
import { sessionUser } from '@stacksjs/auth/session-auth'
import { HttpError } from '@stacksjs/error-handling'
import { Middleware, parseBearerToken } from '@stacksjs/router'

/**
 * Guest Middleware
 *
 * Ensures that the request is NOT authenticated. Useful for routes
 * that should only be accessible to unauthenticated users (e.g., login, register).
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
      throw new HttpError(403, 'You are already authenticated.')
    }

    const header
      = (typeof request.header === 'function' && request.header('authorization'))
        || request.headers?.get?.('authorization')
    const bearer = parseBearerToken(typeof header === 'string' ? header : null)
    if (bearer && await Auth.getUserFromToken(bearer).catch(() => null)) {
      throw new HttpError(403, 'You are already authenticated.')
    }

    const cookieToken = request.cookie?.(authCookieName())
    if (cookieToken && await Auth.getUserFromToken(cookieToken).catch(() => null)) {
      throw new HttpError(403, 'You are already authenticated.')
    }

    const sessionId = request.cookie?.('session_id')
    if (sessionId && await sessionUser(sessionId).catch(() => null)) {
      throw new HttpError(403, 'You are already authenticated.')
    }
  },
})
