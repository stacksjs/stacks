/**
 * Commerce's payment webhook handling (stacksjs/stacks#1879 Co-17, #665).
 *
 * Orders sat at PENDING forever when a provider's webhook was the only news of
 * a payment. These handlers apply the four events commerce cares about, from
 * whichever provider `config.payment.driver` names:
 *
 *   - `payment.succeeded` -> payment succeeded, order PROCESSING
 *   - `payment.failed` -> payment failed with its reason, order CANCELLED
 *   - `refund.succeeded` -> the refund added to the payment's refunded amount;
 *     payment `refunded` and order REFUNDED once it covers the whole payment,
 *     `partiallyRefunded` (order untouched) until then
 *   - `refund.failed` -> the amount is refundable again, and the payment and
 *     order go back to where the other refunds leave them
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
import type { LedgerSupport, PaymentRow, RefundRow, RestockedItem } from './refund-ledger'
import { db, lockRow, mutationCount, sqlHelpers, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { env } from '@stacksjs/env'
import { formatDate } from '@stacksjs/orm'
import { handleLicensePaymentEvent } from '../licensing/service'
import { completeUpsellPayment } from '../upsells'
import { adjustInventoryOnConnection } from '../utils/inventory-adjustment'
import { emitOrderCancelled, emitOrderPaid, emitOrderPartiallyRefunded, emitOrderPaymentNeedsRefund, emitOrderRefunded, emitOrderRefundFailed } from './events'
import { carryOutPlannedRestock, isMissingTableError, refundLedgerSupport, refundRows, restock, settleOrderRefunds, unitsLeftToRestock } from './refund-ledger'
import { applyUnmatchedPaymentEvents, keepUnmatchedPaymentEvent } from './unmatched-events'

async function loadOrder(orderId: unknown): Promise<Record<string, unknown> | null> {
  return await db.selectFrom('orders').where('id', '=', Number(orderId)).selectAll().executeTakeFirst() ?? null
}

/** Payment statuses that mean the money was taken. A late failure does not undo them. */
const TAKEN = new Set(['succeeded', 'completed', 'partiallyRefunded', 'refunded'])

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

function isUniqueViolation(err: unknown): boolean {
  const e = err as { message?: string, code?: string } | null
  const msg = e?.message ?? ''
  return e?.code === '23505' // postgres SQLSTATE: unique_violation
    || msg.includes('UNIQUE constraint') // sqlite
    || msg.includes('Duplicate entry') // mysql
    || /duplicate key value/i.test(msg) // postgres wording
}

/** Put back what an order's lines took, less what a refund already put back. */
async function restoreOrderInventory(trx: any, orderId: number, now: string, support: LedgerSupport): Promise<RestockedItem[]> {
  const left = await unitsLeftToRestock(trx, orderId, support)
  return await restock(trx, [...left].map(([productId, quantity]) => ({ productId, quantity })), now)
}

/**
 * Take an order's stock again, for one whose failed payment gave it back. All
 * or nothing: when a product has run out, what was taken is returned and the
 * product's id answered. A product without tracked stock always passes.
 */
async function retakeOrderInventory(trx: any, orderId: number, now: string): Promise<{ ok: true } | { ok: false, productId: number }> {
  const taken: RestockedItem[] = []
  for (const [productId, quantity] of await unitsLeftToRestock(trx, orderId, 'none')) {
    if (await adjustInventoryOnConnection(trx, productId, -quantity, now) > 0) {
      taken.push({ productId, quantity })
      continue
    }
    const product = await trx.selectFrom('products').where('id', '=', productId).select(['inventory_count']).executeTakeFirst() as { inventory_count?: number | null } | undefined
    if (product?.inventory_count == null)
      continue
    for (const item of taken)
      await adjustInventoryOnConnection(trx, item.productId, item.quantity, now)
    return { ok: false, productId }
  }
  return { ok: true }
}

