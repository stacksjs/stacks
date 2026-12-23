/**
 * Order refund orchestrator.
 *
 * Coordinates full and partial refunds in one predictable workflow:
 *   1. Validates order state and remaining refundable balance
 *   2. Splits tender allocation (`allocateRefund`) and proportional tax (`refundTaxDelta`)
 *   3. Invokes optional payment-gateway callback (`refundPayment`) outside the DB lock,
 *      once per payment the refund draws on (an accepted post-purchase offer is
 *      a payment of its own)
 *   4. Atomically updates payment, transitions order (`PARTIALLY_REFUNDED` vs `REFUNDED`),
 *      restocks requested items, and persists the refund audit record
 *   5. Emits `order:partially_refunded` or `order:refunded` after commit
 *
 * A gateway that answers `pending` (Adyen, Paddle) has accepted the refund, not
 * made it. The amount stays reserved, the payment and order keep their status,
 * and the `refund.succeeded` or `refund.failed` webhook settles them.
 */

import type { OrderStatus } from './events'
import type { LedgerSupport, PaymentRow, RefundRow } from './refund-ledger'
import { db, lockRow, mutationCount, sqlHelpers, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { env } from '@stacksjs/env'
import { formatDate, isUniqueViolation } from '@stacksjs/orm'
import { allocateRefund, refundTaxDelta } from '../refund-allocation'
import { insertedId } from '../utils/inserted-id'
import {
  canTransition,
  emitOrderPartiallyRefunded,
  emitOrderRefunded,
  InvalidOrderTransitionError,
} from './events'
import {
  chargedPayments,
  refundLedgerSupport,
  refundRows,
  restock,
  settleOrderRefunds,
  unitsLeftToRestock,
} from './refund-ledger'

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
  /**
   * Refund this payment only. By default an order paid in several payments is
   * refunded from the oldest on, and `refundPayment` is called once for each.
   */
  paymentId?: number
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
   * - `true`: restock every line item from `order_items` that no earlier refund put back
   * - `RefundRestockItem[]`: restock specific product quantities, up to what the order still holds
   * - `false` / omitted: leave inventory unchanged
   */
  restockItems?: boolean | ReadonlyArray<RefundRestockItem>
}

/** The share of a refund taken from one payment. */
export interface RefundPart {
  paymentId: number | null
  refundRecordId: number | null
  providerRefundId: string | null
  amountCents: number
  status: 'pending' | 'succeeded'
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
  /** The provider has accepted the refund and will confirm it by webhook. */
  pending: boolean
  /** One entry per payment refunded; the fields above describe the first. */
  parts: RefundPart[]
}

/**
 * A refund spread over several payments stopped partway: the provider made
 * the first ones and turned down a later one. `result` says what was refunded.
 * Calling again with the same idempotency key refunds only the rest.
 */
