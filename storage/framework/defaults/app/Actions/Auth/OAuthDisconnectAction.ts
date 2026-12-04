import { Action } from '@stacksjs/actions/runtime'
import { disconnectOAuthGrant, resolveOAuthProviderConfig } from '@stacksjs/auth'
import { config } from '@stacksjs/config'
import { logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { oauthPositiveId } from './oauth-request'
import { hasFullAccountAccess } from './token-request'

export default new Action({
  name: 'OAuthDisconnectAction',
  description: 'Disconnect an OAuth application from the authenticated user',
  method: 'POST',

  async handle(request: RequestInstance) {
    const provider = resolveOAuthProviderConfig(config.auth.oauthProvider)
    if (!provider)
      return response.notFound('OAuth provider is not enabled')

    const user = await request.user()
    const id = user ? oauthPositiveId(user.id) : null
    if (!id)
      return response.unauthorized('Authentication required')
    if (!await hasFullAccountAccess(request))
      return response.forbidden('A scoped token cannot disconnect OAuth applications.')

    const grantId = request.getParam('id')
    if (!/^[a-f0-9]{32}$/.test(grantId))
      return response.badRequest('Invalid OAuth grant ID')

    const disconnected = await disconnectOAuthGrant('users', id, grantId)
    if (!disconnected)
      return response.notFound('OAuth connection not found')

    await logActivity({ type: 'account.oauth_app_disconnected', description: 'Disconnected an application', subject: { type: 'User', id: Number(user.id) }, properties: { grant_id: grantId } })

    return response.json({
      message: 'OAuth application disconnected successfully',
      grant_id: grantId,
    }, {
      headers: { 'Cache-Control': 'no-store' },
    })
  },
})