/**
 * Open the event's transaction: find its payment, record the event, lock the
 * payment and read it fresh. The payment is looked up BEFORE the event is
 * recorded, so one that arrives ahead of its payment is not marked handled.
 */
async function withPayment(event: PaymentEvent, apply: (trx: any, payment: PaymentRow, now: string) => Promise<void>): Promise<boolean> {
  if (!event.reference)
    return false
  let found = false
  await db.transaction(async (trx: any) => {
    const row = await trx.selectFrom('payments').where('transaction_id', '=', event.reference).select(['id']).executeTakeFirst()
    if (!row)
      return
    found = true
    if (!await recordEventOrSkip(event, trx))
      return // already processed
    await lockRow(trx, 'payments', { id: Number(row.id) })
    const payment = await trx.selectFrom('payments').where('id', '=', row.id).selectAll().executeTakeFirst() as PaymentRow
    await apply(trx, payment, formatDate(new Date()))
  }, sqliteWriteOptions())
  return found
}

/**
 * A payment succeeded. Marks the payment and moves its order to PROCESSING.
 *
 * A shopper whose card is declined usually tries another on the same payment,
 * so the failure that cancelled the order is followed by a success. The order
 * is opened again and its stock, given back by the cancellation, taken again.
 * When someone else bought it in between, the order stays cancelled, the
 * payment is recorded as taken, and `order:payment_needs_refund` is emitted. An
 * order cancelled for any other reason is treated the same way: it was paid,
 * and nobody will ship it.
 *
 * Answers whether the event's payment exists.
 */
async function handlePaymentSucceeded(event: PaymentEvent): Promise<boolean> {
  let paidOrder: unknown
  let needsRefund: { orderId: unknown, why: string } | null = null

  const found = await withPayment(event, async (trx, payment, now) => {
    if (!TAKEN.has(String(payment.status)))
      await trx.updateTable('payments').set({ status: 'succeeded', failure_reason: null, updated_at: now }).where('id', '=', payment.id).execute()
    // A refund got here first; there is nothing left to fulfil.
    if (payment.status === 'refunded')
      return

    await lockRow(trx, 'orders', { id: Number(payment.order_id) })
    const order = await trx.selectFrom('orders').where('id', '=', payment.order_id).selectAll().executeTakeFirst()
    // Orders past PENDING advanced some other way and are not moved back.
    if (!order || (order.status !== 'PENDING' && order.status !== 'CANCELLED'))
      return
    if (order.status === 'CANCELLED') {
      if (TAKEN.has(String(payment.status)))
        return // paid before it was cancelled: that cancellation knew
      if (payment.status !== 'failed') {
        needsRefund = { orderId: order.id, why: 'the order was cancelled before the payment went through' }
        return
      }
      const retaken = await retakeOrderInventory(trx, Number(order.id), now)
      if (!retaken.ok) {
        needsRefund = { orderId: order.id, why: `product ${retaken.productId} sold out after the first attempt failed` }
        return
      }
    }
    await trx.updateTable('orders').set({ status: 'PROCESSING', updated_at: now }).where('id', '=', order.id).execute()
    paidOrder = order.id
  })

  // AFTER the transaction commits, and only when this delivery moved the order.
  if (paidOrder !== undefined) {
    const order = await loadOrder(paidOrder)
    if (order)
      await emitOrderPaid(order)
  }
  if (needsRefund) {
    const { orderId, why } = needsRefund as { orderId: unknown, why: string }
    // eslint-disable-next-line no-console
    console.error(`[commerce/webhook] ${event.provider} took payment ${event.reference} for cancelled order ${orderId}: ${why}. Refund it, or fulfil the order by hand.`)
    const order = await loadOrder(orderId)
    if (order)
      await emitOrderPaymentNeedsRefund(order, why)
  }
  return found
}

/**
 * A payment failed. Marks the payment failed, cancels the linked order,
 * restores decremented product inventory, and records the provider's reason
 * on the payment row for ops triage. Never emits on duplicate retries. A
 * failure delivered after the payment went through is an earlier attempt's,
 * and changes nothing.
 */
