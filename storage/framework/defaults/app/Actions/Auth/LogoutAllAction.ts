import { Action } from '@stacksjs/actions/runtime'
import { clearAuthCookie, revokeAllTokens, sessionDestroyAll } from '@stacksjs/auth'
import { response } from '@stacksjs/router'
import { hasFullAccountAccess } from './token-request'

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

    // Revoke every access + refresh token, then destroy every session
    // row for the user. Awaited un-caught (fail-loud) so a partial sweep
    // surfaces as a 500 instead of a "logged out everywhere" that left a
    // credential alive — same rationale as the password-reset sweep
    // (stacksjs/stacks#1957, #1947).
    await revokeAllTokens(Number(user.id))
    await sessionDestroyAll(Number(user.id))

    // This device included: its cookie carries one of the tokens just revoked,
    // so leaving it in place means the browser keeps presenting a dead
    // credential on every request.
    return response.json(
      { message: 'Successfully logged out from all devices' },
      { headers: { 'Set-Cookie': clearAuthCookie() } },
    )
  },
})
