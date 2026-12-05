import { Action } from '@stacksjs/actions/runtime'
import { createJwksResponse, resolveOAuthProviderConfig } from '@stacksjs/auth'
import { config } from '@stacksjs/config'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'JwksAction',
  description: 'Publish OpenID Connect JSON Web Key Set (JWKS)',
  method: 'GET',

  async handle() {
    const provider = resolveOAuthProviderConfig(config.auth.oauthProvider)
    if (!provider)
      return response.notFound('OAuth provider is not enabled')

    return await createJwksResponse()
  },
})