async function handlePaymentFailed(event: PaymentEvent): Promise<boolean> {
  const reason = event.reason ?? 'payment failed'
  let cancelledOrder: unknown

  const support = await refundLedgerSupport()
  const found = await withPayment(event, async (trx, payment, now) => {
    if (TAKEN.has(String(payment.status)))
      return
    await trx
      .updateTable('payments')
      .set({ status: 'failed', failure_reason: reason.slice(0, 1000), updated_at: now })
      .where('id', '=', payment.id)
      .execute()

    await lockRow(trx, 'orders', { id: Number(payment.order_id) })
    const order = await trx.selectFrom('orders').where('id', '=', payment.order_id).selectAll().executeTakeFirst()
    if (order && order.status === 'PENDING') {
      await trx.updateTable('orders').set({ status: 'CANCELLED', updated_at: now }).where('id', '=', order.id).execute()
      await restoreOrderInventory(trx, Number(order.id), now, support)
      cancelledOrder = order.id
    }
  })

  if (cancelledOrder !== undefined) {
    const order = await loadOrder(cancelledOrder)
    if (order)
      await emitOrderCancelled(order, reason)
  }
  return found
}

/**
 * A refund succeeded.
 *
 * One that `refundOrder()` asked for is already in the payment's
 * `refund_amount`: its row in `refunds` is found by the provider's refund id
 * and confirmed, and nothing is added. (It used to be added a second time, so
 * half an order refunded through Adyen or Paddle was recorded as all of it.)
 *
 * One made in the provider's dashboard is added to the refunded amount and
 * given a row of its own. When it covers what is left of the whole order, the
 * order moves to REFUNDED and its stock is restored; a smaller one leaves the
 * order where it is, since REFUNDED is terminal.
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
async function handleRefundSucceeded(event: PaymentEvent): Promise<boolean> {
  const statedTotal = event.refundedTotal?.amount
  const given = statedTotal ?? event.amount?.amount ?? 0
  const hasAmount = Number.isSafeInteger(given) && given > 0
  if (!hasAmount && !event.refundId)
    return true

  const support = await refundLedgerSupport()
  let emit: { orderId: unknown, amount: number, full: boolean } | null = null

  const found = await withPayment(event, async (trx, payment, now) => {
    const orderId = Number(payment.order_id)
    const rows = support === 'none' ? [] : await refundRows(trx, 'payment_id', Number(payment.id))
    const oneRefund = event.amount?.amount
    const own = (event.refundId ? rows.find(row => row.provider_refund_id === event.refundId) : undefined)
      // The provider can confirm a refund before `refundOrder()` has stored its id.
      ?? (event.refundId ? rows.find(row => row.status === 'pending' && !row.provider_refund_id && Number(row.amount) === oneRefund) : undefined)

    if (own && own.status !== 'failed') {
      if (own.status === 'pending') {
        await confirmRefundRow(trx, own, event.refundId ?? null, now)
        // The request that asked for it may have died before moving the stock.
        if (support === 'full')
          await carryOutPlannedRestock(trx, own.id, now)
        const settled = await settleOrderRefunds(trx, orderId, now, { support, markPartial: true })
        emit = { orderId, amount: Number(own.amount), full: settled.orderStatus === 'REFUNDED' }
      }
      return
    }
    if (!hasAmount)
      return

    const already = Number(payment.refund_amount ?? 0)
    const refundAmount = statedTotal === undefined ? given : statedTotal - already
    if (statedTotal !== undefined && refundAmount <= 0) {
      // The total covers every refund asked for here, so none is outstanding.
      const outstanding = refundAmount === 0 ? rows.filter(row => row.status === 'pending') : []
      if (outstanding.length === 0)
        return
      for (const row of outstanding) {
        await confirmRefundRow(trx, row, null, now)
        if (support === 'full')
          await carryOutPlannedRestock(trx, row.id, now)
      }
      const settled = await settleOrderRefunds(trx, orderId, now, { support, markPartial: true })
      emit = { orderId, amount: outstanding.reduce((sum, row) => sum + Number(row.amount), 0), full: settled.orderStatus === 'REFUNDED' }
      return
    }

    const total = already + refundAmount
    if (total > Number(payment.amount)) {
      // eslint-disable-next-line no-console
      console.warn(`[commerce/webhook] ${event.provider} refunded ${refundAmount} of payment ${payment.id}, which has ${Number(payment.amount) - already} left to refund; not recorded.`)
      return
    }

    const p = sqlHelpers(env.DB_CONNECTION || 'sqlite').param
    // Compare-and-swap on `refund_amount` so a concurrent refundOrder() or
    // overlapping webhook delivery can never double-count or double-restock.
    const cas = await trx.unsafe(
      `UPDATE payments
       SET refund_amount = ${p(1)}, updated_at = ${p(2)}
       WHERE id = ${p(3)}
         AND COALESCE(refund_amount, 0) = ${p(4)}`,
      [total, now, Number(payment.id), already],
    )
    // Rolled back whole, dedup row included, so the provider's retry applies it.
    if (mutationCount(cas) === 0)
      throw new Error(`Payment ${payment.id} was refunded by someone else meanwhile; the event will be retried.`)

    const orderBefore = await trx.selectFrom('orders').where('id', '=', orderId).select(['status']).executeTakeFirst() as { status?: string } | undefined
    const settled = await settleOrderRefunds(trx, orderId, now, { support })
    const restocked = settled.becameRefunded ? await restoreOrderInventory(trx, orderId, now, support) : []

    if (own) {
      // Turned down once, then made after all.
      await confirmRefundRow(trx, own, event.refundId ?? null, now)
    }
    else if (support !== 'none') {
      await trx.insertInto('refunds').values({
        order_id: orderId,
        payment_id: Number(payment.id),
        amount: refundAmount,
        cash_amount: refundAmount,
        credit_amount: 0,
        tax_amount: 0,
        reason: `Refunded at ${event.provider}`,
        provider_refund_id: event.refundId ?? null,
        status: 'succeeded',
        ...(support === 'full' ? { restocked_items: restocked.length > 0 ? JSON.stringify(restocked) : null, order_status_before: orderBefore?.status ?? null } : {}),
        created_at: now,
        updated_at: now,
      }).execute()
    }
    if (settled.becameRefunded)
      emit = { orderId, amount: refundAmount, full: true }
  })

  if (emit) {
    const { orderId, amount, full } = emit as { orderId: unknown, amount: number, full: boolean }
    const order = await loadOrder(orderId)
    if (order)
      await (full ? emitOrderRefunded(order, amount) : emitOrderPartiallyRefunded(order, amount))
  }
  return found
}

async function confirmRefundRow(trx: any, row: RefundRow, refundId: string | null, now: string): Promise<void> {
  await trx
    .updateTable('refunds')
    .set({ status: 'succeeded', updated_at: now, ...(refundId ? { provider_refund_id: refundId } : {}) })
    .where('id', '=', row.id)
    .execute()
}

/**
 * A refund the provider accepted did not go through: Adyen and Paddle can turn
 * one down after review, and a bank can bounce one Stripe had already reported.
 * The money is still with the merchant, so the amount becomes refundable again
 * and the payment and order go back to what the other refunds leave.
 *
 * Stock is left alone, since the goods may well be back on the shelf.
 * `order:refund_failed` tells the application to act.
 */
