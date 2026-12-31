import type { NotificationChannel, NotificationPayload, NotificationRecipient, NotifyOptions } from '@stacksjs/notifications'
import { createHash } from 'node:crypto'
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
  deliveredChannels?: NotificationChannel[]
  options?: NotifyOptions
  connection?: string
}

const DELIVERED_TTL_MS = 10 * 60 * 1000
const MAX_DELIVERED_TRACKING = 5_000
const deliveredChannelCache = new Map<string, { channels: Set<NotificationChannel>, expiresAt: number }>()

function deliveryTrackingKey(jobPayload: SendNotificationJobPayload): string {
  const opts = jobPayload.options as Record<string, unknown> | undefined
  if (typeof opts?.idempotencyKey === 'string' && opts.idempotencyKey)
    return `idem:${opts.idempotencyKey}`

  return createHash('sha256')
    .update(JSON.stringify([jobPayload.recipient, jobPayload.payload, jobPayload.channels ?? ['email']]))
    .digest('hex')
}

function getAlreadyDelivered(key: string): Set<NotificationChannel> {
  const now = Date.now()
  const entry = deliveredChannelCache.get(key)
  if (!entry)
    return new Set()

  if (entry.expiresAt <= now) {
    deliveredChannelCache.delete(key)
    return new Set()
  }

  return entry.channels
}

function recordDelivered(key: string, succeeded: NotificationChannel[]): void {
  if (succeeded.length === 0)
    return

  const now = Date.now()

  if (deliveredChannelCache.size >= MAX_DELIVERED_TRACKING) {
    for (const [k, v] of deliveredChannelCache) {
      if (v.expiresAt <= now || deliveredChannelCache.size >= MAX_DELIVERED_TRACKING)
        deliveredChannelCache.delete(k)
      if (deliveredChannelCache.size < MAX_DELIVERED_TRACKING)
        break
    }
  }

  const existing = deliveredChannelCache.get(key)
  const set = existing && existing.expiresAt > now ? existing.channels : new Set<NotificationChannel>()
  for (const ch of succeeded)
    set.add(ch)
  deliveredChannelCache.set(key, { channels: set, expiresAt: now + DELIVERED_TTL_MS })
}

export function resetDeliveredNotificationTracking(): void {
  deliveredChannelCache.clear()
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

    const requestedChannels: NotificationChannel[] = Array.isArray(jobPayload.channels) && jobPayload.channels.length > 0
      ? jobPayload.channels
      : ['email']

    const trackingKey = deliveryTrackingKey(jobPayload)
    const alreadyDelivered = new Set<NotificationChannel>([
      ...(Array.isArray(jobPayload.deliveredChannels) ? jobPayload.deliveredChannels : []),
      ...getAlreadyDelivered(trackingKey),
    ])

    const pendingChannels = requestedChannels.filter(ch => !alreadyDelivered.has(ch))

    if (pendingChannels.length === 0) {
      deliveredChannelCache.delete(trackingKey)
      return {
        delivered: requestedChannels.length,
        failed: 0,
        channels: requestedChannels,
        results: [],
      }
    }

    const results = await notify(
      jobPayload.recipient,
      jobPayload.payload,
      pendingChannels,
      {
        ...(jobPayload.options ?? {}),
        immediate: true,
      },
    )

    const succeededChannels = results.filter(r => r.success).map(r => r.channel)
    const failed = results.filter(r => !r.success)
    const delivered = results.length - failed.length

    if (failed.length > 0) {
      recordDelivered(trackingKey, succeededChannels)
      jobPayload.deliveredChannels = Array.from(new Set([...alreadyDelivered, ...succeededChannels]))
      const summary = failed
        .map(r => `${r.channel}: ${r.error instanceof Error ? r.error.message : String(r.error ?? 'delivery failed')}`)
        .join('; ')
      // Re-throw so the queue worker retries only the failed channels according
      // to backoff without duplicating channels that already succeeded.
      throw new Error(`[SendNotificationJob] delivery failed for ${failed.length}/${results.length} channel(s): ${summary}`)
    }

    deliveredChannelCache.delete(trackingKey)
    log.debug(`[SendNotificationJob] delivered across ${delivered} channel(s) (${pendingChannels.join(', ')})`)
    return {
      delivered,
      failed: 0,
      channels: pendingChannels,
      results,
    }
  },
})
