import { Action } from '@stacksjs/actions/runtime'
import { browserSessions, revokeBrowserSession } from '@stacksjs/auth'
import { logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { accountHolder, requestCredential } from './account-request'

/**
 * `DELETE /me/sessions/{id}`: sign one other device out. This browser signs
 * out with `POST /logout`; refusing it here keeps a stray click from ending
 * the session that is making the request.
 */
export default new Action({
  name: 'RevokeSessionAction',
  description: 'Sign one of the signed-in user\'s other sessions out',
  method: 'DELETE',

  async handle(request: RequestInstance) {
    const user = await accountHolder(request, 'revoke sessions')
    if (user instanceof Response)
      return user
    const id = String(request.getParam('id') ?? '')
    const session = (await browserSessions(user.id, requestCredential(request))).find(entry => entry.id === id)
    if (!session)
      return response.json({ message: 'No such session.' }, { status: 404 })
    if (session.current)
      return response.json({ message: 'This is the session you are using. Sign out instead.' }, { status: 422 })
    await revokeBrowserSession(user.id, id)
    await logActivity({ type: 'account.session_revoked', description: 'Signed out another device', subject: { type: 'User', id: user.id }, properties: { user_agent: session.userAgent } })
    return response.json({ revoked: true })
  },
})
