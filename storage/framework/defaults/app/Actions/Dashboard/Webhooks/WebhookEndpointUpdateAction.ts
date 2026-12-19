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
    const rawUrl = request.get<unknown>('url')
    const url = typeof rawUrl === 'string' ? rawUrl.trim() : undefined
    if (rawUrl !== undefined && !url)
      return response.json({ message: 'url must be non-empty text.' }, 422)
    const rawEvents = request.get<unknown>('events')
    const events = eventList(rawEvents)
    if (rawEvents !== undefined && !events?.length)
      return response.json({ message: 'Supply event names or * for all events.' }, 422)
    const rawStatus = request.get<unknown>('status')
    const status = typeof rawStatus === 'string' ? rawStatus.trim() : undefined
    if (rawStatus !== undefined && status !== 'active' && status !== 'disabled')
      return response.json({ message: 'status is `active` or `disabled`.' }, 422)
    if (!url && !events && !status)
      return response.json({ message: 'Send url, events or status to change.' }, 422)

    try {
      // The editor resends the current status on ordinary edits. Only a
      // transition should reset failure counts or replace the disable reason.
      let endpoint = url || events
        ? await updateWebhookEndpoint(id, { url, events })
        : await findWebhookEndpoint(id)
      const reason = dashboardRequestValue(request, 'reason')
      if (endpoint && status === 'active' && endpoint.status !== status) {
        await enableWebhookEndpoint(id)
        endpoint = await findWebhookEndpoint(id)
      }
      else if (endpoint && status === 'disabled' && (endpoint.status !== status || reason)) {
        await disableWebhookEndpoint(id, reason || 'Disabled from the dashboard.')
        endpoint = await findWebhookEndpoint(id)
      }
      if (!endpoint)
        return response.json({ message: 'Webhook endpoint not found.' }, 404)
      return response.json({ endpoint: serializeWebhookEndpoint(endpoint) })
    }
    catch (error) {
      return webhookErrorResponse(error, 'The webhook endpoint could not be updated.', 'WebhookEndpointUpdateAction')
    }
  },
})
