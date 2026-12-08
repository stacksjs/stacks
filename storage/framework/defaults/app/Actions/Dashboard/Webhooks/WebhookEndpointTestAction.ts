import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { sendTestWebhook } from '@stacksjs/notifications/webhooks'
import { response } from '@stacksjs/router'
import { requireDashboardAdmin } from '../dashboard-response'
import { serializeWebhookDelivery, webhookErrorResponse, webhookId } from './webhook-records'

export default new Action({
  name: 'Webhook Endpoint Test',
  description: 'Queues a `webhook.test` event to one endpoint, whatever it subscribes to.',
  method: 'POST',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const id = webhookId(request)
    if (!id)
      return response.json({ message: 'A valid endpoint id is required.' }, 400)
    try {
      return response.json({ delivery: serializeWebhookDelivery(await sendTestWebhook(id)) }, 202)
    }
    catch (error) {
      return webhookErrorResponse(error, 'The test event could not be queued.', 'WebhookEndpointTestAction')
    }
  },
})
