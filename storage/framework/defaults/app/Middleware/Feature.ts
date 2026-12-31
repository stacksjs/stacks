import { resolveMembershipForUser } from '@stacksjs/auth'
import { authenticatedUser } from '@stacksjs/auth/middleware'
import { config } from '@stacksjs/config'
import { HttpError } from '@stacksjs/error-handling'
import { can } from '@stacksjs/payments'
import { Middleware } from '@stacksjs/router'

/**
 * Feature Middleware
 *
 * Requires the caller's plan to include a feature from `config/saas.ts`
 * (stacksjs/stacks#3561). Whose plan: the API key's owner when the `api`
 * middleware verified a key, else the signed-in user, or their current team
 * when `config.saas.billing.owner` is `'team'`.
 *
 * Usage:
 * route.post('/v1/webhooks', 'CreateWebhookAction').middleware('api').middleware('feature:webhooks')
 */
export default new Middleware({
  name: 'feature',
  // After auth (1) and api (1), which say who is calling.
  priority: 3,

  async handle(request) {
    const feature = request._middlewareParams?.feature
    if (!feature)
      throw new HttpError(500, 'The feature middleware needs a feature name: feature:<name>.')

    let owner: { type: string, id: string | number } | undefined = request._apiKeyOwner

    if (!owner) {
      const user = await authenticatedUser(request)
      if (!user)
        throw new HttpError(401, 'Unauthenticated.')

      const billingOwner = (config.saas as { billing?: { owner?: string } } | undefined)?.billing?.owner

      if (billingOwner === 'team') {
        const membership = await resolveMembershipForUser(user.id, request)
        if (!membership)
          throw new HttpError(403, 'You must belong to a team to use this.')

        owner = { type: 'team', id: membership.teamId }
      }
      else {
        owner = { type: 'user', id: user.id }
      }
    }

    if (!await can(owner, feature))
      throw new HttpError(403, `Your plan does not include ${feature}.`)
  },
})
