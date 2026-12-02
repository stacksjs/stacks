import { log } from '@stacksjs/logging'
import { deliverWebhook } from '@stacksjs/notifications/webhooks'
import { Job } from '@stacksjs/queue'

/**
 * One outbound webhook attempt (stacksjs/stacks#3573). `dispatchWebhook()`
 * queues one per subscribed endpoint; this signs and sends it, logs the
 * attempt, and queues the next attempt itself with backoff, which is why the
 * queue does not retry it (`tries: 1`): every attempt is its own logged row.
 */
export default new Job({
  name: 'DeliverWebhookJob',
  description: 'Send one outbound webhook attempt',
  queue: 'webhooks',
  tries: 1,

  async handle(payload: { deliveryId: string }) {
    if (!payload?.deliveryId)
      throw new Error('[DeliverWebhookJob] payload.deliveryId is required')
    const result = await deliverWebhook(payload.deliveryId)
    if (result.outcome === 'retrying')
      log.debug(`[webhooks] ${payload.deliveryId} answered ${result.statusCode ?? 'no response'}; retrying in ${result.retryInSeconds}s`)
    else if (result.outcome === 'failed')
      log.warn(`[webhooks] ${payload.deliveryId} failed for good${result.endpointDisabled ? '; its endpoint was disabled' : ''}`)
    return result
  },
})
