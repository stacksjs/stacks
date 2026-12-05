/**
 * Order refund orchestrator.
 *
 * Coordinates full and partial refunds in one predictable workflow:
 *   1. Validates order state and remaining refundable balance
 *   2. Splits tender allocation (`allocateRefund`) and proportional tax (`refundTaxDelta`)
 *   3. Invokes optional payment-gateway callback (`refundPayment`) outside the DB lock
 *   4. Atomically updates payment, transitions order (`PARTIALLY_REFUNDED` vs `REFUNDED`),
 *      restocks requested items, and persists the refund audit record
 *   5. Emits `order:partially_refunded` or `order:refunded` after commit
 */

import type { OrderStatus } from './events'
import { db } from '@stacksjs/database/runtime'
import { formatDate } from '@stacksjs/orm'
import { allocateRefund, refundTaxDelta } from '../refund-allocation'
import { adjustInventoryOnConnection } from '../utils/inventory-adjustment'
import { insertedId } from '../utils/inserted-id'
import {
  canTransition,
  emitOrderPartiallyRefunded,
  emitOrderRefunded,
  InvalidOrderTransitionError,
} from './events'

export interface RefundRestockItem {
  productId: number
  quantity: number
}

export interface RefundPaymentContext {
  orderId: number
  paymentId: number | null
  transactionId: string | null
  amountCents: number
  cashAmountCents: number
  creditAmountCents: number
  taxDeltaCents: number
  reason?: string
  idempotencyKey?: string
}

export interface RefundPaymentResponse {
  refundId?: string
  status?: string
  raw?: unknown
}

export interface RefundOrderInput {
  orderId: number
  /** Refund amount in integer cents. Omit to refund the full remaining balance. */
  amountCents?: number
  /** Remaining refundable cash tender in cents. Defaults to full remaining balance. */
  cashRemainingCents?: number
  /** Remaining refundable account-credit tender in cents. Defaults to 0. */
  creditRemainingCents?: number
  /** Optional order tax total in cents (defaults to `order.tax_amount ?? 0`). */
  orderTaxCents?: number
  /** Optional refund reason recorded on the refund record. */
  reason?: string
  /** Optional idempotency key forwarded to `refundPayment` and saved on the refund record. */
  idempotencyKey?: string
  /** Optional payment gateway callback (e.g. Stripe/Adyen refund API). */
  refundPayment?: (context: RefundPaymentContext) => Promise<RefundPaymentResponse | void>
  /**
   * Restock returned units in the same transaction:
   * - `true`: restock every line item from `order_items`
   * - `RefundRestockItem[]`: restock specific product quantities
   * - `false` / omitted: leave inventory unchanged
   */
  restockItems?: boolean | ReadonlyArray<RefundRestockItem>
}

export interface RefundOrderResult {
  orderId: number
  paymentId: number | null
  refundRecordId: number | null
  persistedRefundRecord: boolean
  providerRefundId: string | null
  refundAmountCents: number
  totalRefundedCents: number
  remainingRefundableCents: number
  isFullRefund: boolean
  orderStatus: OrderStatus
  paymentStatus: 'refunded' | 'partiallyRefunded' | null
  allocation: { cash: number, credit: number }
  taxDeltaCents: number
  restocked: Array<{ productId: number, quantity: number }>
}

