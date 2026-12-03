import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { findWebhookEndpoint, webhookDeliveries } from '@stacksjs/notifications/webhooks'
import { response } from '@stacksjs/router'
import { dashboardRequestValue } from '../dashboard-request'
import { serializeWebhookDelivery, webhookErrorResponse, webhookId } from './webhook-records'

export default new Action({
  name: 'Webhook Delivery Index',
  description: 'The delivery log of one endpoint, newest attempt first.',
  method: 'GET',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const id = webhookId(request)
    if (!id)
      return response.json({ message: 'A valid endpoint id is required.' }, 400)
    const limit = Math.min(500, Math.max(1, Number.parseInt(dashboardRequestValue(request, 'limit') || '100', 10) || 100))
    try {
      if (!await findWebhookEndpoint(id))
        return response.json({ message: 'Webhook endpoint not found.' }, 404)
      return response.json({ deliveries: (await webhookDeliveries(id, limit)).map(serializeWebhookDelivery) })
    }
    catch (error) {
      return webhookErrorResponse(error, 'The delivery log could not be read.', 'WebhookDeliveryIndexAction')
    }
  },
})
