import { Auth } from '@stacksjs/auth/authentication'
import { authCookieName } from '@stacksjs/auth/cookie'
import { refuseUntilEnrolled } from '@stacksjs/auth/mfa'
import { refuseUntilPasswordChanged } from '@stacksjs/auth/password-change'
import {
  clearRememberCookie,
  extractRememberCookie,
  getDefaultRememberTokenStore,
  REMEMBER_COOKIE_NAME,
  REMEMBER_ROTATION_GRACE_SECONDS,
  verifyRememberCookie,
} from '@stacksjs/auth/remember-me'
import { sessionUser } from '@stacksjs/auth/session-auth'
import { SessionEndedError } from '@stacksjs/auth/session-policy'
import { sessionEndOf } from '@stacksjs/auth/tokens'
import { HttpError } from '@stacksjs/error-handling'
import { Middleware, parseBearerToken } from '@stacksjs/router'

/**
 * The request's bearer token, read the way the CSRF check reads it: the
 * scheme name is case-insensitive. This required exactly `Bearer `, so
 * `bearer abc` carried no token here while CSRF treated the request as
 * token-authenticated and exempt - and authentication then fell back to the
 * session cookie, a cookie-authenticated request with CSRF skipped.
 */
interface AuthMiddlewareRequest {
  header?: (name: string) => string | null | undefined
  headers?: Headers
  cookie?: (name: string) => string | null | undefined
  _authenticatedUser?: unknown
  _currentAccessToken?: unknown
  _responseHeaders?: Record<string, string | string[]>
  _rotatedRememberCookie?: string
}

function authorizationHeader(request: AuthMiddlewareRequest): string | null {
  const header
    = (typeof request.header === 'function' && request.header('authorization'))
      || request.headers?.get?.('authorization')
  return typeof header === 'string' ? header : null
}

async function stampTokenUser(request: AuthMiddlewareRequest, token: string): Promise<void> {
  const user = await Auth.getUserFromToken(token)

  if (!user) {
    // A token automatic logoff ended says so, and why, so the client can tell
    // the person instead of only sending them to sign in (stacksjs/stacks#3602).
    const ended = await sessionEndOf(token)
    throw ended ? new SessionEndedError(ended) : new HttpError(401, 'Unauthorized. Invalid or expired token.')
  }

  Auth.setUser(user)
  request._authenticatedUser = user
  request._currentAccessToken = await Auth.currentAccessToken()
}

function setResponseCookie(request: AuthMiddlewareRequest, setCookieHeader: string): void {
  const existing = request._responseHeaders && typeof request._responseHeaders === 'object'
    ? request._responseHeaders
    : {}
  const prev = existing['Set-Cookie']
  const nextCookies = Array.isArray(prev)
    ? [...prev, setCookieHeader]
    : typeof prev === 'string'
      ? [prev, setCookieHeader]
      : [setCookieHeader]
  request._responseHeaders = {
    ...existing,
    'Set-Cookie': nextCookies,
  }
}

async function authenticateViaRememberMe(request: AuthMiddlewareRequest): Promise<boolean> {
  const rawRememberCookie = request.cookie?.(REMEMBER_COOKIE_NAME)
    ?? extractRememberCookie(request as unknown as Request)
  if (!rawRememberCookie)
    return false

  const store = getDefaultRememberTokenStore()
  const verified = await verifyRememberCookie(rawRememberCookie, store, { graceSeconds: REMEMBER_ROTATION_GRACE_SECONDS, ownerType: 'users' })

  if (!verified.valid || verified.userId === undefined) {
    setResponseCookie(request, clearRememberCookie())
    throw new HttpError(401, 'Unauthorized. Invalid or expired remember token.')
  }

  const { User } = await import('@stacksjs/orm')
  const numericId = Number(verified.userId)
  const lookupId = Number.isSafeInteger(numericId) && String(numericId) === String(verified.userId)
    ? numericId
    : verified.userId
  const user = await User.find(lookupId as number)

  if (!user) {
    setResponseCookie(request, clearRememberCookie())
    throw new HttpError(401, 'Unauthorized. Remembered user not found.')
  }

  Auth.setUser(user)
  request._authenticatedUser = user

  if (verified.rotated) {
    request._rotatedRememberCookie = verified.rotated.setCookie
    setResponseCookie(request, verified.rotated.setCookie)
  }

  return true
}

/** Stamp the request's user from its bearer token, auth cookie, session or remember-me cookie, or refuse it. */
async function authenticate(request: AuthMiddlewareRequest): Promise<void> {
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

    if (user) {
      Auth.setUser(user)
      request._authenticatedUser = user
      return
    }
  }

  // Fall back to the split-token remember-me cookie (`stacks_remember`) when
  // no bearer token or active session produced a user, rotating the token on use.
  if (await authenticateViaRememberMe(request)) {
    return
  }

  if (sessionId)
    throw new HttpError(401, 'Unauthorized. Session expired.')

  throw new HttpError(401, 'Unauthorized. No token or session provided.')
}

export default new Middleware({
  name: 'Auth',
  priority: 1,

  async handle(request) {
    await authenticate(request)
    // Signed in. An account that must choose a new password gets no further
    // than the routes marked `auth:changing-password`.
    const authedUser = (request as AuthMiddlewareRequest)._authenticatedUser as Parameters<typeof refuseUntilPasswordChanged>[1]
    await refuseUntilPasswordChanged(request as never, authedUser)
    // An account that must have a second factor and has none gets
    // no further than the routes marked `auth:enrolling` (stacksjs/stacks#3601).
    await refuseUntilEnrolled(request as never, authedUser as Parameters<typeof refuseUntilEnrolled>[1])
  },
})
