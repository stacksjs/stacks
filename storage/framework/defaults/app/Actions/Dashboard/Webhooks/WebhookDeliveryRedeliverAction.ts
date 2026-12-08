import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { redeliverWebhook } from '@stacksjs/notifications/webhooks'
import { response } from '@stacksjs/router'
import { requireDashboardAdmin } from '../dashboard-response'
import { serializeWebhookDelivery, webhookErrorResponse, webhookId } from './webhook-records'

export default new Action({
  name: 'Webhook Delivery Redeliver',
  description: 'Sends a past delivery\'s exact body again under the same message id.',
  method: 'POST',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const id = webhookId(request)
    if (!id)
      return response.json({ message: 'A valid delivery id is required.' }, 400)
    try {
      return response.json({ delivery: serializeWebhookDelivery(await redeliverWebhook(id)) }, 202)
    }
    catch (error) {
      return webhookErrorResponse(error, 'The delivery could not be queued again.', 'WebhookDeliveryRedeliverAction')
    }
  },
})
