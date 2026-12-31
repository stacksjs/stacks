import { Auth, authCookieToken } from '@stacksjs/auth'
import { response } from '@stacksjs/router'
import { hasFullAccountAccess } from '../Auth/token-request'

/**
 * The signed-in account holder behind an account-settings request, or the
 * refusal to send: 401 signed out, 403 for a scoped token, which manages what
 * it was issued for and never the account itself.
 */
export async function accountHolder(request: Pick<RequestInstance, 'user'>, what: string): Promise<{ id: number, email: string, name: string | null } | Response> {
  const user = await request.user()
  if (!user?.id)
    return response.unauthorized('Unauthenticated.')
  if (!await hasFullAccountAccess(request))
    return response.forbidden(`A scoped token cannot ${what}.`)

  return { id: Number(user.id), email: String(user.email ?? ''), name: user.name ? String(user.name) : null }
}

/**
 * The credential this request signed in with: the browser session cookie, else
 * the sign-in cookie (a page signed in with an access token carries only that
 * one, and its sessions list marked no entry as this browser), else the bearer
 * token.
 */
export function requestCredential(request: Pick<RequestInstance, 'headers'>): string {
  const cookie = authCookieToken(request as unknown as Request, { name: 'session_id' })
    ?? authCookieToken(request as unknown as Request)
  if (cookie)
    return cookie

  const header = request.headers.get('authorization') ?? ''
  return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : ''
}

/** The access token this request carries, to keep signed in when the others are revoked. */
export async function requestTokenId(): Promise<number | undefined> {
  const token = await Auth.currentAccessToken()
  return token?.id === undefined ? undefined : Number(token.id)
}
