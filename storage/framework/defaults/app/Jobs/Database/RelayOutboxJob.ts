import type { OutboxMessage, OutboxRelayOptions } from '@stacksjs/database/runtime'
import { Outbox } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { deliverJobEvent, jobTablesExist, missingJobTable } from '../Support'

export type OutboxRelayHandler = (message: OutboxMessage) => void | Promise<void>

const RELAY_HANDLER = Symbol.for('@stacksjs/defaults:outboxRelayHandler')

/** On `globalThis`: the app and the scheduler can load this file from different copies of the defaults. */
const registered = globalThis as { [RELAY_HANDLER]?: OutboxRelayHandler | null }

/**
 * Register a custom handler for `RelayOutboxJob` to deliver transactional
 * outbox messages (e.g., to Kafka, SQS, SNS, or an application event bus).
 */
export function setDefaultOutboxRelayHandler(handler: OutboxRelayHandler | null): void {
  registered[RELAY_HANDLER] = handler
}

async function defaultOutboxHandler(message: OutboxMessage): Promise<void> {
  const handler = registered[RELAY_HANDLER]

  if (handler) {
    await handler(message)
    return
  }

  await deliverJobEvent(message.topic, message.payload)
}

export type RelayOutboxJobPayload = Partial<OutboxRelayOptions>

/**
 * Claim due pending rows from `outbox_messages` and deliver them via
 * `Outbox.relay()` with exponential backoff and dead-letter marking: to the
 * handler set with `setDefaultOutboxRelayHandler()`, else to the listeners of
 * the event named by the topic. A message nothing listens for fails.
 *
 * Does nothing without the `outbox_messages` table. The framework schedules it
 * every minute once the app sets `database.outbox.relay`.
 */
export default new Job({
  name: 'Database/RelayOutboxJob',
  description: 'Relay pending transactional outbox messages',
  queue: 'default',
  tries: 2,
  backoff: [15],

  async handle(payload?: RelayOutboxJobPayload) {
    if (!payload?.db && !await jobTablesExist('outbox_messages')) {
      log.debug('[outbox] RelayOutboxJob skipped: outbox_messages table not migrated yet')
      return { claimed: 0, published: 0, retried: 0, failed: 0, errors: [], skipped: true }
    }

    try {
      const result = await Outbox.relay({
        handler: payload?.handler ?? defaultOutboxHandler,
        batchSize: payload?.batchSize ?? 50,
        topic: payload?.topic,
        now: payload?.now,
        baseBackoffMs: payload?.baseBackoffMs,
        maxBackoffMs: payload?.maxBackoffMs,
        jitter: payload?.jitter,
        leaseTimeoutMs: payload?.leaseTimeoutMs,
        db: payload?.db,
      })

      if (result.published > 0 || result.failed > 0) {
        log.info(
          `[outbox] relay claimed=${result.claimed} published=${result.published} retried=${result.retried} failed=${result.failed}`,
        )
      }

      return result
    }
    catch (err) {
      if (missingJobTable(err, 'outbox_messages')) {
        log.debug('[outbox] RelayOutboxJob skipped: outbox_messages table not migrated yet')
        return { claimed: 0, published: 0, retried: 0, failed: 0, errors: [], skipped: true }
      }

      throw err
    }
  },
})
