import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { createWebhookEndpoint } from '@stacksjs/notifications/webhooks'
import { response } from '@stacksjs/router'
import { dashboardRequestValue } from '../dashboard-request'
import { requireDashboardAdmin } from '../dashboard-response'
import { eventList, serializeWebhookEndpoint, webhookErrorResponse, webhookOwner } from './webhook-records'

export default new Action({
  name: 'Webhook Endpoint Store',
  description: 'Registers a webhook endpoint for an owner and returns its signing secret once.',
  method: 'POST',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const owner = webhookOwner(request)
    if (!owner)
      return response.json({ message: 'owner_type and owner_id are required (64 characters at most).' }, 422)
    const url = dashboardRequestValue(request, 'url')
    if (!url)
      return response.json({ message: 'url is required.' }, 422)
    const events = eventList(request.get('events')) ?? []

    try {
      const { endpoint, secret } = await createWebhookEndpoint(owner, { url, events })
      // The only time the secret leaves the server: the receiver needs it to verify signatures.
      return response.json({ endpoint: serializeWebhookEndpoint(endpoint), secret }, {
        status: 201,
        headers: { 'Cache-Control': 'private, no-store', 'Pragma': 'no-cache' },
      })
    }
    catch (error) {
      return webhookErrorResponse(error, 'The webhook endpoint could not be created.', 'WebhookEndpointStoreAction')
    }
  },
})
