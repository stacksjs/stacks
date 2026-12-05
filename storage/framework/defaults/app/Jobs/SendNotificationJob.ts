import type { NotificationChannel, NotificationPayload, NotificationRecipient, NotifyOptions } from '@stacksjs/notifications'
import { log } from '@stacksjs/logging'
import { notify } from '@stacksjs/notifications'
import { Job } from '@stacksjs/queue'

/**
 * Background notification delivery job.
 *
 * `notify.queue(...)` and `notify.later(...)` (as well as `notify(...)` when
 * `payload.shouldQueue` is true) dispatch to `SendNotificationJob`. Without
 * this handler, queued notifications would fail to resolve in the worker or
 * fall back to synchronous delivery.
 *
 * Always invokes `notify(..., { ...options, immediate: true })` so the worker
 * delivers through the configured channels without re-enqueueing.
 */
export interface SendNotificationJobPayload {
  recipient: NotificationRecipient
  payload: NotificationPayload
  channels?: NotificationChannel[]
  options?: NotifyOptions
  connection?: string
}

export default new Job({
  name: 'SendNotificationJob',
  description: 'Deliver a queued notification across its requested channels (background)',
  queue: 'notifications',
  tries: 3,
  backoff: [10, 30, 60],

  async handle(jobPayload: SendNotificationJobPayload) {
    if (!jobPayload?.recipient || !jobPayload?.payload) {
      throw new Error('[SendNotificationJob] payload.recipient and payload.payload are required')
    }

    const channels: NotificationChannel[] = Array.isArray(jobPayload.channels) && jobPayload.channels.length > 0
      ? jobPayload.channels
      : ['email']

    const results = await notify(
      jobPayload.recipient,
      jobPayload.payload,
      channels,
      {
        ...(jobPayload.options ?? {}),
        immediate: true,
      },
    )

    const failed = results.filter(r => !r.success)
    const delivered = results.length - failed.length

    if (failed.length > 0) {
      const summary = failed
        .map(r => `${r.channel}: ${r.error instanceof Error ? r.error.message : String(r.error ?? 'delivery failed')}`)
        .join('; ')
      // Re-throw so the queue worker retries according to the configured backoff
      // rather than silently dropping failed channel deliveries.
      throw new Error(`[SendNotificationJob] delivery failed for ${failed.length}/${results.length} channel(s): ${summary}`)
    }

    log.debug(`[SendNotificationJob] delivered across ${delivered} channel(s) (${channels.join(', ')})`)
    return {
      delivered,
      failed: 0,
      channels,
      results,
    }
  },
})
