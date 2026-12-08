import { Action } from '@stacksjs/actions/runtime'
import { Auth, browserSessionLogoutRedirect, clearAuthCookie, clearRememberCookie, extractRememberCookie, getDefaultRememberTokenStore, parseRememberCookie, requestToken } from '@stacksjs/auth'
import { getCurrentRequest, response } from '@stacksjs/router'
import { createCsrfCookie } from '../../Middleware/Csrf'

function csrfRequest(req?: unknown): Request {
  if (req && typeof (req as Request).url === 'string' && typeof (req as Request).headers?.get === 'function')
    return req as Request
  return new Request('http://localhost/')
}

export default new Action({
  name: 'LogoutAction',
  description: 'Logout from the application',
  method: 'POST',
  async handle() {
    const request = getCurrentRequest()
    const usesDatabaseSession = !requestToken(request) && !!request?.cookie?.('session_id')
    const redirect = browserSessionLogoutRedirect(request)
    await Auth.logout()

    // Revoke any presented remember-me token selector so Auth middleware cannot
    // silently re-authenticate the user on the very next request.
    const rawRemember = request ? extractRememberCookie(request as unknown as Request) : null
    if (rawRemember) {
      const parsed = parseRememberCookie(rawRemember)
      if (parsed?.selector) {
        await getDefaultRememberTokenStore().deleteBySelector(parsed.selector)
      }
    }

    // Clearing is separate from revoking, and both are needed. Revoking alone
    // leaves the browser sending a dead cookie on every request; clearing alone
    // leaves a copied cookie valid for the token's whole lifetime, which would
    // make "log out on a shared computer" mean only "hide the key".
    const result = redirect
      ? response.redirect(redirect, 303)
      : response.json({ message: 'Successfully logged out' })
    result.headers.set('Cache-Control', 'private, no-store')
    result.headers.set('Pragma', 'no-cache')
    result.headers.append('Set-Cookie', clearAuthCookie())
    result.headers.append('Set-Cookie', clearRememberCookie())
    if (usesDatabaseSession)
      result.headers.append('Set-Cookie', clearAuthCookie({ name: 'session_id' }))
    result.headers.append('Set-Cookie', createCsrfCookie(csrfRequest(request)))
    return result
  },
})
