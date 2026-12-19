import type { OutboxMessage, OutboxRelayOptions } from '@stacksjs/database/runtime'
import { Outbox } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'

function isMissingTableError(err: unknown): boolean {
  const e = err as { message?: string, code?: string } | null
  const msg = String(e?.message ?? err ?? '').toLowerCase()
  return e?.code === '42P01'
    || e?.code === 'ER_NO_SUCH_TABLE'
    || msg.includes('no such table')
    || msg.includes("doesn't exist")
    || /relation "[^"]*" does not exist/i.test(msg)
}

export type OutboxRelayHandler = (message: OutboxMessage) => void | Promise<void>

let registeredOutboxHandler: OutboxRelayHandler | null = null

/**
 * Register a custom handler for `RelayOutboxJob` to deliver transactional
 * outbox messages (e.g., to Kafka, SQS, SNS, or an application event bus).
 */
export function setDefaultOutboxRelayHandler(handler: OutboxRelayHandler | null): void {
  registeredOutboxHandler = handler
}

async function defaultOutboxHandler(message: OutboxMessage): Promise<void> {
  if (registeredOutboxHandler) {
    await registeredOutboxHandler(message)
    return
  }

  // Fire-and-forget dispatch would acknowledge the row before listeners settle.
  const { dispatchAndCollect } = await import('@stacksjs/events')
  const results = await dispatchAndCollect(message.topic as never, message.payload as never)
  if (results.length === 0)
    throw new Error(`[outbox] No listener registered for topic '${message.topic}'`)
  for (const result of results) {
    if (!result.ok)
      throw result.error
  }
}

export type RelayOutboxJobPayload = Partial<OutboxRelayOptions>

/**
 * Claim due pending rows from `outbox_messages` and deliver them via
 * `Outbox.relay()` with exponential backoff and dead-letter marking.
 *
 * Cleanly no-ops when `outbox_messages` has not been migrated yet.
 */
export default new Job({
  name: 'Database/RelayOutboxJob',
  description: 'Relay pending transactional outbox messages',
  queue: 'default',
  tries: 2,
  backoff: [15],

  async handle(payload?: RelayOutboxJobPayload) {
    try {
      const result = await Outbox.relay({
        handler: payload?.handler ?? defaultOutboxHandler,
        batchSize: payload?.batchSize ?? 50,
        topic: payload?.topic,
        now: payload?.now,
        baseBackoffMs: payload?.baseBackoffMs,
        maxBackoffMs: payload?.maxBackoffMs,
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
      if (isMissingTableError(err)) {
        log.debug('[outbox] RelayOutboxJob skipped: outbox_messages table not migrated yet')
        return { claimed: 0, published: 0, retried: 0, failed: 0, errors: [], skipped: true }
      }
      throw err
    }
  },
})
