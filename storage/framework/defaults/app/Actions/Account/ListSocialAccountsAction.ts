import { Action } from '@stacksjs/actions/runtime'
import { socialAccounts } from '@stacksjs/auth'
import { response } from '@stacksjs/router'
import { accountHolder } from './account-request'

/**
 * `GET /me/social-accounts`: the provider accounts linked to this account,
 * and the configured providers that can still be connected
 * (`GET /auth/{provider}?intent=link`).
 */
export default new Action({
  name: 'ListSocialAccountsAction',
  description: 'List the signed-in user\'s connected provider accounts',
  method: 'GET',

  async handle(request: RequestInstance) {
    const user = await accountHolder(request, 'list connected accounts')
    if (user instanceof Response)
      return user
    const { isSocialProviderConfigured, SOCIAL_PROVIDERS } = await import('@stacksjs/socials')
    const providers = Object.keys(SOCIAL_PROVIDERS).filter(provider => isSocialProviderConfigured(provider))
    return response.json({ data: await socialAccounts(user.id), providers })
  },
})
