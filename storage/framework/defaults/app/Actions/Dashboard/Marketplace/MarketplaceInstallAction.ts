import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { readDashboardJsonBody } from '../dashboard-request'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { authorizeDashboardMarketplaceInstall } from './marketplace-service'

export default new Action({
  name: 'MarketplaceInstall',
  description: 'Authorize installation of a free or licensed paid Stacks Marketplace listing',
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
      const licenseToken = typeof body.data.licenseToken === 'string' ? body.data.licenseToken.trim() : undefined
      const publicKey = typeof body.data.publicKey === 'string' ? body.data.publicKey.trim() : undefined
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
      return dashboardOperationalError('Failed to authorize marketplace installation.', error)
    }
  },
})
