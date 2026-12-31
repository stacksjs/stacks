/**
 * What the `refunds` table knows, shared by `refundOrder()` and the payment
 * webhooks so both count one refund once.
 *
 * A refund is `pending` from the moment its amount is reserved on the payment
 * until the provider confirms it, `succeeded` after, or `failed` when the
 * provider turned it down and the reservation was released. A payment's
 * `refund_amount` holds pending and succeeded refunds together: it is what can
 * no longer be refunded. What the customer has actually been given back leaves
 * the pending ones out, and that is what payment and order statuses follow.
 */

import type { CommerceDb } from '../utils/db'
import type { OrderStatus } from './events'
import { mutationCount, sqlHelpers, tableExists, tableHasColumn } from '@stacksjs/database/runtime'
import { env } from '@stacksjs/env'
import { adjustInventoryOnConnection } from '../utils/inventory-adjustment'
import { isMissingTableError } from '../utils/missing-table'
import { canTransition } from './events'

export interface RestockedItem {
  productId: number
  /** The variant that was sold, which holds its own stock. */
  variantId?: number
  quantity: number
}

export interface RefundRow {
  id: number
  order_id: number
  payment_id: number | null
  amount: number
  cash_amount: number
  credit_amount: number
  tax_amount: number
  provider_refund_id: string | null
  idempotency_key: string | null
  status: string
  /**
   * JSON: `{ planned: RestockedItem[] }` until the stock moves, then the
   * `RestockedItem[]` that did. Absent on a table made before the column.
   */
  restocked_items?: string | null
  /** The order's status when the refund was asked for. */
  order_status_before?: string | null
}

export type PaymentLedgerStatus = 'pending' | 'processing' | 'succeeded' | 'completed' | 'failed' | 'partiallyRefunded' | 'refunded'

export type PaymentRow = Record<string, unknown> & { id: number, status?: PaymentLedgerStatus | null }

/** What the database can record: everything, a table without the later columns, or nothing. */
export type LedgerSupport = 'full' | 'basic' | 'none'

const present = new Set<string>()

/**
 * Whether a table is there. Only a yes is remembered, so a migration run while
 * the app is up is noticed. Asked rather than tried: a query on a missing
 * table is logged as an error, and on Postgres aborts the transaction it is in.
 */
export async function hasTable(table: string): Promise<boolean> {
  if (!present.has(table) && await tableExists(table))
    present.add(table)
  return present.has(table)
}

export { isMissingTableError }

export async function refundLedgerSupport(): Promise<LedgerSupport> {
  if (!await hasTable('refunds'))
    return 'none'

  if (!present.has('refunds.restocked_items')) {
    if (!await tableHasColumn('refunds', 'restocked_items') || !await tableHasColumn('refunds', 'order_status_before'))
      return 'basic'

    present.add('refunds.restocked_items')
  }

  return 'full'
}

/**
 * Whether a table counts stock in `inventory_count`. An app with its own
 * products model may count stock another way or not at all; its products are
 * not tracked here, so an order gives nothing back and takes nothing again.
 * Asked rather than tried, as {@link hasTable} is, and only a yes is remembered.
 */
export async function tracksStock(table: 'products' | 'product_variants'): Promise<boolean> {
  const key = `${table}.inventory_count`
  if (!present.has(key) && await tableHasColumn(table, 'inventory_count'))
    present.add(key)
  return present.has(key)
}

function stockTable(item: Pick<RestockedItem, 'variantId'>): 'products' | 'product_variants' {
  return item.variantId === undefined ? 'products' : 'product_variants'
}

/** Forget which tables and columns were seen (for tests that drop them). */
export function resetRefundLedgerSupport(): void {
  present.clear()
}

const CHARGED = new Set(['succeeded', 'completed', 'partiallyRefunded', 'refunded'])

/**
 * The payments an order was actually paid with, oldest first. An order can
 * hold several: a declined attempt before the one that went through, and one
 * for each post-purchase offer. Failed attempts never took money. An order
 * whose payments are all still `pending` counts those.
 */
export async function chargedPayments(trx: CommerceDb, orderId: number): Promise<PaymentRow[]> {
  const rows = await trx.selectFrom('payments').where('order_id', '=', orderId).orderBy('id', 'asc').selectAll().execute() as unknown as PaymentRow[]
  const charged = rows.filter(row => CHARGED.has(String(row.status)))
  return charged.length > 0 ? charged : rows.filter(row => row.status !== 'failed')
}

