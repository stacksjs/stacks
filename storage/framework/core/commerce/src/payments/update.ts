import type { ModelRow, Payment, UpdateModelData } from '@stacksjs/orm'
import type { PaymentRow, RefundRow } from '../orders/refund-ledger'
import { db, lockRow, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { isUniqueViolation } from '@stacksjs/error-handling'
import { formatDate } from '@stacksjs/orm'
import { emitOrderRefunded } from '../orders/events'
import { handRecordedKey, recordMadeRefund, refundLedgerSupport, refundRows } from '../orders/refund-ledger'
import { fetchById } from './fetch'

type PaymentJsonResponse = ModelRow<typeof Payment>
type PaymentUpdate = UpdateModelData<typeof Payment>

/**
 * Update a payment by ID.
 *
 * Supports the lifecycle a payment row goes through after creation —
 * status transitions (pending → completed/failed/refunded), refund
 * amount tracking, processor metadata (transaction ID, card brand),
 * and operator notes. The original `amount` is intentionally fillable
 * via this path because partial captures and adjustments can rewrite
 * it before settlement; if your processor never adjusts captured
 * amounts, just don't pass `amount` in `data`.
 *
 * @param id The ID of the payment to update
 * @param data The updated payment data (omit `id`)
 * @returns The updated payment record
 */
export async function update(id: number, data: Omit<PaymentUpdate, 'id'>): Promise<PaymentJsonResponse | undefined> {
  const existing = await fetchById(id)
  if (!existing)
    return undefined

  try {
    await db
      .updateTable('payments')
      .set({
        ...data,
        updated_at: formatDate(new Date()),
      })
      .where('id', '=', id)
      .execute()

    return await fetchById(id)
  }
  catch (error) {
    if (isUniqueViolation(error)) {
      throw new Error('A payment with this transaction ID already exists')
    }

    if (error instanceof Error) {
      throw new Error(`Failed to update payment: ${error.message}`)
    }

    throw error
  }
}

const REFUNDABLE_STATUSES = new Set(['completed', 'succeeded', 'partiallyRefunded'])

export interface RecordRefundOptions {
  /** The provider's id for the refund, so its webhook is not counted on top. */
  providerRefundId?: string
  /** Repeating a call with the same key records one refund. */
  idempotencyKey?: string
  reason?: string
}

/**
 * Record a refund that has already been made at the processor. Amounts are
 * integer minor units.
 *
 * It is entered in the refund ledger like one the processor's webhook reports:
 * the amount is counted on the payment, a `refunds` row is written, and a
 * refund of all that was left moves the order to REFUNDED and gives its stock
 * back. The row lock and the check against the captured amount are one
 * transaction, so concurrent operators cannot record more than was taken.
 */
export async function recordRefund(id: number, amount: number, options: RecordRefundOptions = {}): Promise<PaymentJsonResponse> {
  if (!Number.isSafeInteger(id) || id <= 0)
    throw new TypeError('Payment ID must be a positive integer')
  if (!Number.isSafeInteger(amount) || amount <= 0)
    throw new TypeError('Refund amount must be a positive integer in minor units')

  const providerRefundId = options.providerRefundId?.trim() || null
  const givenKey = options.idempotencyKey?.trim()
  const idempotencyKey = handRecordedKey(givenKey || undefined)
  const support = await refundLedgerSupport()

  const refundedOrderId = await db.transaction(async (trx): Promise<number | null> => {
    const found = await trx.selectFrom('payments').where('id', '=', id).select(['order_id']).executeTakeFirst() as { order_id?: number | null } | undefined
    if (!found)
      throw new Error(`Payment with ID ${id} not found`)
    // The order first, as refundOrder() does, so the two cannot deadlock.
    if (found.order_id != null)
      await lockRow(trx, 'orders', { id: Number(found.order_id) })
    await lockRow(trx, 'payments', { id })
    const payment = await trx.selectFrom('payments').where('id', '=', id).selectAll().executeTakeFirst() as PaymentRow

    if (support !== 'none' && (givenKey || providerRefundId)) {
      const byKey = givenKey
        ? await trx.selectFrom('refunds').where('idempotency_key', '=', idempotencyKey).selectAll().executeTakeFirst() as RefundRow | undefined
        : undefined
      if (byKey && (Number(byKey.payment_id) !== id || Number(byKey.amount) !== amount))
        throw new Error(`Idempotency key "${givenKey}" cannot be refunded again: it belongs to another refund`)

      const recorded = byKey ?? (providerRefundId ? (await refundRows(trx, 'payment_id', id)).find(row => row.provider_refund_id === providerRefundId) : undefined)
      if (recorded && recorded.status !== 'failed')
        return null
    }

    const status = String(payment.status || '')
    if (!REFUNDABLE_STATUSES.has(status))
      throw new Error(`Payment status ${status || 'unknown'} cannot be refunded`)

    const remaining = Number(payment.amount || 0) - Number(payment.refund_amount ?? 0)
    if (amount > remaining)
      throw new Error(`Refund amount exceeds the remaining ${remaining} minor units`)

    const { becameRefunded } = await recordMadeRefund(trx, payment, {
      amount,
      reason: options.reason?.trim() || 'Recorded by hand',
      providerRefundId,
      idempotencyKey,
    }, formatDate(new Date()), support)
    return becameRefunded ? Number(payment.order_id) : null
  }, sqliteWriteOptions())

  if (refundedOrderId !== null) {
    const order = await db.selectFrom('orders').where('id', '=', refundedOrderId).selectAll().executeTakeFirst() as Record<string, unknown> | undefined
    if (order)
      await emitOrderRefunded(order, amount)
  }

  const updated = await fetchById(id)
  if (!updated)
    throw new Error(`Payment with ID ${id} disappeared during refund`)

  return updated
}
