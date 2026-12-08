import { Action } from '@stacksjs/actions/runtime'
import { tokens } from '@stacksjs/auth'
import { response } from '@stacksjs/router'
import { hasFullAccountAccess } from './token-request'

export default new Action({
  name: 'ListTokensAction',
  description: 'List all access tokens for the authenticated user',
  method: 'GET',
  async handle(request: RequestInstance) {
    const user = await request.user()

    if (!user) {
      return response.unauthorized('Authentication required')
    }
    if (!await hasFullAccountAccess(request)) {
      return response.forbidden('A scoped token cannot list personal access tokens.')
    }

    const userTokens = await tokens(Number(user.id))

    return response.json({
      tokens: userTokens.map(token => ({
        id: token.id,
        name: token.name,
        scopes: token.scopes,
        expires_at: token.expiresAt?.toISOString() || null,
        created_at: token.createdAt.toISOString(),
        updated_at: token.updatedAt.toISOString(),
      })),
      count: userTokens.length,
    }, {
      headers: {
        'Cache-Control': 'private, no-store',
        'Pragma': 'no-cache',
      },
    })
  },
})