export async function refundRows(trx: CommerceDb, column: 'order_id' | 'payment_id', id: number): Promise<RefundRow[]> {
  return await trx.selectFrom('refunds').where(column, '=', id).orderBy('id', 'asc').selectAll().execute() as unknown as RefundRow[]
}

function parseRestocked(row: Pick<RefundRow, 'restocked_items'>): { moved: RestockedItem[], planned: RestockedItem[] } {
  try {
    const items = JSON.parse(row.restocked_items || '[]')
    return { moved: Array.isArray(items) ? items : [], planned: Array.isArray(items?.planned) ? items.planned : [] }
  }
  catch {
    return { moved: [], planned: [] }
  }
}

/** What `restocked_items` holds while a refund has yet to put its units back. */
export function plannedRestock(items: readonly RestockedItem[]): string | null {
  return items.length > 0 ? JSON.stringify({ planned: items }) : null
}

/**
 * Put back the units a refund planned to, once: whoever finishes the refund
 * first does it, whether that is the request, a repeat of it, or the webhook.
 * Returns the units the refund has put back, now or before.
 */
export async function carryOutPlannedRestock(trx: CommerceDb, refundId: number, now: string): Promise<RestockedItem[]> {
  const row = await trx.selectFrom('refunds').where('id', '=', refundId).select(['restocked_items']).executeTakeFirst() as { restocked_items?: string | null } | undefined
  const { moved, planned } = parseRestocked(row ?? {})
  if (planned.length === 0)
    return moved

  const restocked = await restock(trx, planned, now)
  await trx.updateTable('refunds').set({ restocked_items: JSON.stringify(planned) }).where('id', '=', refundId).execute()
  return restocked
}

/** What tells one thing on a shelf from another. */
export function stockKey(item: Pick<RestockedItem, 'productId' | 'variantId'>): string {
  return `${item.productId}:${item.variantId ?? ''}`
}

/** Which variant each line of an order is, for those that are one. Only an accepted offer sells variants, and its response names the line. */
async function lineVariants(trx: CommerceDb, orderId: number): Promise<Map<number, number>> {
  if (!await hasTable('post_purchase_offer_responses'))
    return new Map()

  const rows = await trx.selectFrom('post_purchase_offer_responses').where('order_id', '=', orderId).where('status', '=', 'accepted').select(['order_item_id', 'variant_id']).execute() as Array<{ order_item_id?: number | null, variant_id?: number | null }>
  return new Map(rows.filter(row => row.order_item_id != null && row.variant_id != null).map(row => [Number(row.order_item_id), Number(row.variant_id)]))
}

/** Units sold on an order and not yet put back by a refund, by {@link stockKey}. */
export async function unitsLeftToRestock(trx: CommerceDb, orderId: number, support: LedgerSupport): Promise<Map<string, RestockedItem>> {
  const left = new Map<string, RestockedItem>()
  if (!await hasTable('order_items'))
    return left

  const items = await trx.selectFrom('order_items').where('order_id', '=', orderId).select(['id', 'product_id', 'quantity']).execute() as Array<{ id: number, product_id?: number | null, quantity?: number | null }>
  const variants = await lineVariants(trx, orderId)

  for (const item of items) {
    const productId = Number(item.product_id)
    const variantId = variants.get(Number(item.id))
    const quantity = Number(item.quantity)

    if (Number.isSafeInteger(productId) && productId > 0 && Number.isSafeInteger(quantity) && quantity > 0) {
      const line: RestockedItem = variantId === undefined ? { productId, quantity } : { productId, variantId, quantity }
      line.quantity += left.get(stockKey(line))?.quantity ?? 0
      left.set(stockKey(line), line)
    }
  }

  if (support !== 'full')
    return left
  // Units that moved count even when the refund failed: the goods came back
  // whether or not the money went out. A plan counts while its refund is alive.
  for (const row of await refundRows(trx, 'order_id', orderId)) {
    const { moved, planned } = parseRestocked(row)

    for (const item of row.status === 'pending' ? [...moved, ...planned] : moved) {
      const line = left.get(stockKey(item))
      if (line)
        line.quantity = Math.max(0, line.quantity - item.quantity)
    }
  }

  return left
}

/** Put units back into stock, answering the ones a product was there to take. */
export async function restock(trx: CommerceDb, items: readonly RestockedItem[], now: string): Promise<RestockedItem[]> {
  const restocked: RestockedItem[] = []

  for (const item of items) {
    if (item.quantity > 0 && await tracksStock(stockTable(item)) && await adjustInventoryOnConnection(trx, item.productId, item.quantity, now, item.variantId) > 0)
      restocked.push(item)
  }

  return restocked
}

