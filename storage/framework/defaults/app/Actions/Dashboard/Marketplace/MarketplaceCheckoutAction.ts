import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { dashboardRequestValue } from '../dashboard-request'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { buildMarketplaceCheckoutIntent } from './marketplace-service'

export default new Action({
  name: 'MarketplaceCheckout',
  description: 'Prepare a checkout intent for a paid Stacks Marketplace listing via @stacksjs/payments',
  method: 'POST',
  async handle(request) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    try {
      const listingId = dashboardRequestValue(request, 'listingId')
      const buyerEmail = dashboardRequestValue(request, 'email')
      if (!listingId)
        return response.json({ error: 'listingId is required.' }, 422)

      const result = buildMarketplaceCheckoutIntent(listingId, buyerEmail)
      if (!result.ok)
        return response.json({ error: result.error }, result.status)

      return response.json({ checkout: result.checkout })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Failed to prepare marketplace checkout.', 'MarketplaceCheckout')
    }
  },
})
