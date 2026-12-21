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
import { db, lockRow, mutationCount, sqlHelpers, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { env } from '@stacksjs/env'
import { formatDate, isUniqueViolation } from '@stacksjs/orm'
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

export function buildRefundsSchemaSql(dialect: string = env.DB_CONNECTION || 'sqlite'): string {
  const normalized = dialect.toLowerCase()
  const idColumn = normalized === 'postgres' || normalized === 'postgresql'
    ? 'id BIGSERIAL PRIMARY KEY'
    : normalized === 'mysql' || normalized === 'singlestore' || normalized === 'vitess'
      ? 'id BIGINT AUTO_INCREMENT PRIMARY KEY'
      : 'id INTEGER PRIMARY KEY AUTOINCREMENT'
  return `
CREATE TABLE IF NOT EXISTS refunds (
  ${idColumn},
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
  updated_at TIMESTAMP,
  UNIQUE (idempotency_key)
)`
}

export const REFUNDS_SCHEMA_SQL: string = buildRefundsSchemaSql('sqlite')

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

interface ExistingRefundRow {
  id: number
  order_id: number
  payment_id: number | null
  amount: number
  cash_amount: number
  credit_amount: number
  tax_amount: number
  provider_refund_id: string | null
  status: string
}

async function findRefundByIdempotencyKey(conn: any, idempotencyKey: string): Promise<ExistingRefundRow | null> {
  try {
    const row = await conn
      .selectFrom('refunds')
      .where('idempotency_key', '=', idempotencyKey)
      .selectAll()
      .executeTakeFirst() as ExistingRefundRow | undefined
    if (!row || row.status === 'failed')
      return null
    if (row.status === 'pending')
      throw new Error(`Refund with idempotency key "${idempotencyKey}" is currently in progress; retry shortly`)
    return row
  }
  catch (err) {
    if (isMissingTableError(err))
      return null
    throw err
  }
}

async function sumRecordedOrderRefunds(conn: any, orderId: number): Promise<number> {
  try {
    const rows = await conn
      .selectFrom('refunds')
      .where('order_id', '=', orderId)
      .where('status', '!=', 'failed')
      .select(['amount'])
      .execute() as Array<{ amount?: number | string | null }>
    return rows.reduce((sum, r) => sum + Math.max(0, Math.round(Number(r.amount ?? 0))), 0)
  }
  catch (err) {
    if (isMissingTableError(err))
      return 0
    throw err
  }
}

async function buildIdempotentRefundResult(
  conn: any,
  existing: ExistingRefundRow,
): Promise<RefundOrderResult> {
  const order = await conn
    .selectFrom('orders')
    .where('id', '=', Number(existing.order_id))
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  const payment = existing.payment_id != null
    ? await conn
        .selectFrom('payments')
        .where('id', '=', Number(existing.payment_id))
        .selectAll()
        .executeTakeFirst() as Record<string, unknown> | undefined
    : await conn
        .selectFrom('payments')
        .where('order_id', '=', Number(existing.order_id))
        .selectAll()
        .executeTakeFirst() as Record<string, unknown> | undefined

  const orderTotalCents = Math.round(Number(payment?.amount ?? order?.total_amount ?? existing.amount))
  const totalRefundedCents = Math.round(Number(payment?.refund_amount ?? existing.amount))
  const isFullRefund = totalRefundedCents >= orderTotalCents && orderTotalCents > 0
  const orderStatus = String(order?.status ?? (isFullRefund ? 'REFUNDED' : 'PARTIALLY_REFUNDED')) as OrderStatus
  const paymentStatus: 'refunded' | 'partiallyRefunded' | null = payment
    ? (isFullRefund ? 'refunded' : 'partiallyRefunded')
    : null

  return {
    orderId: Number(existing.order_id),
    paymentId: existing.payment_id != null ? Number(existing.payment_id) : (payment ? Number(payment.id) : null),
    refundRecordId: Number(existing.id),
    persistedRefundRecord: true,
    providerRefundId: existing.provider_refund_id ?? null,
    refundAmountCents: Number(existing.amount),
    totalRefundedCents,
    remainingRefundableCents: Math.max(0, orderTotalCents - totalRefundedCents),
    isFullRefund,
    orderStatus,
    paymentStatus,
    allocation: {
      cash: Number(existing.cash_amount ?? 0),
      credit: Number(existing.credit_amount ?? 0),
    },
    taxDeltaCents: Number(existing.tax_amount ?? 0),
    restocked: [],
  }
}

class IdempotentRefundHit extends Error {
  constructor(readonly result: RefundOrderResult) {
    super('Idempotent refund already exists')
  }
}

/**
 * Orchestrate a full or partial refund for an order with atomic SQL balance
 * reservation (preventing TOCTOU double-refund / double-restock) and
 * idempotency-key deduplication.
 */
export async function refundOrder(input: RefundOrderInput): Promise<RefundOrderResult> {
  if (!Number.isSafeInteger(input.orderId) || input.orderId <= 0)
    throw new RangeError('orderId must be a positive integer')

  const idempotencyKey = input.idempotencyKey?.trim() || undefined

  // Fast-path idempotency check before reserving anything.
  if (idempotencyKey) {
    const existing = await findRefundByIdempotencyKey(db, idempotencyKey)
    if (existing)
      return await buildIdempotentRefundResult(db, existing)
  }

  const dialect = sqlHelpers(env.DB_CONNECTION || 'sqlite')
  const p = dialect.param

  // Phase 1: Atomically validate, reserve refund_amount in SQL, and insert a
  // `pending` refund row inside one transaction BEFORE calling the gateway.
  interface ReservationState {
    order: Record<string, unknown>
    payment: Record<string, unknown> | undefined
    orderTotalCents: number
    refundAmountCents: number
    totalRefundedCents: number
    isFullRefund: boolean
    nextOrderStatus: OrderStatus
    paymentStatus: 'refunded' | 'partiallyRefunded' | null
    allocation: { cash: number, credit: number }
    taxDeltaCents: number
    refundRecordId: number | null
    persistedRefundRecord: boolean
  }

  let reservation: ReservationState
  try {
    reservation = await db.transaction(async (trx: any): Promise<ReservationState> => {
      if (idempotencyKey) {
        const existing = await findRefundByIdempotencyKey(trx, idempotencyKey)
        if (existing)
          throw new IdempotentRefundHit(await buildIdempotentRefundResult(trx, existing))
      }

      await lockRow(trx, 'orders', { id: input.orderId })
      const order = await trx
        .selectFrom('orders')
        .where('id', '=', input.orderId)
        .selectAll()
        .executeTakeFirst() as Record<string, unknown> | undefined

      if (!order)
        throw new Error(`Order ${input.orderId} not found`)

      const payment = await trx
        .selectFrom('payments')
        .where('order_id', '=', input.orderId)
        .selectAll()
        .executeTakeFirst() as Record<string, unknown> | undefined

      const currentStatus = String(order.status ?? 'PENDING') as OrderStatus
      const orderTotalCents = Math.round(Number(payment?.amount ?? order.total_amount ?? 0))
      const alreadyRefundedCents = payment
        ? Math.round(Number(payment.refund_amount ?? 0))
        : await sumRecordedOrderRefunds(trx, input.orderId)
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

      const now = formatDate(new Date())

      // Atomically reserve the refund amount in SQL so two concurrent refunds
      // cannot both observe the same remaining balance and over-refund.
      if (payment) {
        const reserved = await trx.unsafe(
          `UPDATE payments
          SET refund_amount = COALESCE(refund_amount, 0) + ${p(1)}, updated_at = ${p(2)}
          WHERE id = ${p(3)}
            AND COALESCE(refund_amount, 0) + ${p(4)} <= amount`,
          [refundAmountCents, now, Number(payment.id), refundAmountCents],
        )
        if (mutationCount(reserved) === 0)
          throw new Error(`Refund amount (${refundAmountCents}) exceeds remaining refundable balance`)
      }

      let refundRecordId: number | null = null
      let persistedRefundRecord = false
      try {
        const insertBuilder = trx
          .insertInto('refunds')
          .values({
            order_id: input.orderId,
            payment_id: payment ? Number(payment.id) : null,
            amount: refundAmountCents,
            cash_amount: allocation.cash,
            credit_amount: allocation.credit,
            tax_amount: taxDeltaCents,
            reason: input.reason ?? null,
            provider_refund_id: null,
            idempotency_key: idempotencyKey ?? null,
            status: 'pending',
            created_at: now,
            updated_at: now,
          }) as {
          returning?: (cols: string | string[]) => { executeTakeFirst: () => Promise<unknown> }
          executeTakeFirst: () => Promise<unknown>
        }
        const written = typeof insertBuilder.returning === 'function'
          ? await insertBuilder.returning(['id']).executeTakeFirst()
          : await insertBuilder.executeTakeFirst()
        let id = insertedId(written)
        if (id == null) {
          const fallbackRow = idempotencyKey
            ? await trx.selectFrom('refunds').where('idempotency_key', '=', idempotencyKey).select(['id']).executeTakeFirst() as { id?: number | string } | undefined
            : await trx.selectFrom('refunds').where('order_id', '=', input.orderId).orderBy('id', 'desc').select(['id']).executeTakeFirst() as { id?: number | string } | undefined
          if (fallbackRow?.id != null && Number.isFinite(Number(fallbackRow.id)))
            id = Number(fallbackRow.id)
        }
        refundRecordId = id ?? null
        persistedRefundRecord = true
      }
      catch (err) {
        if (idempotencyKey && isUniqueViolation(err)) {
          const existing = await findRefundByIdempotencyKey(trx, idempotencyKey)
          if (existing)
            throw new IdempotentRefundHit(await buildIdempotentRefundResult(trx, existing))
        }
        if (!isMissingTableError(err))
          throw err
      }

      const paymentStatus: 'refunded' | 'partiallyRefunded' | null = payment
        ? (isFullRefund ? 'refunded' : 'partiallyRefunded')
        : null

      return {
        order,
        payment,
        orderTotalCents,
        refundAmountCents,
        totalRefundedCents,
        isFullRefund,
        nextOrderStatus,
        paymentStatus,
        allocation,
        taxDeltaCents,
        refundRecordId,
        persistedRefundRecord,
      }
    }, sqliteWriteOptions())
  }
  catch (err) {
    if (err instanceof IdempotentRefundHit)
      return err.result
    throw err
  }

  // Phase 2: Invoke payment gateway callback OUTSIDE the database lock.
  // If the gateway rejects, atomically release the reserved `refund_amount`
  // and mark the pending refund row as `failed`.
  let providerRefundId: string | null = null
  let providerStatus = 'succeeded'
  if (input.refundPayment) {
    try {
      const gatewayResult = await input.refundPayment({
        orderId: input.orderId,
        paymentId: reservation.payment ? Number(reservation.payment.id) : null,
        transactionId: reservation.payment?.transaction_id != null ? String(reservation.payment.transaction_id) : null,
        amountCents: reservation.refundAmountCents,
        cashAmountCents: reservation.allocation.cash,
        creditAmountCents: reservation.allocation.credit,
        taxDeltaCents: reservation.taxDeltaCents,
        reason: input.reason,
        idempotencyKey,
      })
      if (gatewayResult) {
        providerRefundId = gatewayResult.refundId ?? null
        providerStatus = gatewayResult.status ?? 'succeeded'
      }
    }
    catch (gatewayError) {
      await db.transaction(async (trx: any) => {
        const now = formatDate(new Date())
        if (reservation.payment) {
          await trx.unsafe(
            `UPDATE payments
            SET refund_amount = CASE WHEN COALESCE(refund_amount, 0) >= ${p(1)} THEN COALESCE(refund_amount, 0) - ${p(2)} ELSE 0 END,
                updated_at = ${p(3)}
            WHERE id = ${p(4)}`,
            [reservation.refundAmountCents, reservation.refundAmountCents, now, Number(reservation.payment.id)],
          )
        }
        if (reservation.persistedRefundRecord && reservation.refundRecordId != null) {
          try {
            await trx
              .updateTable('refunds')
              .set({ status: 'failed', idempotency_key: null, updated_at: now })
              .where('id', '=', reservation.refundRecordId)
              .execute()
          }
          catch (err) {
            if (!isMissingTableError(err))
              throw err
          }
        }
      })
      throw gatewayError
    }
  }

  // Phase 3: Finalize payment status, order status, inventory restock, and refund record.
  // Recompute status from current DB state inside the transaction so concurrent
  // partial refunds completing out of order NEVER downgrade REFUNDED -> PARTIALLY_REFUNDED.
  const txResult = await db.transaction(async (trx: any) => {
    const now = formatDate(new Date())

    let finalIsFullRefund = reservation.isFullRefund
    let finalPaymentStatus: 'refunded' | 'partiallyRefunded' | null = reservation.paymentStatus

    if (reservation.payment) {
      const livePayment = await trx
        .selectFrom('payments')
        .where('id', '=', Number(reservation.payment.id))
        .select(['status', 'refund_amount'])
        .executeTakeFirst() as { status?: string | null, refund_amount?: number | string | null } | undefined

      const liveRefundedCents = Number(livePayment?.refund_amount ?? reservation.totalRefundedCents)
      if (livePayment?.status === 'refunded' || liveRefundedCents >= reservation.orderTotalCents) {
        finalIsFullRefund = true
        finalPaymentStatus = 'refunded'
      }

      await trx
        .updateTable('payments')
        .set({
          status: finalPaymentStatus,
          updated_at: now,
        })
        .where('id', '=', Number(reservation.payment.id))
        .execute()
    }

    const liveOrder = await trx
      .selectFrom('orders')
      .where('id', '=', input.orderId)
      .select(['status'])
      .executeTakeFirst() as { status?: string | null } | undefined

    const finalOrderStatus: OrderStatus = liveOrder?.status === 'REFUNDED' || finalIsFullRefund
      ? 'REFUNDED'
      : reservation.nextOrderStatus

    await trx
      .updateTable('orders')
      .set({
        status: finalOrderStatus,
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

    if (reservation.persistedRefundRecord && reservation.refundRecordId != null) {
      try {
        await trx
          .updateTable('refunds')
          .set({
            provider_refund_id: providerRefundId,
            status: providerStatus,
            updated_at: now,
          })
          .where('id', '=', reservation.refundRecordId)
          .execute()
      }
      catch (err) {
        if (!isMissingTableError(err))
          throw err
      }
    }

    const updatedOrder = await trx
      .selectFrom('orders')
      .where('id', '=', input.orderId)
      .selectAll()
      .executeTakeFirst() as Record<string, unknown> | undefined

    return {
      updatedOrder: updatedOrder ?? { ...reservation.order, status: finalOrderStatus },
      finalOrderStatus,
      finalPaymentStatus,
      finalIsFullRefund,
      restocked,
    }
  })

  if (txResult.finalIsFullRefund)
    await emitOrderRefunded(txResult.updatedOrder, reservation.refundAmountCents)
  else
    await emitOrderPartiallyRefunded(txResult.updatedOrder, reservation.refundAmountCents)

  return {
    orderId: input.orderId,
    paymentId: reservation.payment ? Number(reservation.payment.id) : null,
    refundRecordId: reservation.refundRecordId,
    persistedRefundRecord: reservation.persistedRefundRecord,
    providerRefundId,
    refundAmountCents: reservation.refundAmountCents,
    totalRefundedCents: reservation.totalRefundedCents,
    remainingRefundableCents: reservation.orderTotalCents - reservation.totalRefundedCents,
    isFullRefund: txResult.finalIsFullRefund,
    orderStatus: txResult.finalOrderStatus,
    paymentStatus: txResult.finalPaymentStatus,
    allocation: reservation.allocation,
    taxDeltaCents: reservation.taxDeltaCents,
    restocked: txResult.restocked,
  }
}
