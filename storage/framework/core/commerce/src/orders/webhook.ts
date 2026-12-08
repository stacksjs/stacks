/**
 * Commerce's payment webhook handling (stacksjs/stacks#1879 Co-17, #665).
 *
 * Orders sat at PENDING forever when a provider's webhook was the only news of
 * a payment. These handlers apply the three events commerce cares about, from
 * whichever provider `config.payment.driver` names:
 *
 *   - `payment.succeeded` -> payment succeeded, order PROCESSING
 *   - `payment.failed` -> payment failed with its reason, order CANCELLED
 *   - `refund.succeeded` -> the refund added to the payment's refunded amount;
 *     payment `refunded` and order REFUNDED once it covers the whole payment,
 *     `partiallyRefunded` (order untouched) until then
 *
 * They take the payment driver's `PaymentEvent`. They used to take Stripe
 * events through `registerCommerceWebhookHandlers()`, which nothing called and
 * which only Stripe could feed. An event's `reference` is the provider's id
 * for the payment - a Stripe PaymentIntent, an Adyen pspReference - which is
 * what an order's `payments.transaction_id` holds.
 *
 * Idempotency: every event's `(provider, id)` is recorded in
 * `payment_webhook_events` (the `PaymentWebhookEvent` model) in the same
 * transaction as the update, so a provider's retry is a no-op. The handlers
 * used to write a `stripe_webhook_events` table no migration created, so every
 * retry was applied again, and a `failure_reason` column the payments table did
 * not have, so every failed payment rolled back instead of cancelling its order.
 *
 * Verify before reaching this: the driver's `verifyWebhook` checks the
 * signature, and an unverified body is the obvious way to forge a payment.
 *
 * @example
 * ```ts
 * import { paymentDriver } from '@stacksjs/payments'
 * import { orders } from '@stacksjs/commerce'
 *
 * route.post('/webhooks/payments', async (request) => {
 *   const payments = paymentDriver()
 *   const events = await payments.verifyWebhook({ payload: await request.text(), headers: request.headers })
 *   for (const event of events)
 *     await orders.handleCommercePaymentEvent(event)
 *   return payments.acknowledgeWebhook()
 * })
 * ```
 */

import type { PaymentDriver, PaymentEvent } from '@stacksjs/payments'
import type { OrderStatus } from './events'
import { db, lockRow, mutationCount, sqlHelpers, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { env } from '@stacksjs/env'
import { formatDate } from '@stacksjs/orm'
import { handleLicensePaymentEvent } from '../licensing/service'
import { completeUpsellPayment } from '../upsells'
import { adjustInventoryOnConnection } from '../utils/inventory-adjustment'
import { canTransition, emitOrderCancelled, emitOrderPaid, emitOrderRefunded } from './events'

/**
 * Look up an order by its associated payment's `transaction_id`
 * (which is the Stripe payment intent id). Returns null when no
 * order matches — common during the brief window between Stripe
 * sending `payment_intent.succeeded` and the local commit
 * landing.
 */
async function findOrderByPaymentIntent(paymentIntentId: string): Promise<Record<string, unknown> | null> {
  const payment = await db
    .selectFrom('payments')
    .where('transaction_id', '=', paymentIntentId)
    .selectAll()
    .executeTakeFirst()
  if (!payment) return null
  const order = await db
    .selectFrom('orders')
    .where('id', '=', payment.order_id)
    .selectAll()
    .executeTakeFirst()
  return order ?? null
}

/**
 * Record the event, answering whether it is new. The insert runs in the
 * caller's transaction, so a concurrent retry cannot slip past.
 *
 * Without the table - an app that has not migrated since it was added - the
 * event is applied anyway, with a warning once: double-applying a retry is
 * recoverable, dropping a payment is not.
 */
let warnedAboutMissingDedupTable = false

async function recordEventOrSkip(event: PaymentEvent, trx: any): Promise<boolean> {
  try {
    const now = formatDate(new Date())
    await trx
      .insertInto('payment_webhook_events')
      .values({
        provider: event.provider,
        event_id: event.id,
        processed_at: now,
        created_at: now,
      })
      .execute()
    return true
  }
  catch (err: any) {
    // Unique constraint hit = already processed = skip.
    if (isUniqueViolation(err))
      return false
    if (isMissingTableError(err)) {
      if (!warnedAboutMissingDedupTable) {
        warnedAboutMissingDedupTable = true
        // eslint-disable-next-line no-console
        console.warn('[commerce/webhook] payment_webhook_events table missing - provider retries will be applied again. Run `buddy migrate` to enable dedup.')
      }
      return true
    }
    throw err
  }
}

/**
 * True when the error is just "table not migrated yet". Each dialect phrases
 * it differently; the Postgres form (`relation "..." does not exist` / SQLSTATE
 * 42P01) was previously missed, so this fail-open guard hard-failed on an
 * un-migrated Postgres DB instead of degrading (stacksjs/stacks#1976). Scoped
 * to `undefined_table` so a real `column ... does not exist` bug still throws.
 */
function isMissingTableError(err: unknown): boolean {
  const e = err as { message?: string, code?: string } | null
  const msg = e?.message ?? ''
  return e?.code === '42P01' // postgres SQLSTATE: undefined_table
    || msg.includes('no such table') // sqlite
    || msg.includes("doesn't exist") // mysql
    || /relation "[^"]*" does not exist/i.test(msg) // postgres wording
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { message?: string, code?: string } | null
  const msg = e?.message ?? ''
  return e?.code === '23505' // postgres SQLSTATE: unique_violation
    || msg.includes('UNIQUE constraint') // sqlite
    || msg.includes('Duplicate entry') // mysql
    || /duplicate key value/i.test(msg) // postgres wording
}