export class RefundIncompleteError extends Error {
  constructor(readonly result: RefundOrderResult, cause: unknown) {
    super(`Refunded ${result.refundAmountCents} of the requested amount; the next payment's refund failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
    this.name = 'RefundIncompleteError'
  }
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
  restocked_items TEXT,
  order_status_before VARCHAR(32),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP,
  UNIQUE (idempotency_key)
)`
}

export const REFUNDS_SCHEMA_SQL: string = buildRefundsSchemaSql('sqlite')

/** What this refund puts back, never more than the order still holds. */
async function resolveRestockPlan(
  trx: any,
  orderId: number,
  restockItems: RefundOrderInput['restockItems'],
  support: LedgerSupport,
): Promise<RefundRestockItem[]> {
  if (!restockItems)
    return []

  const left = await unitsLeftToRestock(trx, orderId, support)
  if (!Array.isArray(restockItems))
    return [...left].filter(([, quantity]) => quantity > 0).map(([productId, quantity]) => ({ productId, quantity }))

  const plan: RefundRestockItem[] = []
  for (const item of restockItems as ReadonlyArray<RefundRestockItem>) {
    if (!Number.isSafeInteger(item.productId) || item.productId <= 0)
      throw new RangeError(`Invalid restock productId: ${String(item.productId)}`)
    if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0)
      throw new RangeError(`Invalid restock quantity for product ${item.productId}: ${String(item.quantity)}`)
    // A product the order has no line for is the caller's own bookkeeping.
    const available = left.get(item.productId)
    const quantity = available === undefined ? item.quantity : Math.min(item.quantity, available)
    if (available !== undefined)
      left.set(item.productId, available - quantity)
    if (quantity > 0)
      plan.push({ productId: item.productId, quantity })
  }
  return plan
}

const cents = (value: unknown): number => Math.max(0, Math.round(Number(value ?? 0)))

/** Every key a refund's parts are stored under, whichever payments it drew on. */
function partKeys(idempotencyKey: string, payments: readonly PaymentRow[]): string[] {
  return [idempotencyKey, ...payments.map(payment => partKey(idempotencyKey, payment.id))]
}

function partKey(idempotencyKey: string, paymentId: number): string {
  return `${idempotencyKey}:payment-${paymentId}`
}

/** The live parts already made under a key. Throws while one is at the gateway. */
async function findRefundsByIdempotencyKey(conn: any, idempotencyKey: string, payments: readonly PaymentRow[]): Promise<RefundRow[]> {
  const rows = await conn
    .selectFrom('refunds')
    .where('idempotency_key', 'in', partKeys(idempotencyKey, payments))
    .orderBy('id', 'asc')
    .selectAll()
    .execute() as RefundRow[]
  const live = rows.filter(row => row.status !== 'failed')
  // `pending` with the provider's id is waiting for a webhook, which can take
  // days; without one, the request that made it is still talking to the gateway.
  if (live.some(row => row.status === 'pending' && !row.provider_refund_id))
    throw new Error(`Refund with idempotency key "${idempotencyKey}" is currently in progress; retry shortly`)
  return live
}

const partOf = (row: RefundRow): RefundPart => ({
  paymentId: row.payment_id != null ? Number(row.payment_id) : null,
  refundRecordId: Number(row.id),
  providerRefundId: row.provider_refund_id ?? null,
  amountCents: Number(row.amount),
  status: row.status === 'pending' ? 'pending' : 'succeeded',
})

async function buildIdempotentRefundResult(conn: any, rows: readonly RefundRow[]): Promise<RefundOrderResult> {
  const first = rows[0]!
  const orderId = Number(first.order_id)
  const order = await conn.selectFrom('orders').where('id', '=', orderId).selectAll().executeTakeFirst() as Record<string, unknown> | undefined
  const payments = await chargedPayments(conn, orderId)
  const amount = rows.reduce((sum, row) => sum + Number(row.amount), 0)
  const total = payments.length ? payments.reduce((sum, p) => sum + cents(p.amount), 0) : cents(order?.total_amount ?? amount)
  const refunded = payments.length ? payments.reduce((sum, p) => sum + cents(p.refund_amount), 0) : amount
  const isFullRefund = refunded >= total && total > 0
  const pending = rows.some(row => row.status === 'pending')
  const payment = payments.find(p => Number(p.id) === Number(first.payment_id))
  const paymentStatus = payment?.status === 'refunded' || payment?.status === 'partiallyRefunded' ? payment.status : null

  return {
    orderId,
    paymentId: first.payment_id != null ? Number(first.payment_id) : null,
    refundRecordId: Number(first.id),
    persistedRefundRecord: true,
    providerRefundId: first.provider_refund_id ?? null,
    refundAmountCents: amount,
    totalRefundedCents: refunded,
    remainingRefundableCents: Math.max(0, total - refunded),
    isFullRefund,
    orderStatus: String(order?.status ?? (isFullRefund ? 'REFUNDED' : 'PARTIALLY_REFUNDED')) as OrderStatus,
    paymentStatus,
    allocation: {
      cash: rows.reduce((sum, row) => sum + Number(row.cash_amount ?? 0), 0),
      credit: rows.reduce((sum, row) => sum + Number(row.credit_amount ?? 0), 0),
    },
    taxDeltaCents: rows.reduce((sum, row) => sum + Number(row.tax_amount ?? 0), 0),
    restocked: [],
    pending,
    parts: rows.map(partOf),
  }
}

class IdempotentRefundHit extends Error {
  constructor(readonly result: RefundOrderResult) {
    super('Idempotent refund already exists')
  }
}

interface ReservedPart {
  payment: PaymentRow | undefined
  amountCents: number
  allocation: { cash: number, credit: number }
  taxDeltaCents: number
  idempotencyKey: string | null
  recordId: number | null
  providerRefundId: string | null
  status: 'pending' | 'succeeded'
}

interface Reservation {
  order: Record<string, unknown>
  parts: ReservedPart[]
  orderTotalCents: number
  totalRefundedCents: number
  isFullRefund: boolean
  nextOrderStatus: OrderStatus
  restockPlan: RefundRestockItem[]
}

/** A gateway's word for how the refund stands, in ours. Throws when it was not made. */
function gatewayStatus(status: string | undefined): 'pending' | 'succeeded' {
  const word = (status ?? 'succeeded').toLowerCase()
  if (['failed', 'canceled', 'cancelled', 'rejected'].includes(word))
    throw new Error(`The payment provider did not make the refund: it came back as ${word}`)
  return ['pending', 'processing', 'received', 'requires_action', 'pending_approval'].includes(word) ? 'pending' : 'succeeded'
}

async function insertRefundRow(trx: any, values: Record<string, unknown>, orderId: number): Promise<number | null> {
  const insertBuilder = trx.insertInto('refunds').values(values) as {
    returning?: (cols: string[]) => { executeTakeFirst: () => Promise<unknown> }
    executeTakeFirst: () => Promise<unknown>
  }
  const written = typeof insertBuilder.returning === 'function'
    ? await insertBuilder.returning(['id']).executeTakeFirst()
    : await insertBuilder.executeTakeFirst()
  const id = insertedId(written)
  if (id != null)
    return id
  // The order row is locked, so its newest refund is the one just written.
  const row = await trx.selectFrom('refunds').where('order_id', '=', orderId).orderBy('id', 'desc').select(['id']).executeTakeFirst() as { id?: number | string } | undefined
  return row?.id != null ? Number(row.id) : null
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
  const support = await refundLedgerSupport()
  const p = sqlHelpers(env.DB_CONNECTION || 'sqlite').param

  // Phase 1: Atomically validate, reserve refund_amount in SQL, and insert a
  // `pending` refund row per payment inside one transaction BEFORE calling the
  // gateway.
  let reservation: Reservation
  try {
    reservation = await db.transaction(async (trx: any): Promise<Reservation> => {
      await lockRow(trx, 'orders', { id: input.orderId })
      const order = await trx
        .selectFrom('orders')
        .where('id', '=', input.orderId)
        .selectAll()
        .executeTakeFirst() as Record<string, unknown> | undefined
      if (!order)
        throw new Error(`Order ${input.orderId} not found`)

      const allPayments = await chargedPayments(trx, input.orderId)
      const payments = input.paymentId === undefined ? allPayments : allPayments.filter(row => Number(row.id) === input.paymentId)
      if (input.paymentId !== undefined && payments.length === 0)
        throw new Error(`Order ${input.orderId} has no payment ${input.paymentId} to refund`)

      const remainingOn = (payment: PaymentRow): number => Math.max(0, cents(payment.amount) - cents(payment.refund_amount))
      const orderTotalCents = allPayments.length ? allPayments.reduce((sum, row) => sum + cents(row.amount), 0) : cents(order.total_amount)
      const alreadyRefundedCents = allPayments.length
        ? allPayments.reduce((sum, row) => sum + cents(row.refund_amount), 0)
        : support === 'none'
          ? 0
          : (await refundRows(trx, 'order_id', input.orderId)).filter(row => row.status !== 'failed').reduce((sum, row) => sum + cents(row.amount), 0)
      const remainingBeforeCents = allPayments.length
        ? payments.reduce((sum, row) => sum + remainingOn(row), 0)
        : Math.max(0, orderTotalCents - alreadyRefundedCents)

      let previous: RefundRow[] = []
      if (idempotencyKey && support !== 'none') {
        previous = await findRefundsByIdempotencyKey(trx, idempotencyKey, allPayments)
        if (previous.some(row => Number(row.order_id) !== input.orderId))
          throw new Error(`Idempotency key "${idempotencyKey}" belongs to a refund of another order`)
      }
      const madeCents = previous.reduce((sum, row) => sum + Number(row.amount), 0)
      if (previous.length > 0) {
        // The key was used and nothing of it is outstanding: a plain replay.
        // Only a refund over several payments can have stopped partway.
        const outstanding = payments.length > 1
          ? (input.amountCents !== undefined ? input.amountCents - madeCents : remainingBeforeCents)
          : 0
        if (outstanding <= 0)
          throw new IdempotentRefundHit(await buildIdempotentRefundResult(trx, previous))
      }

      if (remainingBeforeCents <= 0)
        throw new Error(`Order ${input.orderId} has no remaining refundable balance`)

      const refundAmountCents = input.amountCents === undefined ? remainingBeforeCents : input.amountCents - madeCents
      if (!Number.isSafeInteger(refundAmountCents) || refundAmountCents <= 0)
        throw new RangeError('Refund amount must be a positive integer in cents')
      if (refundAmountCents > remainingBeforeCents)
        throw new Error(`Refund amount (${refundAmountCents}) exceeds remaining refundable balance (${remainingBeforeCents})`)

      const totalRefundedCents = alreadyRefundedCents + refundAmountCents
      const isFullRefund = totalRefundedCents === orderTotalCents
      const currentStatus = String(order.status ?? 'PENDING') as OrderStatus
      const nextOrderStatus: OrderStatus = isFullRefund ? 'REFUNDED' : 'PARTIALLY_REFUNDED'
      if (!canTransition(currentStatus, nextOrderStatus))
        throw new InvalidOrderTransitionError(currentStatus, nextOrderStatus)

      const creditRemaining = input.creditRemainingCents ?? 0
      const cashRemaining = input.cashRemainingCents ?? (remainingBeforeCents - creditRemaining)
      const allocation = allocateRefund(refundAmountCents, cashRemaining, creditRemaining)
      const orderTaxCents = cents(input.orderTaxCents ?? order.tax_amount)
      const restockPlan = await resolveRestockPlan(trx, input.orderId, input.restockItems, support)
      const now = formatDate(new Date())

      const shares: Array<{ payment: PaymentRow | undefined, amountCents: number }> = []
      let toPlace = refundAmountCents
      for (const payment of payments) {
        const amountCents = Math.min(toPlace, remainingOn(payment))
        if (amountCents > 0)
          shares.push({ payment, amountCents })
        toPlace -= amountCents
      }
      if (allPayments.length === 0)
        shares.push({ payment: undefined, amountCents: refundAmountCents })

      const parts: ReservedPart[] = []
      let cashLeft = allocation.cash
      let refundedSoFar = alreadyRefundedCents
      for (const { payment, amountCents } of shares) {
        const cash = Math.min(cashLeft, amountCents)
        cashLeft -= cash
        const taxDeltaCents = refundTaxDelta(refundedSoFar, amountCents, orderTotalCents, orderTaxCents)
        refundedSoFar += amountCents

        // Atomically reserve the refund amount in SQL so two concurrent refunds
        // cannot both observe the same remaining balance and over-refund.
        if (payment) {
          const reserved = await trx.unsafe(
            `UPDATE payments
            SET refund_amount = COALESCE(refund_amount, 0) + ${p(1)}, updated_at = ${p(2)}
            WHERE id = ${p(3)}
              AND COALESCE(refund_amount, 0) + ${p(4)} <= amount`,
            [amountCents, now, Number(payment.id), amountCents],
          )
          if (mutationCount(reserved) === 0)
            throw new Error(`Refund amount (${amountCents}) exceeds remaining refundable balance`)
        }

        const part: ReservedPart = {
          payment,
          amountCents,
          allocation: { cash, credit: amountCents - cash },
          taxDeltaCents,
          idempotencyKey: !idempotencyKey ? null : previous.length + parts.length > 0 && payment ? partKey(idempotencyKey, payment.id) : idempotencyKey,
          recordId: null,
          providerRefundId: null,
          status: 'succeeded',
        }
        if (support !== 'none') {
          part.recordId = await insertRefundRow(trx, {
            order_id: input.orderId,
            payment_id: payment ? Number(payment.id) : null,
            amount: amountCents,
            cash_amount: part.allocation.cash,
            credit_amount: part.allocation.credit,
            tax_amount: taxDeltaCents,
            reason: input.reason ?? null,
            provider_refund_id: null,
            idempotency_key: part.idempotencyKey,
            status: 'pending',
            ...(support === 'full'
              ? { restocked_items: parts.length === 0 && restockPlan.length > 0 ? JSON.stringify(restockPlan) : null, order_status_before: currentStatus }
              : {}),
            created_at: now,
            updated_at: now,
          }, input.orderId)
        }
        parts.push(part)
      }

      return { order, parts, orderTotalCents, totalRefundedCents, isFullRefund, nextOrderStatus, restockPlan }
    }, sqliteWriteOptions())
  }
  catch (err) {
    if (err instanceof IdempotentRefundHit)
      return err.result
    // Two requests with one key raced past the lookup; the other's row won.
    if (idempotencyKey && isUniqueViolation(err)) {
      const existing = await findRefundsByIdempotencyKey(db, idempotencyKey, await chargedPayments(db, input.orderId))
      if (existing.length > 0)
        return await buildIdempotentRefundResult(db, existing)
    }
    throw err
  }

  // Phase 2: Invoke payment gateway callback OUTSIDE the database lock, once
  // per payment. If the gateway rejects one, release what is reserved for it
  // and for the ones after it, and mark their rows as `failed`.
  let failure: { error: unknown } | null = null
  let done = reservation.parts
  if (input.refundPayment) {
    for (const [index, part] of reservation.parts.entries()) {
      try {
        const answer = await input.refundPayment({
          orderId: input.orderId,
          paymentId: part.payment ? Number(part.payment.id) : null,
          transactionId: part.payment?.transaction_id != null ? String(part.payment.transaction_id) : null,
          amountCents: part.amountCents,
          cashAmountCents: part.allocation.cash,
          creditAmountCents: part.allocation.credit,
          taxDeltaCents: part.taxDeltaCents,
          reason: input.reason,
          idempotencyKey: part.idempotencyKey ?? undefined,
        })
        if (answer) {
          part.status = gatewayStatus(answer.status)
          part.providerRefundId = answer.refundId ?? null
        }
      }
      catch (error) {
        await releaseReservedParts(reservation.parts.slice(index), index === 0, support)
        if (index === 0)
          throw error
        failure = { error }
        done = reservation.parts.slice(0, index)
        break
      }
      // At once, so the provider's webhook finds the refund by its id.
      if (part.recordId != null && part.providerRefundId)
        await db.updateTable('refunds').set({ provider_refund_id: part.providerRefundId } as never).where('id', '=', part.recordId).execute()
    }
  }

  // Phase 3: Finalize refund rows, payment status, order status and inventory.
  // Statuses are worked out from the current rows inside the transaction, so
  // concurrent partial refunds completing out of order NEVER downgrade
  // REFUNDED -> PARTIALLY_REFUNDED, and a webhook that got here first is kept.
  const settledNow = await db.transaction(async (trx: any) => {
    const now = formatDate(new Date())
    await lockRow(trx, 'orders', { id: input.orderId })

    const turnedDown = new Set<ReservedPart>()
    for (const part of done) {
      if (part.recordId == null)
        continue
      const row = await trx.selectFrom('refunds').where('id', '=', part.recordId).select(['status']).executeTakeFirst() as { status?: string } | undefined
      if (row?.status === 'failed') {
        turnedDown.add(part)
        continue
      }
      if (row?.status === 'succeeded')
        part.status = 'succeeded'
      await trx.updateTable('refunds').set({ status: part.status, updated_at: now }).where('id', '=', part.recordId).execute()
    }

    const settled = await settleOrderRefunds(trx, input.orderId, now, { support, markPartial: true })
    let orderStatus = settled.orderStatus
    // Without a payment or a ledger row there is nothing to work it out from.
    if (support === 'none' && !reservation.parts[0]?.payment) {
      orderStatus = reservation.nextOrderStatus
      await trx.updateTable('orders').set({ status: orderStatus, updated_at: now }).where('id', '=', input.orderId).execute()
    }

    const restocked = turnedDown.size === done.length ? [] : await restock(trx, reservation.restockPlan, now)
    const updatedOrder = await trx.selectFrom('orders').where('id', '=', input.orderId).selectAll().executeTakeFirst() as Record<string, unknown> | undefined
    const first = done.find(part => !turnedDown.has(part))?.payment
    const payment = first
      ? await trx.selectFrom('payments').where('id', '=', Number(first.id)).select(['status']).executeTakeFirst() as { status?: string } | undefined
      : undefined
    return { updatedOrder: updatedOrder ?? reservation.order, orderStatus, paymentStatus: payment?.status, restocked, turnedDown }
  }, sqliteWriteOptions())

  const made = done.filter(part => !settledNow.turnedDown.has(part))
  if (made.length === 0)
    throw new Error(`The payment provider turned down the refund of order ${input.orderId}`)

  const confirmedCents = made.filter(part => part.status === 'succeeded').reduce((sum, part) => sum + part.amountCents, 0)
  if (confirmedCents > 0) {
    if (settledNow.orderStatus === 'REFUNDED')
      await emitOrderRefunded(settledNow.updatedOrder, confirmedCents)
    else
      await emitOrderPartiallyRefunded(settledNow.updatedOrder, confirmedCents)
  }

  const madeCents = made.reduce((sum, part) => sum + part.amountCents, 0)
  const requestedCents = reservation.parts.reduce((sum, part) => sum + part.amountCents, 0)
  const totalRefundedCents = reservation.totalRefundedCents - (requestedCents - madeCents)
  const first = made[0]!
  const result: RefundOrderResult = {
    orderId: input.orderId,
    paymentId: first.payment ? Number(first.payment.id) : null,
    refundRecordId: first.recordId,
    persistedRefundRecord: first.recordId != null,
    providerRefundId: first.providerRefundId,
    refundAmountCents: madeCents,
    totalRefundedCents,
    remainingRefundableCents: reservation.orderTotalCents - totalRefundedCents,
    isFullRefund: settledNow.orderStatus === 'REFUNDED' || totalRefundedCents >= reservation.orderTotalCents,
    orderStatus: settledNow.orderStatus,
    paymentStatus: settledNow.paymentStatus === 'refunded' || settledNow.paymentStatus === 'partiallyRefunded' ? settledNow.paymentStatus : null,
    allocation: {
      cash: made.reduce((sum, part) => sum + part.allocation.cash, 0),
      credit: made.reduce((sum, part) => sum + part.allocation.credit, 0),
    },
    taxDeltaCents: made.reduce((sum, part) => sum + part.taxDeltaCents, 0),
    restocked: settledNow.restocked,
    pending: made.some(part => part.status === 'pending'),
    parts: made.map(part => ({
      paymentId: part.payment ? Number(part.payment.id) : null,
      refundRecordId: part.recordId,
      providerRefundId: part.providerRefundId,
      amountCents: part.amountCents,
      status: part.status,
    })),
  }
  if (failure)
    throw new RefundIncompleteError(result, failure.error)
  return result
}

/** Give back what parts the gateway did not refund had reserved. */
async function releaseReservedParts(parts: readonly ReservedPart[], nothingRefunded: boolean, support: LedgerSupport): Promise<void> {
  const p = sqlHelpers(env.DB_CONNECTION || 'sqlite').param
  await db.transaction(async (trx: any) => {
    const now = formatDate(new Date())
    for (const part of parts) {
      if (part.recordId != null) {
        // A webhook may have failed the row and released its amount already.
        const moved = await trx
          .updateTable('refunds')
          .set({ status: 'failed', idempotency_key: null, updated_at: now, ...(nothingRefunded && support === 'full' ? { restocked_items: null } : {}) })
          .where('id', '=', part.recordId)
          .where('status', '=', 'pending')
          .executeTakeFirst()
        if (mutationCount(moved) === 0)
          continue
      }
      if (part.payment) {
        await trx.unsafe(
          `UPDATE payments
          SET refund_amount = CASE WHEN COALESCE(refund_amount, 0) >= ${p(1)} THEN COALESCE(refund_amount, 0) - ${p(2)} ELSE 0 END,
              updated_at = ${p(3)}
          WHERE id = ${p(4)}`,
          [part.amountCents, part.amountCents, now, Number(part.payment.id)],
        )
      }
    }
  }, sqliteWriteOptions())
}