async function handleRefundFailed(event: PaymentEvent): Promise<boolean> {
  const support = await refundLedgerSupport()
  const reason = event.reason ?? 'The provider did not make the refund.'
  let failed: { orderId: number, amount: number } | null = null

  const found = await withPayment(event, async (trx, payment, now) => {
    const rows = support === 'none' ? [] : await refundRows(trx, 'payment_id', Number(payment.id))
    const byAmount = (status: string): RefundRow | undefined =>
      rows.find(row => row.status === status && !row.provider_refund_id && Number(row.amount) === event.amount?.amount)
    const own = (event.refundId ? rows.find(row => row.provider_refund_id === event.refundId) : undefined)
      ?? byAmount('pending')
      // Counted from a stated total, which does not name the refund.
      ?? byAmount('succeeded')
    if (!own || own.status === 'failed') {
      if (!own) {
        // eslint-disable-next-line no-console
        console.warn(`[commerce/webhook] ${event.provider} reports a failed refund (${event.refundId ?? event.id}) of payment ${payment.id} that is not recorded here; nothing to undo.`)
      }
      return
    }

    const amount = Number(own.amount)
    await trx
      .updateTable('payments')
      .set({ refund_amount: Math.max(0, Number(payment.refund_amount ?? 0) - amount), updated_at: now })
      .where('id', '=', payment.id)
      .execute()
    await trx
      .updateTable('refunds')
      .set({ status: 'failed', idempotency_key: null, updated_at: now, ...(event.refundId ? { provider_refund_id: event.refundId } : {}) })
      .where('id', '=', own.id)
      .execute()
    await settleOrderRefunds(trx, Number(payment.order_id), now, { support, reopen: own.status === 'succeeded' })
    failed = { orderId: Number(payment.order_id), amount }
  })

  if (failed) {
    const { orderId, amount } = failed as { orderId: number, amount: number }
    // eslint-disable-next-line no-console
    console.error(`[commerce/webhook] ${event.provider} did not make the refund of ${amount} on order ${orderId}: ${reason}`)
    const order = await loadOrder(orderId)
    if (order)
      await emitOrderRefundFailed(order, amount, reason)
  }
  return found
}

