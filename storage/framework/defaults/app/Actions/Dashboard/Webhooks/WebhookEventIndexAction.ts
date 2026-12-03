import { Action } from '@stacksjs/actions/runtime'
import { webhookEventCatalogue } from '@stacksjs/notifications/webhooks'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'Webhook Event Catalogue',
  description: 'Lists the webhook events this app declares in notification.webhooks.events.',
  method: 'GET',
  apiResponse: true,
  async handle() {
    const events = webhookEventCatalogue()
    // Empty means the app declares none, so any well-formed name is accepted.
    return response.json({ events, restricted: events.length > 0 })
  },
})