/** Give back the stock an order still holds, answering what moved. */
export async function restoreOrderInventory(trx: CommerceDb, orderId: number, now: string, support: LedgerSupport): Promise<RestockedItem[]> {
  return await restock(trx, [...(await unitsLeftToRestock(trx, orderId, support)).values()], now)
}

/**
 * Take an order's stock again, for one whose cancellation gave it back. All or
 * nothing: when a product has run out, what was taken is returned and the
 * product's id answered. A product that is gone or not tracked always passes.
 */
export async function retakeOrderInventory(trx: CommerceDb, orderId: number, now: string, support: LedgerSupport): Promise<{ ok: true } | { ok: false, productId: number }> {
  const taken: RestockedItem[] = []

  for (const line of (await unitsLeftToRestock(trx, orderId, support)).values()) {
    const { productId, variantId, quantity } = line
    if (quantity <= 0 || !await tracksStock(stockTable(line)))
      continue

    if (await adjustInventoryOnConnection(trx, productId, -quantity, now, variantId) > 0) {
      taken.push(line)
      continue
    }

    const product = await trx.selectFrom(variantId === undefined ? 'products' : 'product_variants').where('id', '=', variantId ?? productId).select(['inventory_count']).executeTakeFirst() as { inventory_count?: number | null } | undefined
    if (product?.inventory_count == null)
      continue

    for (const item of taken)
      await adjustInventoryOnConnection(trx, item.productId, item.quantity, now, item.variantId)
    return { ok: false, productId }
  }

  return { ok: true }
}

export async function confirmRefundRow(trx: CommerceDb, row: RefundRow, refundId: string | null, now: string): Promise<void> {
  await trx
    .updateTable('refunds')
    .set({ status: 'succeeded', updated_at: now, ...(refundId ? { provider_refund_id: refundId } : {}) })
    .where('id', '=', row.id)
    .execute()
}

const BY_HAND = 'recorded:'

/** The key a refund recorded by hand is stored under, which is how it is known as one. */
export function handRecordedKey(key: string = crypto.randomUUID()): string {
  return `${BY_HAND}${key}`
}

export function wasRecordedByHand(row: Pick<RefundRow, 'idempotency_key'>): boolean {
  return row.idempotency_key?.startsWith(BY_HAND) ?? false
}

export interface MadeRefund {
  amount: number
  reason: string
  providerRefundId?: string | null
  idempotencyKey?: string | null
  /** A row that already stands for it; without one, a new one is written. */
  row?: RefundRow
}

/**
 * Record a refund made outside `refundOrder()`: at the provider, or by hand.
 * Counts it on the payment and brings the order in line. When it covers what
 * was left of the whole order, the order moves to REFUNDED and its stock is
 * given back; a smaller one leaves the order where it is.
 *
 * `payment` must have been read in this transaction, with its row locked.
 */
export async function recordMadeRefund(trx: CommerceDb, payment: PaymentRow, refund: MadeRefund, now: string, support: LedgerSupport): Promise<{ becameRefunded: boolean }> {
  const already = Number(payment.refund_amount ?? 0)
  const total = already + refund.amount
  const p = sqlHelpers(env.DB_CONNECTION || 'sqlite').param
  // Compare-and-swap on `refund_amount` so a concurrent refundOrder() or an
  // overlapping webhook delivery can never double-count or double-restock.
  const cas = await trx.unsafe(
    `UPDATE payments
     SET refund_amount = ${p(1)}, updated_at = ${p(2)}
     WHERE id = ${p(3)}
       AND COALESCE(refund_amount, 0) = ${p(4)}`,
    [total, now, Number(payment.id), already],
  )
  // Rolled back whole, a webhook's dedup row included, so its retry applies it.
  if (mutationCount(cas) === 0)
    throw new Error(`Payment ${payment.id} was refunded by someone else meanwhile; try again.`)

  // A payment taken without an order has only itself to bring in line.
  if (payment.order_id == null) {
    await trx.updateTable('payments').set({ status: total >= Number(payment.amount) ? 'refunded' : 'partiallyRefunded', updated_at: now }).where('id', '=', payment.id).execute()
    return { becameRefunded: false }
  }

  const orderId = Number(payment.order_id)
  const orderBefore = await trx.selectFrom('orders').where('id', '=', orderId).select(['status']).executeTakeFirst() as { status?: string } | undefined
  const settled = await settleOrderRefunds(trx, orderId, now, { support })
  const restocked = settled.becameRefunded ? await restoreOrderInventory(trx, orderId, now, support) : []

  if (refund.row) {
    await confirmRefundRow(trx, refund.row, refund.providerRefundId ?? null, now)
  }
  else if (support !== 'none') {
    await trx.insertInto('refunds').values({
      order_id: orderId,
      payment_id: Number(payment.id),
      amount: refund.amount,
      cash_amount: refund.amount,
      credit_amount: 0,
      tax_amount: 0,
      reason: refund.reason,
      provider_refund_id: refund.providerRefundId ?? null,
      idempotency_key: refund.idempotencyKey ?? null,
      status: 'succeeded',
      ...(support === 'full' ? { restocked_items: restocked.length > 0 ? JSON.stringify(restocked) : null, order_status_before: orderBefore?.status ?? null } : {}),
      created_at: now,
      updated_at: now,
    }).execute()
  }

  return { becameRefunded: settled.becameRefunded }
}

