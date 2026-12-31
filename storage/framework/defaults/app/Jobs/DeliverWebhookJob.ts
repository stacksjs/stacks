import { log } from '@stacksjs/logging'
import { deliverWebhook } from '@stacksjs/notifications/webhooks'
import { Job } from '@stacksjs/queue'

/**
 * One outbound webhook attempt (stacksjs/stacks#3573). `dispatchWebhook()`
 * queues one per subscribed endpoint; this signs and sends it, logs the
 * attempt, and queues the next attempt itself with backoff: every attempt is
 * its own logged row, and a receiver that fails does not fail this job.
 *
 * The queue's own tries are for this app failing, such as a database or queue
 * that was away. Running the job again never sends an attempt that was
 * recorded; one that was cut off is sent again once its lease has run out,
 * which the first delay outlasts.
 */
export default new Job({
  name: 'DeliverWebhookJob',
  description: 'Send one outbound webhook attempt',
  queue: 'webhooks',
  tries: 4,
  backoff: [90, 300, 900],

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