/**
 * Restore decremented product inventory for an order's line items inside the
 * active transaction. Gracefully no-ops when `order_items` or `products`
 * tables are absent in minimal schemas.
 */
async function restoreOrderInventory(trx: any, orderId: number, now: string): Promise<number> {
  let items: Array<{ product_id?: number | null, quantity?: number | null }>
  try {
    items = await trx
      .selectFrom('order_items')
      .where('order_id', '=', orderId)
      .select(['product_id', 'quantity'])
      .execute() as Array<{ product_id?: number | null, quantity?: number | null }>
  }
  catch (err) {
    if (isMissingTableError(err))
      return 0
    throw err
  }

  let restoredUnits = 0
  for (const item of items) {
    const productId = Number(item.product_id)
    const quantity = Number(item.quantity)
    if (!Number.isSafeInteger(productId) || productId <= 0)
      continue
    if (!Number.isSafeInteger(quantity) || quantity <= 0)
      continue

    try {
      const affected = await adjustInventoryOnConnection(trx, productId, quantity, now)
      if (affected > 0)
        restoredUnits += quantity
    }
    catch (err) {
      if (isMissingTableError(err))
        return restoredUnits
      throw err
    }
  }

  return restoredUnits
}

/**
 * A payment succeeded. Marks the linked payment row and order row in a single
 * transaction. Idempotent via `recordEventOrSkip` — duplicate webhook retries
 * never re-emit `order:paid`.
 */
async function handlePaymentSucceeded(event: PaymentEvent): Promise<void> {
  const paymentIntentId = event.reference
  if (!paymentIntentId) return

  let isNew = false
  let updated = false

  await db.transaction(async (trx: any) => {
    // Look up payment BEFORE recording the webhook dedup row so webhooks that
    // arrive before the order/payment transaction commits are never permanently
    // swallowed and dropped on provider retries.
    const payment = await trx
      .selectFrom('payments')
      .where('transaction_id', '=', paymentIntentId)
      .selectAll()
      .executeTakeFirst()
    if (!payment) return

    isNew = await recordEventOrSkip(event, trx)
    if (!isNew) return // already processed

    await lockRow(trx, 'payments', { id: Number(payment.id) })

    const now = formatDate(new Date())
    await trx
      .updateTable('payments')
      .set({ status: 'succeeded', updated_at: now })
      .where('id', '=', payment.id)
      .execute()

    // Move the order out of PENDING if it's still there. We use
    // the same updateStatus guard via the state machine in events.ts
    // (PENDING → PROCESSING is legal). Don't force the transition
    // for orders already past PROCESSING — those advanced via a
    // different path and we shouldn't regress them.
    const order = await trx
      .selectFrom('orders')
      .where('id', '=', payment.order_id)
      .selectAll()
      .executeTakeFirst()
    if (order && order.status === 'PENDING') {
      await trx
        .updateTable('orders')
        .set({ status: 'PROCESSING', updated_at: now })
        .where('id', '=', order.id)
        .execute()
      updated = true
    }
  }, sqliteWriteOptions())

  // Fire-and-forget event emission AFTER the transaction commits ONLY when
  // this delivery was new AND actually transitioned the order.
  if (!isNew || !updated) return
  const order = await findOrderByPaymentIntent(paymentIntentId)
  if (order) await emitOrderPaid(order)
}