/** `unmatched`: it is about a payment this database does not have, or not yet. */
export type PaymentEventOutcome = 'applied' | 'unmatched' | 'ignored'

/** Apply an event to its payment and order, saying whether the payment was there. */
export async function applyPaymentEvent(event: PaymentEvent): Promise<PaymentEventOutcome> {
  const matched = (found: boolean): PaymentEventOutcome => found ? 'applied' : 'unmatched'
  const reference = event.reference
  switch (event.type) {
    case 'payment.succeeded':
      // A post-purchase offer whose payment needed the shopper (3-D Secure)
      // waits as a pending acceptance; this is what finishes it.
      if (reference && await completeUpsellPayment(reference, { succeeded: true, provider: event.provider, merchantReference: event.merchantReference }))
        return 'applied'
      return matched(await handlePaymentSucceeded(event))
    case 'payment.failed':
      // A failed upsell payment releases its stock and leaves the order alone:
      // the order was paid for already, so it must not be cancelled.
      if (reference && await completeUpsellPayment(reference, { succeeded: false, reason: event.reason, provider: event.provider, merchantReference: event.merchantReference }))
        return 'applied'
      return matched(await handlePaymentFailed(event))
    case 'refund.succeeded':
      return matched(await handleRefundSucceeded(event))
    case 'refund.failed':
      return matched(await handleRefundFailed(event))
    default:
      return 'ignored'
  }
}

/**
 * Apply a verified payment event to the order it concerns. Answers whether
 * commerce acted on it; events it has no use for are left alone. One whose
 * payment is not stored yet is kept, and applied when it is.
 */
export async function handleCommercePaymentEvent(event: PaymentEvent): Promise<boolean> {
  const outcome = await applyPaymentEvent(event)
  // Checked again after keeping it: the payment may have been committed
  // between the two, by a checkout that looked for kept events and found none.
  if (outcome === 'unmatched' && await keepUnmatchedPaymentEvent(event))
    await applyUnmatchedPaymentEvents(event.reference)
  return outcome !== 'ignored'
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
  handleRefundFailed,
  handleRefundSucceeded,
}
