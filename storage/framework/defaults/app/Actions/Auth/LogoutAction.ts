import { Action } from '@stacksjs/actions/runtime'
import { Auth, browserSessionLogoutRedirect, clearAuthCookie, clearRememberCookie, getDefaultRememberTokenStore, revokePresentedRememberToken } from '@stacksjs/auth'
import { getCurrentRequest, response } from '@stacksjs/router'
import { createCsrfCookie } from '@stacksjs/router/csrf'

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
    const redirect = browserSessionLogoutRedirect(request)
    await Auth.logout()

    // Auth.logout() revoked the remember-me token its own guard reads. The
    // cookie cleared below is the framework's, which the auth middleware signs
    // in from whatever the default guard is, so its token goes as well.
    await revokePresentedRememberToken(request as unknown as Request | undefined, getDefaultRememberTokenStore())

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
    result.headers.append('Set-Cookie', clearAuthCookie({ name: 'session_id' }))
    result.headers.append('Set-Cookie', createCsrfCookie(csrfRequest(request)))
    return result
  },
})