/**
 * A payment failed. Marks the payment failed, cancels the linked order,
 * restores decremented product inventory, and records the provider's reason
 * on the payment row for ops triage. Never emits on duplicate retries.
 */
async function handlePaymentFailed(event: PaymentEvent): Promise<void> {
  const paymentIntentId = event.reference
  if (!paymentIntentId) return

  const reason = event.reason ?? 'payment failed'
  let isNew = false
  let updated = false

  await db.transaction(async (trx: any) => {
    const payment = await trx
      .selectFrom('payments')
      .where('transaction_id', '=', paymentIntentId)
      .selectAll()
      .executeTakeFirst()
    if (!payment) return

    isNew = await recordEventOrSkip(event, trx)
    if (!isNew) return

    await lockRow(trx, 'payments', { id: Number(payment.id) })

    const now = formatDate(new Date())
    await trx
      .updateTable('payments')
      .set({ status: 'failed', failure_reason: reason.slice(0, 1000), updated_at: now })
      .where('id', '=', payment.id)
      .execute()

    const order = await trx
      .selectFrom('orders')
      .where('id', '=', payment.order_id)
      .selectAll()
      .executeTakeFirst()
    if (order && order.status === 'PENDING') {
      await trx
        .updateTable('orders')
        .set({ status: 'CANCELLED', updated_at: now })
        .where('id', '=', order.id)
        .execute()
      await restoreOrderInventory(trx, Number(order.id), now)
      updated = true
    }
  }, sqliteWriteOptions())

  if (!isNew || !updated) return
  const order = await findOrderByPaymentIntent(paymentIntentId)
  if (order) await emitOrderCancelled(order, reason)
}

/**
 * A refund succeeded. Adds it to the payment's refunded amount; a refund that
 * covers what is left marks the payment `refunded`, transitions the order to
 * REFUNDED, and restores decremented product inventory; a smaller one marks
 * the payment `partiallyRefunded` and leaves the order where it is, since
 * REFUNDED is terminal. It used to mark both refunded on any refund at all,
 * and to overwrite the refunded amount rather than add to it.
 *
 * A refund larger than what is left is not recorded and is logged: the
 * provider has refunded more than this database thinks was taken, which a
 * person needs to look at - most likely the same refund recorded by hand in
 * the dashboard as well.
 *
 * A provider that states the refunded total instead (`refundedTotal`) has
 * the difference from what is recorded applied, so a total already reached -
 * a retry, or an older delivery arriving late - changes nothing.
 */
async function handleRefundSucceeded(event: PaymentEvent): Promise<void> {
  const paymentIntentId = event.reference
  if (!paymentIntentId) return

  const statedTotal = event.refundedTotal?.amount
  const given = statedTotal ?? event.amount?.amount ?? 0
  if (!Number.isSafeInteger(given) || given <= 0) return

  let isNew = false
  let fullyRefunded = false
  let applied = false
  let refundAmount = 0

  await db.transaction(async (trx: any) => {
    const initialPayment = await trx
      .selectFrom('payments')
      .where('transaction_id', '=', paymentIntentId)
      .select(['id'])
      .executeTakeFirst()
    if (!initialPayment) return

    isNew = await recordEventOrSkip(event, trx)
    if (!isNew) return

    await lockRow(trx, 'payments', { id: Number(initialPayment.id) })
    const payment = await trx
      .selectFrom('payments')
      .where('id', '=', initialPayment.id)
      .selectAll()
      .executeTakeFirst()
    if (!payment) return

    const already = Number(payment.refund_amount ?? 0)
    refundAmount = statedTotal === undefined ? given : statedTotal - already
    if (refundAmount <= 0) return
    const total = already + refundAmount
    if (total > Number(payment.amount)) {
      // eslint-disable-next-line no-console
      console.warn(`[commerce/webhook] ${event.provider} refunded ${refundAmount} of payment ${payment.id}, which has ${Number(payment.amount) - already} left to refund; not recorded.`)
      return
    }

    fullyRefunded = total === Number(payment.amount)
    const now = formatDate(new Date())
    const dialect = sqlHelpers(env.DB_CONNECTION || 'sqlite')
    const p = dialect.param
    // Compare-and-swap on `refund_amount` so a concurrent refundOrder() or
    // overlapping webhook delivery can never double-count or double-restock.
    const cas = await trx.unsafe(
      `UPDATE payments
       SET status = ${p(1)}, refund_amount = ${p(2)}, updated_at = ${p(3)}
       WHERE id = ${p(4)}
         AND COALESCE(refund_amount, 0) = ${p(5)}`,
      [fullyRefunded ? 'refunded' : 'partiallyRefunded', total, now, Number(payment.id), already],
    )
    if (mutationCount(cas) === 0)
      return
    applied = true

    if (!fullyRefunded) return
    const order = await trx
      .selectFrom('orders')
      .where('id', '=', payment.order_id)
      .selectAll()
      .executeTakeFirst()
    if (order && canTransition(order.status as OrderStatus, 'REFUNDED')) {
      await trx
        .updateTable('orders')
        .set({ status: 'REFUNDED', updated_at: now })
        .where('id', '=', order.id)
        .execute()
      await restoreOrderInventory(trx, Number(order.id), now)
    }
  }, sqliteWriteOptions())

  if (!isNew || !applied) return
  const order = await findOrderByPaymentIntent(paymentIntentId)
  if (order && fullyRefunded) await emitOrderRefunded(order, refundAmount)
}

