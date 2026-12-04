import { Auth } from '@stacksjs/auth/authentication'
import { authCookieName } from '@stacksjs/auth/cookie'
import { sessionUser } from '@stacksjs/auth/session-auth'
import { HttpError } from '@stacksjs/error-handling'
import { Middleware, parseBearerToken } from '@stacksjs/router'

/**
 * The request's bearer token, read the way the CSRF check reads it: the
 * scheme name is case-insensitive. This required exactly `Bearer `, so
 * `bearer abc` carried no token here while CSRF treated the request as
 * token-authenticated and exempt - and authentication then fell back to the
 * session cookie, a cookie-authenticated request with CSRF skipped.
 */
function authorizationHeader(request: any): string | null {
  const header
    = (typeof request.header === 'function' && request.header('authorization'))
      || request.headers?.get?.('authorization')
  return typeof header === 'string' ? header : null
}

async function stampTokenUser(request: any, token: string): Promise<void> {
  const user = await Auth.getUserFromToken(token)
  if (!user)
    throw new HttpError(401, 'Unauthorized. Invalid or expired token.')

  Auth.setUser(user)
  request._authenticatedUser = user
  request._currentAccessToken = await Auth.currentAccessToken()
}

export default new Middleware({
  name: 'Auth',
  priority: 1,

  async handle(request) {
    const authHeader = authorizationHeader(request)
    if (authHeader && /^\s*bearer\b/i.test(authHeader)) {
      const token = parseBearerToken(authHeader)
      if (!token)
        throw new HttpError(401, 'Unauthorized. Invalid bearer token.')
      await stampTokenUser(request, token)
      return
    }

    // One resolver, so the name a cookie is written under is the name it is
    // read under (stacksjs/stacks#2236).
    const tokenCookieName = authCookieName()
    const cookieToken = request.cookie?.(tokenCookieName)
    if (cookieToken) {
      await stampTokenUser(request, cookieToken)
      return
    }

    const sessionId = request.cookie?.('session_id')
    if (sessionId) {
      const user = await sessionUser(sessionId)
      if (!user)
        throw new HttpError(401, 'Unauthorized. Session expired.')

      Auth.setUser(user)
      request._authenticatedUser = user
      return
    }

    throw new HttpError(401, 'Unauthorized. No token or session provided.')
  },
})
