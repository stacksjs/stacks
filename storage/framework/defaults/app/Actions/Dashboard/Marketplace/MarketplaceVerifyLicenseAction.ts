import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { readDashboardJsonBody } from '../dashboard-request'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { verifyDashboardMarketplaceLicense } from './marketplace-service'

export default new Action({
  name: 'MarketplaceVerifyLicense',
  description: 'Verify a signed Ed25519 Stacks Marketplace license token',
  method: 'POST',
  async handle(request) {
    const denied = requireDashboardAdmin(request)
    if (denied)
      return denied

    try {
      const body = await readDashboardJsonBody(request)
      if (!body.ok)
        return body.response

      const token = String(body.data.token ?? '').trim()
      const listingId = typeof body.data.listingId === 'string' ? body.data.listingId.trim() : undefined
      const publicKey = typeof body.data.publicKey === 'string' ? body.data.publicKey.trim() : undefined
      if (!token)
        return response.json({ error: 'token is required.' }, 422)

      const result = verifyDashboardMarketplaceLicense(token, { listingId, publicKey })
      return response.json(result, result.valid ? 200 : 403)
    }
    catch (error) {
      return dashboardOperationalError('Failed to verify marketplace license.', error)
    }
  },
})