export interface SettledOrder {
  /** Every payment of the order has been given back in full. */
  fullyRefunded: boolean
  orderStatus: OrderStatus
  /** The order moved to REFUNDED in this call. */
  becameRefunded: boolean
}

/**
 * Bring payment and order statuses in line with the refunds confirmed so far.
 *
 * `markPartial` moves the order to PARTIALLY_REFUNDED on a partial refund,
 * which `refundOrder()` does and a refund made at the provider does not.
 * `reopen` lets the order leave REFUNDED or PARTIALLY_REFUNDED again, for a
 * refund that failed after it was confirmed.
 */
export async function settleOrderRefunds(trx: CommerceDb, orderId: number, now: string, options: { support: LedgerSupport, markPartial?: boolean, reopen?: boolean }): Promise<SettledOrder> {
  const rows = options.support === 'none' ? [] : await refundRows(trx, 'order_id', orderId)
  const payments = await chargedPayments(trx, orderId)
  let fullyRefunded = payments.length > 0
  let anyRefunded = false

  for (const payment of payments) {
    const pending = rows.filter(row => Number(row.payment_id) === Number(payment.id) && row.status === 'pending').reduce((sum, row) => sum + Number(row.amount), 0)
    const settled = Math.max(0, Number(payment.refund_amount ?? 0) - pending)
    const isFull = settled >= Number(payment.amount)
    if (!isFull)
      fullyRefunded = false
    if (settled > 0)
      anyRefunded = true
    const currentPaymentStatus = payment.status ?? undefined
    const wasRefunded = currentPaymentStatus === 'refunded' || currentPaymentStatus === 'partiallyRefunded'
    const status: PaymentLedgerStatus | undefined = settled > 0
      ? (isFull ? 'refunded' : 'partiallyRefunded')
      : (wasRefunded ? 'succeeded' : currentPaymentStatus)
    if (status && status !== currentPaymentStatus)
      await trx.updateTable('payments').set({ status, updated_at: now }).where('id', '=', payment.id).execute()
  }

  const order = await trx.selectFrom('orders').where('id', '=', orderId).selectAll().executeTakeFirst()

  if (payments.length === 0) {
    const refunded = rows.filter(row => row.status === 'succeeded').reduce((sum, row) => sum + Number(row.amount), 0)
    anyRefunded = refunded > 0
    fullyRefunded = refunded > 0 && refunded >= Number(order?.total_amount ?? 0)
  }

  const current = String(order?.status ?? 'PENDING') as OrderStatus
  let next = current

  if (fullyRefunded && canTransition(current, 'REFUNDED')) {
    next = 'REFUNDED'
  }
  else if (options.reopen && !fullyRefunded && current === 'REFUNDED') {
    // Money that was reported back did not arrive, so the order is not refunded.
    next = anyRefunded ? 'PARTIALLY_REFUNDED' : statusBeforeRefunds(rows) ?? current
  }
  else if (options.reopen && !anyRefunded && current === 'PARTIALLY_REFUNDED') {
    next = statusBeforeRefunds(rows) ?? current
  }
  else if (options.markPartial && anyRefunded && !fullyRefunded && canTransition(current, 'PARTIALLY_REFUNDED')) {
    next = 'PARTIALLY_REFUNDED'
  }

  if (order && next !== current)
    await trx.updateTable('orders').set({ status: next, updated_at: now }).where('id', '=', orderId).execute()
  return { fullyRefunded, orderStatus: next, becameRefunded: next === 'REFUNDED' && current !== 'REFUNDED' }
}

function statusBeforeRefunds(rows: readonly RefundRow[]): OrderStatus | null {
  const row = rows.find(r => r.order_status_before && r.order_status_before !== 'REFUNDED' && r.order_status_before !== 'PARTIALLY_REFUNDED')
  return (row?.order_status_before ?? null) as OrderStatus | null
}
