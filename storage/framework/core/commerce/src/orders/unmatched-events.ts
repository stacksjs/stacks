/**
 * Payment webhooks that arrive before their payment row does.
 *
 * A provider can confirm a payment faster than checkout commits it. The event
 * used to be acknowledged and forgotten, so the provider never sent it again
 * and the order stayed PENDING. It is kept here instead and applied as soon as
 * the payment is stored: `placeOrder()`, `payments.store()` and an accepted
 * upsell do that themselves. An app that inserts `payments` rows its own way
 * calls `applyUnmatchedPaymentEvents(transactionId)` after committing, or
 * schedules `applyAllUnmatchedPaymentEvents()`.
 *
 * Answering the provider with an error instead would not do: a payment that
 * has nothing to do with an order (a subscription's) never gets a row, and
 * the provider would retry it for days and then disable the endpoint.
 */

import type { PaymentEvent } from '@stacksjs/payments'
import { db } from '@stacksjs/database/runtime'
import { formatDate, isUniqueViolation } from '@stacksjs/orm'
import { hasTable } from './refund-ledger'

/** Longer than any provider keeps retrying; after it, nobody is coming for the event. */
const KEEP_DAYS = 7

let warnedAboutMissingTable = false

/** Keep an event no payment matches yet. Answers whether it was kept. */
export async function keepUnmatchedPaymentEvent(event: PaymentEvent): Promise<boolean> {
  if (!event.reference)
    return false
  if (!await hasTable('unmatched_payment_events')) {
    if (!warnedAboutMissingTable) {
      warnedAboutMissingTable = true
      // eslint-disable-next-line no-console
      console.warn(`[commerce/webhook] ${event.provider} sent ${event.type} for payment ${event.reference}, which is not stored, and the unmatched_payment_events table to keep it in is missing. Run \`buddy migrate\`.`)
    }
    return false
  }
  const now = new Date()
  // Everything the handlers read. The provider's raw body is left out: it
  // holds the shopper's details, and none of them are needed.
  const payload = JSON.stringify({ ...event, raw: null })
  try {
    await (db as any)
      .deleteFrom('unmatched_payment_events')
      .where('created_at', '<', formatDate(new Date(now.getTime() - KEEP_DAYS * 86_400_000)))
      .execute()
    await (db as any)
      .insertInto('unmatched_payment_events')
      .values({ provider: event.provider, event_id: event.id.slice(0, 255), reference: event.reference, payload, created_at: formatDate(now) })
      .execute()
    return true
  }
  catch (err) {
    if (isUniqueViolation(err))
      return true
    throw err
  }
}

interface KeptRow { id: number, payload: string }

async function applyRows(rows: readonly KeptRow[]): Promise<number> {
  const { applyPaymentEvent } = await import('./webhook')
  let applied = 0
  for (const row of rows) {
    // Applying is idempotent (the event's id is recorded with its change), so
    // the row goes only once its event found a payment.
    if (await applyPaymentEvent(JSON.parse(row.payload) as PaymentEvent) !== 'applied')
      continue
    await (db as any).deleteFrom('unmatched_payment_events').where('id', '=', row.id).execute()
    applied++
  }
  return applied
}

async function keptRows(reference?: string): Promise<KeptRow[]> {
  if (!await hasTable('unmatched_payment_events'))
    return []
  let query = (db as any).selectFrom('unmatched_payment_events').select(['id', 'payload'])
  if (reference !== undefined)
    query = query.where('reference', '=', reference)
  return await query.orderBy('id', 'asc').execute()
}

/**
 * Apply the events that arrived before this payment was stored. Call it after
 * the payment's transaction commits. Answers how many were applied.
 */
export async function applyUnmatchedPaymentEvents(reference: string | null | undefined): Promise<number> {
  return reference ? await applyRows(await keptRows(reference)) : 0
}

/** Apply every kept event whose payment exists by now. For the scheduler. */
export async function applyAllUnmatchedPaymentEvents(): Promise<number> {
  return await applyRows(await keptRows())
}

/**
 * The same, for a caller whose own work has committed and must not be reported
 * as failed: the events stay kept, and are applied by the next call.
 */
export async function catchUpPaymentEvents(reference: string | null | undefined): Promise<number> {
  try {
    return await applyUnmatchedPaymentEvents(reference)
  }
  catch (error) {
    // eslint-disable-next-line no-console
    console.error(`[commerce/webhook] could not apply the kept events of payment ${reference}:`, error)
    return 0
  }
}
