import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { dashboardRequestValue } from '../dashboard-request'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { authorizeDashboardMarketplaceInstall } from './marketplace-service'

export default new Action({
  name: 'MarketplaceInstall',
  description: 'Authorize installation of a free or licensed paid Stacks Marketplace listing',
  method: 'POST',
  async handle(request) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    try {
      const listingId = dashboardRequestValue(request, 'listingId')
      const licenseToken = dashboardRequestValue(request, 'licenseToken') || undefined
      const publicKey = dashboardRequestValue(request, 'publicKey') || undefined
      if (!listingId)
        return response.json({ error: 'listingId is required.' }, 422)

      const result = authorizeDashboardMarketplaceInstall(listingId, { licenseToken, publicKey })

      if (!result.authorized) {
        const status = result.reason === 'listing-not-found' ? 404 : 403
        return response.json(result, status)
      }

      return response.json(result)
    }
    catch (error) {
      return dashboardOperationalError(error, 'Failed to authorize marketplace installation.', 'MarketplaceInstall')
    }
  },
})
