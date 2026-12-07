import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { log } from '@stacksjs/logging'
import { deleteWebhookEndpoint, findWebhookEndpoint } from '@stacksjs/notifications/webhooks'
import { response } from '@stacksjs/router'
import { requireDashboardAdmin } from '../dashboard-response'
import { webhookErrorResponse, webhookId } from './webhook-records'

export default new Action({
  name: 'Webhook Endpoint Destroy',
  description: 'Deletes an outbound webhook endpoint.',
  method: 'DELETE',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const id = webhookId(request)
    if (!id)
      return response.json({ message: 'A valid endpoint id is required.' }, 400)

    try {
      const existing = await findWebhookEndpoint(id)
      if (!existing)
        return response.json({ message: 'Webhook endpoint not found.' }, 404)
      await deleteWebhookEndpoint(id)
      const actor = await request.user?.().catch(() => null)
      log.info('[dashboard/webhooks] endpoint deleted', { actorId: actor?.id ?? null, endpointId: id })
      return response.json({ deleted: true, id })
    }
    catch (error) {
      return webhookErrorResponse(error, 'The webhook endpoint could not be deleted.', 'WebhookEndpointDestroyAction')
    }
  },
})
