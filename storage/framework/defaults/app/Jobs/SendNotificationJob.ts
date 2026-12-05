import type { NotificationChannel, NotificationPayload, NotificationRecipient, NotifyOptions } from '@stacksjs/notifications'
import { log } from '@stacksjs/logging'
import { notify } from '@stacksjs/notifications'
import { job as dispatchJob, Job } from '@stacksjs/queue'

/**
 * Background notification delivery.
 *
 * `notifyQueue(...)` and `notifyLater(...)` dispatch a `SendNotificationJob`
 * per target queue with the recipient, the payload, the channels routed to
 * that queue and the caller's options; this is its handler. It delivers with
 * `notify(...)`, so preferences, locale and channel drivers apply exactly as
 * they do for an immediate send.
 *
 * When some channels fail, only those are tried again, as a new job after a
 * backoff, up to `MAX_ATTEMPTS` in all; a channel that already delivered is
 * never sent twice. The last failed attempt throws, so it is recorded as a
 * failed job.
 */
interface SendNotificationPayload {
  recipient: NotificationRecipient
  payload: NotificationPayload
  channels: NotificationChannel[]
  options?: NotifyOptions
  connection?: string
  /** 1 for the first attempt. */
  attempt?: number
}

const MAX_ATTEMPTS = 3
const BACKOFF_SECONDS = [10, 30, 60]

export default new Job({
  name: 'SendNotification',
  description: 'Deliver a queued notification on its channels (background)',
  queue: 'notifications',
  // Retries are per channel (below), so the worker must not repeat the whole job.
  tries: 1,

  async handle(data: SendNotificationPayload) {
    if (!data?.recipient || !data.payload || !Array.isArray(data.channels))
      throw new Error('[SendNotification] recipient, payload and channels are required')

    const attempt = data.attempt ?? 1
    const results = await notify(data.recipient, data.payload, data.channels, data.options ?? {})
    const failed = results.filter(r => !r.success)
    const delivered = results.filter(r => r.success).map(r => r.channel)
    if (failed.length === 0) {
      log.debug(`[SendNotification] delivered on ${delivered.join(', ') || 'no channel'}`)
      return { delivered, attempt }
    }

    const reasons = failed.map(r => `${r.channel}: ${r.error?.message ?? 'failed'}`).join('; ')
    if (attempt >= MAX_ATTEMPTS)
      throw new Error(`[SendNotification] gave up after ${attempt} attempts: ${reasons}`)

    log.warn(`[SendNotification] attempt ${attempt} failed (${reasons}); retrying ${failed.map(r => r.channel).join(', ')}`)
    let retry = dispatchJob('SendNotificationJob', { ...data, channels: failed.map(r => r.channel), attempt: attempt + 1 })
      .delay(BACKOFF_SECONDS[attempt - 1] ?? BACKOFF_SECONDS[BACKOFF_SECONDS.length - 1]!)
    if (data.connection && typeof (retry as unknown as { onConnection?: (c: string) => typeof retry }).onConnection === 'function')
      retry = (retry as unknown as { onConnection: (c: string) => typeof retry }).onConnection(data.connection)
    await retry.dispatch()
    return { delivered, attempt, retrying: failed.map(r => r.channel) }
  },
})