/**
 * Apply a verified payment event to the order it concerns. Answers whether
 * commerce acted on it; events it has no use for are left alone.
 */
export async function handleCommercePaymentEvent(event: PaymentEvent): Promise<boolean> {
  switch (event.type) {
    case 'payment.succeeded':
      // A post-purchase offer whose payment needed the shopper (3-D Secure)
      // waits as a pending acceptance; this is what finishes it.
      if (event.reference && await completeUpsellPayment(event.reference, { succeeded: true, provider: event.provider }))
        return true
      await handlePaymentSucceeded(event)
      return true
    case 'payment.failed':
      // A failed upsell payment releases its stock and leaves the order alone:
      // the order was paid for already, so it must not be cancelled.
      if (event.reference && await completeUpsellPayment(event.reference, { succeeded: false, reason: event.reason, provider: event.provider }))
        return true
      await handlePaymentFailed(event)
      return true
    case 'refund.succeeded':
      await handleRefundSucceeded(event)
      return true
    default:
      return false
  }
}

/**
 * A provider's webhook delivery, start to finish: verified by the payment
 * driver, applied to orders and to licenses, answered the way the provider
 * expects. This is
 * what the framework mounts at `POST /webhooks/payments`.
 *
 * - No webhook secret configured: 401 `missing-config`, so nothing
 *   unauthenticated is ever applied.
 * - A signature that does not verify: 400 `invalid-signature`.
 * - Anything failing while applying an event throws, which answers 500 and
 *   makes the provider retry. The event's dedup row rolled back with it, so
 *   the retry is applied, not skipped.
 *
 * `driver` defaults to the configured one; tests pass their own. `orders:
 * false` skips applying payments to orders, for an app that sells plans and
 * has no commerce surface.
 */
export async function receivePaymentWebhook(request: Request, driver?: PaymentDriver, options: { orders?: boolean } = {}): Promise<Response> {
  const { handleWebhookEvent, paymentDriver, WebhookNotConfiguredError, WebhookSignatureError } = await import('@stacksjs/payments')
  const payments = driver ?? paymentDriver()

  let events: PaymentEvent[]
  try {
    events = await payments.verifyWebhook({ payload: await request.text(), headers: request.headers })
  }
  catch (error) {
    if (error instanceof WebhookNotConfiguredError)
      return Response.json({ ok: false, reason: 'missing-config' }, { status: 401 })
    if (error instanceof WebhookSignatureError)
      return Response.json({ ok: false, reason: 'invalid-signature' }, { status: 400 })
    throw error
  }

  for (const event of events) {
    // `orders: false` in an app without the commerce surface: no orders to apply payments to.
    if (options.orders !== false)
      await handleCommercePaymentEvent(event)
    // A license purchase is recognised by its reference, so every other
    // event passes through untouched (see `licensing/service.ts`).
    await handleLicensePaymentEvent(event)
    // Stripe's billing events - subscriptions, checkouts, invoices - keep the
    // `subscriptions` table in step and reach the app's `onSubscription`,
    // `onInvoice` and `onCheckout` handlers. A handler that failed answers
    // 500, so Stripe retries the delivery.
    if (event.provider === 'stripe' && event.raw && typeof event.raw === 'object') {
      const billing = await handleWebhookEvent(event.raw as Parameters<typeof handleWebhookEvent>[0])
      if (billing.errors?.length)
        throw new Error(`[payments/webhook] ${billing.eventType} failed: ${billing.errors.join('; ')}`)
    }
  }
  return payments.acknowledgeWebhook()
}

// Export the individual handlers for direct testing.
export {
  handlePaymentFailed,
  handlePaymentSucceeded,
  handleRefundSucceeded,
}
