import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { rotateWebhookSecret } from '@stacksjs/notifications/webhooks'
import { response } from '@stacksjs/router'
import { dashboardRequestValue } from '../dashboard-request'
import { requireDashboardAdmin } from '../dashboard-response'
import { webhookErrorResponse, webhookId } from './webhook-records'

export default new Action({
  name: 'Webhook Endpoint Rotate Secret',
  description: 'Issues a new signing secret; the old one keeps signing for the overlap window.',
  method: 'POST',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const id = webhookId(request)
    if (!id)
      return response.json({ message: 'A valid endpoint id is required.' }, 400)
    const raw = dashboardRequestValue(request, 'overlap_seconds')
    const overlapSeconds = raw === '' ? undefined : Number(raw)
    if (overlapSeconds !== undefined && (!Number.isSafeInteger(overlapSeconds) || overlapSeconds < 0 || overlapSeconds > 30 * 86_400))
      return response.json({ message: 'overlap_seconds is a whole number of seconds, at most 30 days.' }, 422)

    try {
      const { secret, previousSecretExpiresAt } = await rotateWebhookSecret(id, { overlapSeconds })
      return response.json({ secret, previous_secret_expires_at: previousSecretExpiresAt }, {
        headers: { 'Cache-Control': 'private, no-store', 'Pragma': 'no-cache' },
      })
    }
    catch (error) {
      return webhookErrorResponse(error, 'The webhook secret could not be rotated.', 'WebhookEndpointRotateAction')
    }
  },
})
