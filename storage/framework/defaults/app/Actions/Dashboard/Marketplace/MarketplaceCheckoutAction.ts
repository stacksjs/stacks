import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { readDashboardJsonBody } from '../dashboard-request'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { buildMarketplaceCheckoutIntent } from './marketplace-service'

export default new Action({
  name: 'MarketplaceCheckout',
  description: 'Prepare a checkout intent for a paid Stacks Marketplace listing via @stacksjs/payments',
  method: 'POST',
  async handle(request) {
    const denied = requireDashboardAdmin(request)
    if (denied)
      return denied

    try {
      const body = await readDashboardJsonBody(request)
      if (!body.ok)
        return body.response

      const listingId = String(body.data.listingId ?? '').trim()
      const buyerEmail = String(body.data.email ?? '').trim()
      if (!listingId)
        return response.json({ error: 'listingId is required.' }, 422)

      const result = buildMarketplaceCheckoutIntent(listingId, buyerEmail)
      if (!result.ok)
        return response.json({ error: result.error }, result.status)

      return response.json({ checkout: result.checkout })
    }
    catch (error) {
      return dashboardOperationalError('Failed to prepare marketplace checkout.', error)
    }
  },
})
