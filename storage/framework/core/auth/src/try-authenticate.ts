import type { UserModel } from '@stacksjs/orm'
import type { TokenBearingRequest } from './request-token'
import { Auth } from './authentication'
import { requestToken } from './request-token'

export interface AuthenticableRequest extends TokenBearingRequest {
  _authenticatedUser?: UserModel
}

/**
 * Resolve a request's human user from either its Bearer Authorization header
 * or the auth cookie, without throwing when no token is present or valid.
 *
 * Designed for mixed-credential routes (such as endpoints that accept either
 * a machine read key OR a signed-in user session and therefore cannot run
 * strict `.middleware('auth')` before checking the machine key).
 */
export async function tryAuthenticateRequest(request: AuthenticableRequest | null | undefined): Promise<UserModel | null> {
  if (!request)
    return null
  if (request._authenticatedUser)
    return request._authenticatedUser

  const token = requestToken(request)
  if (!token)
    return null

  try {
    const user = await Auth.getUserFromToken(token)
    if (!user)
      return null
    Auth.setUser(user)
    request._authenticatedUser = user
    return user
  }
  catch {
    return null
  }
}
