import { Auth } from './authentication'
import { authCookieToken } from './cookie'
import { mfaEnrollmentPending, refuseUntilEnrolled } from './mfa'
import { requestToken } from './request-token'
import { sessionUser } from './session-auth'

/**
 * Built-in auth middleware handler
 * Validates the request's access token or database session and sets its user.
 *
 * Resolution is shared with `Auth.getBearerToken()` via `requestToken`, which
 * checks the Authorization header and then the auth cookie. Database sessions
 * are considered only without a token, matching the default Auth middleware.
 * This used to be a
 * second hand-rolled copy that stopped at the header, so a browser signed in
 * by cookie — the whole point of `cookie-auth.ts`, and what
 * `SocialCallbackAction` produces — was rejected here with 401 on every
 * protected route (#2306).
 */
export async function authMiddleware(request: any): Promise<void> {
  const bearerToken = requestToken(request)
  const sessionId = !bearerToken
    ? request?.headers ? authCookieToken(request, { name: 'session_id' }) : request?.cookie?.('session_id')
    : undefined

  if (!bearerToken && !sessionId) {
    const error = new Error('No authentication token provided.') as Error & { statusCode: number }
    error.statusCode = 401
    throw error
  }

  // An invalid explicit token must not fall through to another identity.
  const user = bearerToken ? await Auth.getUserFromToken(bearerToken) : await sessionUser(sessionId!)

  if (!user) {
    const error = new Error('Invalid or expired authentication token.') as Error & { statusCode: number }
    error.statusCode = 401
    throw error
  }

  // Set the authenticated user on Auth class (makes Auth.user() work)
  Auth.setUser(user)

  // Also store on request for request.user() access
  request._authenticatedUser = user

  // Get and store the access token for ability checks
  const accessToken = bearerToken ? await Auth.currentAccessToken() : undefined
  request._currentAccessToken = accessToken

  // An account that must have a second factor and has none gets no further
  // than the routes marked `auth:enrolling` (stacksjs/stacks#3601).
  await refuseUntilEnrolled(request, user)
}

/**
 * Auth middleware object with handle method (for compatibility with middleware loader)
 */
export const authMiddlewareHandler = {
  name: 'auth',
  handle: authMiddleware,
}

/**
 * The authenticated user, for a middleware or action that needs to reason
 * about one.
 *
 * Every authorization middleware in the scaffold used to open with the same
 * line:
 *
 *     const user = request.user || request._user || request._authenticatedUser
 *
 * Two things were wrong with it. `_user` is assigned nowhere in the framework,
 * so it was a dead term. And `user` is a lazily-resolving MACRO - a function -
 * so on any request carrying it, `user` WAS the function: truthy enough to
 * pass the "is anyone signed in" check, then missing every field the caller
 * went on to read, which surfaces as a confusing 403 rather than an honest
 * 401.
 *
 * Resolving it here means every caller agrees on what "the user" is, and the
 * answer is a user rather than a callable.
 *
 * It is also the answer to "is this a user at all". An object with no usable
 * `id` is not one, and returning it anyway pushed the failure downstream into
 * RBAC, which validates its input and throws a TypeError — so an authorization
 * middleware answered 500 rather than 401, to signed-in and anonymous callers
 * alike. Deciding it here means every caller's own `if (!user) throw 401` is
 * the check that fires.
 */
export async function authenticatedUser(request: any): Promise<any | undefined> {
  const cached = request?._authenticatedUser
  if (isUserLike(cached))
    return cached

  const macro = request?.user
  if (typeof macro === 'function') {
    const resolved = await macro.call(request)
    return isUserLike(resolved) ? resolved : undefined
  }

  // A middleware upstream may have stamped a plain object on `user` instead.
  if (isUserLike(macro))
    return macro

  return undefined
}

/**
 * The signed-in user on a route that does not run the auth middleware, or
 * `undefined`. For public routes that behave differently for a signed-in
 * visitor, such as connecting a social account from settings, where the
 * browser arrives by a top-level navigation and so carries only its cookies.
 *
 * Resolution matches `authMiddleware`: a bearer token (header or auth cookie)
 * first, then the database session. A missing, expired or invalid credential
 * is simply nobody, never an error, and an invalid explicit token does not
 * fall through to the session. So is an account that must enroll a second
 * factor and has not (stacksjs/stacks#3601): it is signed in for enrollment
 * and nothing else. A lookup the database could not answer throws: nobody
 * would be a guess.
 */
export async function optionalRequestUser(request: any): Promise<any | undefined> {
  const known = await authenticatedUser(request)
  if (known)
    return known
  const bearerToken = requestToken(request)
  const sessionId = !bearerToken
    ? request?.headers ? authCookieToken(request, { name: 'session_id' }) : request?.cookie?.('session_id')
    : undefined
  if (!bearerToken && !sessionId)
    return undefined
  const user = bearerToken ? await Auth.getUserFromToken(bearerToken) : await sessionUser(sessionId!)
  return isUserLike(user) && !await mfaEnrollmentPending(user as { id: unknown }) ? user : undefined
}

/**
 * Whether a resolved value can stand in for the signed-in user.
 *
 * The id is what every authorization path goes on to key off, so a value
 * without one is rejected here rather than halfway through a role lookup.
 * Numeric ids are the framework's own shape; a string id is accepted when it
 * is non-empty, since a custom user provider may issue one.
 */
function isUserLike(value: unknown): boolean {
  if (!value || typeof value !== 'object')
    return false
  const id = (value as { id?: unknown }).id
  if (typeof id === 'number')
    return Number.isFinite(id) && id > 0
  return typeof id === 'string' && id.trim().length > 0
}
