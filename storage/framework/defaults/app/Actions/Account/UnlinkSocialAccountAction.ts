import { Action } from '@stacksjs/actions/runtime'
import { SocialAccountError, unlinkSocialAccount } from '@stacksjs/auth'
import { logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { accountHolder } from './account-request'

/** `DELETE /me/social-accounts/{id}`: disconnect a provider account, unless it is the only way back in. */
export default new Action({
  name: 'UnlinkSocialAccountAction',
  description: 'Disconnect one of the signed-in user\'s provider accounts',
  method: 'DELETE',

  async handle(request: RequestInstance) {
    const user = await accountHolder(request, 'disconnect accounts')
    if (user instanceof Response)
      return user
    const id = Number(request.getParam('id'))
    if (!Number.isSafeInteger(id) || id <= 0)
      return response.json({ message: 'No such connected account.' }, { status: 404 })
    try {
      const removed = await unlinkSocialAccount(user.id, id)
      await logActivity({ type: 'account.social_unlinked', description: `Disconnected ${removed.provider}`, subject: { type: 'User', id: user.id }, properties: { provider: removed.provider } })
      return response.json({ removed: true, provider: removed.provider })
    }
    catch (error) {
      if (error instanceof SocialAccountError)
        return response.json({ message: error.message, reason: error.reason }, { status: error.reason === 'not-found' ? 404 : 422 })
      throw error
    }
  },
})
