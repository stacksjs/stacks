import { Action } from '@stacksjs/actions/runtime'
import { openidConfigurationMetadata, resolveOAuthProviderConfig } from '@stacksjs/auth'
import { config } from '@stacksjs/config'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'OpenIdConfigurationAction',
  description: 'Publish OpenID Connect Discovery 1.0 metadata',
  method: 'GET',

  async handle() {
    const provider = resolveOAuthProviderConfig(config.auth.oauthProvider)
    if (!provider)
      return response.notFound('OAuth provider is not enabled')

    return response.json(openidConfigurationMetadata(provider), {
      headers: { 'Cache-Control': 'public, max-age=300' },
    })
  },
})
