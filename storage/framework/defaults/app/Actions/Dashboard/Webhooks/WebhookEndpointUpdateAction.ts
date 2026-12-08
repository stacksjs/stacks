import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { disableWebhookEndpoint, enableWebhookEndpoint, findWebhookEndpoint, updateWebhookEndpoint } from '@stacksjs/notifications/webhooks'
import { response } from '@stacksjs/router'
import { dashboardRequestValue } from '../dashboard-request'
import { requireDashboardAdmin } from '../dashboard-response'
import { eventList, serializeWebhookEndpoint, webhookErrorResponse, webhookId } from './webhook-records'

export default new Action({
  name: 'Webhook Endpoint Update',
  description: 'Changes an endpoint\'s URL or subscribed events, or switches it on or off.',
  method: 'PATCH',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const id = webhookId(request)
    if (!id)
      return response.json({ message: 'A valid endpoint id is required.' }, 400)
    const url = dashboardRequestValue(request, 'url') || undefined
    const events = eventList(request.get('events'))
    const status = dashboardRequestValue(request, 'status')
    if (status && status !== 'active' && status !== 'disabled')
      return response.json({ message: 'status is `active` or `disabled`.' }, 422)
    if (!url && !events && !status)
      return response.json({ message: 'Send url, events or status to change.' }, 422)

    try {
      if (url || events)
        await updateWebhookEndpoint(id, { url, events })
      if (status === 'active')
        await enableWebhookEndpoint(id)
      else if (status === 'disabled')
        await disableWebhookEndpoint(id, dashboardRequestValue(request, 'reason') || 'Disabled from the dashboard.')
      const endpoint = await findWebhookEndpoint(id)
      if (!endpoint)
        return response.json({ message: 'Webhook endpoint not found.' }, 404)
      return response.json({ endpoint: serializeWebhookEndpoint(endpoint) })
    }
    catch (error) {
      return webhookErrorResponse(error, 'The webhook endpoint could not be updated.', 'WebhookEndpointUpdateAction')
    }
  },
})
