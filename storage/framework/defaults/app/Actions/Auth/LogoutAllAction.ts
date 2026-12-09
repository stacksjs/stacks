import { Action } from '@stacksjs/actions/runtime'
import { announceSecurityEvent, clearAuthCookie, clearRememberCookie, getDefaultRememberTokenStore, revokeAllTokens, revokeRememberTokens, sessionDestroyAll } from '@stacksjs/auth'
import { response } from '@stacksjs/router'
import { createCsrfCookie } from '../../Middleware/Csrf'
import { hasFullAccountAccess } from './token-request'

function csrfRequest(req?: unknown): Request {
  if (req && typeof (req as Request).url === 'string' && typeof (req as Request).headers?.get === 'function')
    return req as Request
  return new Request('http://localhost/')
}

export default new Action({
  name: 'LogoutAllAction',
  description: 'Logout from all devices',
  method: 'POST',
  async handle(request: RequestInstance) {
    const user = await request.user()

    if (!user?.id) {
      return response.unauthorized('Authentication required')
    }
    if (!await hasFullAccountAccess(request)) {
      return response.forbidden('A scoped token cannot revoke all sessions.')
    }

    // Revoke every access + refresh token, every database session, and every
    // remember-me token for the user. Awaited fail-loud so a partial sweep
    // surfaces as a 500 instead of leaving a persistent credential alive.
    await revokeAllTokens(Number(user.id))
    await sessionDestroyAll(Number(user.id))
    await revokeRememberTokens(Number(user.id), getDefaultRememberTokenStore())
    // For the security log (stacksjs/stacks#3608): signing out everywhere is
    // what someone does when they think the account is in other hands.
    announceSecurityEvent('user:logged-out', { id: Number(user.id), everywhere: true })

    const result = response.json({ message: 'Successfully logged out from all devices' })
    result.headers.set('Cache-Control', 'private, no-store')
    result.headers.set('Pragma', 'no-cache')
    result.headers.append('Set-Cookie', clearAuthCookie())
    result.headers.append('Set-Cookie', clearAuthCookie({ name: 'session_id' }))
    result.headers.append('Set-Cookie', clearRememberCookie())
    result.headers.append('Set-Cookie', createCsrfCookie(csrfRequest(request)))
    return result
  },
})