export const REFUNDS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS refunds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  payment_id INTEGER,
  amount INTEGER NOT NULL,
  cash_amount INTEGER NOT NULL DEFAULT 0,
  credit_amount INTEGER NOT NULL DEFAULT 0,
  tax_amount INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  provider_refund_id VARCHAR(255),
  idempotency_key VARCHAR(255),
  status VARCHAR(32) NOT NULL DEFAULT 'succeeded',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP
)`

function isMissingTableError(err: unknown): boolean {
  const e = err as { message?: string, code?: string } | null
  const msg = (e?.message ?? '').toLowerCase()
  return e?.code === '42P01'
    || msg.includes('no such table')
    || msg.includes("doesn't exist")
    || /relation "[^"]*" does not exist/i.test(msg)
}

async function resolveRestockPlan(
  trx: any,
  orderId: number,
  restockItems: RefundOrderInput['restockItems'],
): Promise<RefundRestockItem[]> {
  if (!restockItems)
    return []

  if (Array.isArray(restockItems)) {
    const plan: RefundRestockItem[] = []
    for (const item of restockItems) {
      if (!Number.isSafeInteger(item.productId) || item.productId <= 0)
        throw new RangeError(`Invalid restock productId: ${String(item.productId)}`)
      if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0)
        throw new RangeError(`Invalid restock quantity for product ${item.productId}: ${String(item.quantity)}`)
      plan.push({ productId: item.productId, quantity: item.quantity })
    }
    return plan
  }

  try {
    const rows = await trx
      .selectFrom('order_items')
      .where('order_id', '=', orderId)
      .select(['product_id', 'quantity'])
      .execute() as Array<{ product_id?: number | null, quantity?: number | null }>

    return rows
      .map(row => ({ productId: Number(row.product_id), quantity: Number(row.quantity) }))
      .filter(item => Number.isSafeInteger(item.productId) && item.productId > 0 && Number.isSafeInteger(item.quantity) && item.quantity > 0)
  }
  catch (err) {
    if (isMissingTableError(err))
      return []
    throw err
  }
}

/**
 * Orchestrate a full or partial refund for an order.
 */
export async function refundOrder(input: RefundOrderInput): Promise<RefundOrderResult> {
  if (!Number.isSafeInteger(input.orderId) || input.orderId <= 0)
    throw new RangeError('orderId must be a positive integer')

  const order = await db
    .selectFrom('orders')
    .where('id', '=', input.orderId)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!order)
    throw new Error(`Order ${input.orderId} not found`)

  const payment = await db
    .selectFrom('payments')
    .where('order_id', '=', input.orderId)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  const currentStatus = String(order.status ?? 'PENDING') as OrderStatus
  const orderTotalCents = Math.round(Number(payment?.amount ?? order.total_amount ?? 0))
  const alreadyRefundedCents = Math.round(Number(payment?.refund_amount ?? 0))
  const remainingBeforeCents = Math.max(0, orderTotalCents - alreadyRefundedCents)

  if (remainingBeforeCents <= 0)
    throw new Error(`Order ${input.orderId} has no remaining refundable balance`)

  const refundAmountCents = input.amountCents ?? remainingBeforeCents
  if (!Number.isSafeInteger(refundAmountCents) || refundAmountCents <= 0)
    throw new RangeError('Refund amount must be a positive integer in cents')
  if (refundAmountCents > remainingBeforeCents)
    throw new Error(`Refund amount (${refundAmountCents}) exceeds remaining refundable balance (${remainingBeforeCents})`)

  const totalRefundedCents = alreadyRefundedCents + refundAmountCents
  const isFullRefund = totalRefundedCents === orderTotalCents
  const nextOrderStatus: OrderStatus = isFullRefund ? 'REFUNDED' : 'PARTIALLY_REFUNDED'

  if (!canTransition(currentStatus, nextOrderStatus))
    throw new InvalidOrderTransitionError(currentStatus, nextOrderStatus)

  const cashRemaining = input.cashRemainingCents ?? (remainingBeforeCents - (input.creditRemainingCents ?? 0))
  const creditRemaining = input.creditRemainingCents ?? 0
  const allocation = allocateRefund(refundAmountCents, cashRemaining, creditRemaining)

  const orderTaxCents = Math.max(0, Math.round(Number(input.orderTaxCents ?? order.tax_amount ?? 0)))
  const taxDeltaCents = refundTaxDelta(alreadyRefundedCents, refundAmountCents, orderTotalCents, orderTaxCents)

  // Invoke payment gateway callback OUTSIDE the database transaction so
  // network latency never holds DB locks and gateway failures abort cleanly.
  let providerRefundId: string | null = null
  let providerStatus = 'succeeded'
  if (input.refundPayment) {
    const gatewayResult = await input.refundPayment({
      orderId: input.orderId,
      paymentId: payment ? Number(payment.id) : null,
      transactionId: payment?.transaction_id != null ? String(payment.transaction_id) : null,
      amountCents: refundAmountCents,
      cashAmountCents: allocation.cash,
      creditAmountCents: allocation.credit,
      taxDeltaCents,
      reason: input.reason,
      idempotencyKey: input.idempotencyKey,
    })
    if (gatewayResult) {
      providerRefundId = gatewayResult.refundId ?? null
      providerStatus = gatewayResult.status ?? 'succeeded'
    }
  }

  const paymentStatus: 'refunded' | 'partiallyRefunded' | null = payment
    ? (isFullRefund ? 'refunded' : 'partiallyRefunded')
    : null

  const txResult = await db.transaction(async (trx: any) => {
    const now = formatDate(new Date())

    if (payment) {
      await trx
        .updateTable('payments')
        .set({
          refund_amount: totalRefundedCents,
          status: paymentStatus,
          updated_at: now,
        })
        .where('id', '=', Number(payment.id))
        .execute()
    }

    await trx
      .updateTable('orders')
      .set({
        status: nextOrderStatus,
        updated_at: now,
      })
      .where('id', '=', input.orderId)
      .execute()

    const restockPlan = await resolveRestockPlan(trx, input.orderId, input.restockItems)
    const restocked: Array<{ productId: number, quantity: number }> = []
    for (const item of restockPlan) {
      const affected = await adjustInventoryOnConnection(trx, item.productId, item.quantity, now)
      if (affected > 0)
        restocked.push(item)
    }

    let refundRecordId: number | null = null
    let persistedRefundRecord = false
    try {
      const written = await trx
        .insertInto('refunds')
        .values({
          order_id: input.orderId,
          payment_id: payment ? Number(payment.id) : null,
          amount: refundAmountCents,
          cash_amount: allocation.cash,
          credit_amount: allocation.credit,
          tax_amount: taxDeltaCents,
          reason: input.reason ?? null,
          provider_refund_id: providerRefundId,
          idempotency_key: input.idempotencyKey ?? null,
          status: providerStatus,
          created_at: now,
          updated_at: now,
        })
        .executeTakeFirst()
      const id = insertedId(written)
      refundRecordId = id ?? null
      persistedRefundRecord = true
    }
    catch (err) {
      if (!isMissingTableError(err))
        throw err
    }

    const updatedOrder = await trx
      .selectFrom('orders')
      .where('id', '=', input.orderId)
      .selectAll()
      .executeTakeFirst() as Record<string, unknown> | undefined

    return {
      updatedOrder: updatedOrder ?? { ...order, status: nextOrderStatus },
      restocked,
      refundRecordId,
      persistedRefundRecord,
    }
  })

  if (isFullRefund)
    await emitOrderRefunded(txResult.updatedOrder, refundAmountCents)
  else
    await emitOrderPartiallyRefunded(txResult.updatedOrder, refundAmountCents)

  return {
    orderId: input.orderId,
    paymentId: payment ? Number(payment.id) : null,
    refundRecordId: txResult.refundRecordId,
    persistedRefundRecord: txResult.persistedRefundRecord,
    providerRefundId,
    refundAmountCents,
    totalRefundedCents,
    remainingRefundableCents: orderTotalCents - totalRefundedCents,
    isFullRefund,
    orderStatus: nextOrderStatus,
    paymentStatus,
    allocation,
    taxDeltaCents,
    restocked: txResult.restocked,
  }
}
