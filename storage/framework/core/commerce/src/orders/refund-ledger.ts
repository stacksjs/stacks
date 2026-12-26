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

import type { OrderStatus } from './events'
import { tableExists, tableHasColumn } from '@stacksjs/database/runtime'
import { adjustInventoryOnConnection } from '../utils/inventory-adjustment'
import { canTransition } from './events'

export interface RestockedItem {
  productId: number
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

export type PaymentRow = Record<string, any> & { id: number }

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

/** Forget which tables were seen (for tests that drop them). */
export function resetRefundLedgerSupport(): void {
  present.clear()
}

export function isMissingTableError(err: unknown): boolean {
  const e = err as { message?: string, code?: string } | null
  const msg = (e?.message ?? '').toLowerCase()
  return e?.code === '42P01' // postgres SQLSTATE: undefined_table
    || msg.includes('no such table') // sqlite
    || msg.includes('doesn\'t exist') // mysql
    || /relation "[^"]*" does not exist/i.test(msg) // postgres wording
}

const CHARGED = new Set(['succeeded', 'completed', 'partiallyRefunded', 'refunded'])

/**
 * The payments an order was actually paid with, oldest first. An order can
 * hold several: a declined attempt before the one that went through, and one
 * for each post-purchase offer. Failed attempts never took money. An order
 * whose payments are all still `pending` counts those.
 */
export async function chargedPayments(trx: any, orderId: number): Promise<PaymentRow[]> {
  const rows = await trx.selectFrom('payments').where('order_id', '=', orderId).orderBy('id', 'asc').selectAll().execute() as PaymentRow[]
  const charged = rows.filter(row => CHARGED.has(String(row.status)))
  return charged.length > 0 ? charged : rows.filter(row => row.status !== 'failed')
}

export async function refundRows(trx: any, column: 'order_id' | 'payment_id', id: number): Promise<RefundRow[]> {
  return await trx.selectFrom('refunds').where(column, '=', id).orderBy('id', 'asc').selectAll().execute() as RefundRow[]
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
export async function carryOutPlannedRestock(trx: any, refundId: number, now: string): Promise<RestockedItem[]> {
  const row = await trx.selectFrom('refunds').where('id', '=', refundId).select(['restocked_items']).executeTakeFirst() as { restocked_items?: string | null } | undefined
  const { moved, planned } = parseRestocked(row ?? {})
  if (planned.length === 0)
    return moved
  const restocked = await restock(trx, planned, now)
  await trx.updateTable('refunds').set({ restocked_items: JSON.stringify(planned) }).where('id', '=', refundId).execute()
  return restocked
}

/** Units sold on an order and not yet put back by a refund, by product. */
export async function unitsLeftToRestock(trx: any, orderId: number, support: LedgerSupport): Promise<Map<number, number>> {
  const left = new Map<number, number>()
  let items: Array<{ product_id?: number | null, quantity?: number | null }> = []
  try {
    items = await trx.selectFrom('order_items').where('order_id', '=', orderId).select(['product_id', 'quantity']).execute()
  }
  catch (err) {
    if (!isMissingTableError(err))
      throw err
  }
  for (const item of items) {
    const productId = Number(item.product_id)
    const quantity = Number(item.quantity)
    if (Number.isSafeInteger(productId) && productId > 0 && Number.isSafeInteger(quantity) && quantity > 0)
      left.set(productId, (left.get(productId) ?? 0) + quantity)
  }
  if (support !== 'full')
    return left
  // Units that moved count even when the refund failed: the goods came back
  // whether or not the money went out. A plan counts while its refund is alive.
  for (const row of await refundRows(trx, 'order_id', orderId)) {
    const { moved, planned } = parseRestocked(row)
    for (const item of row.status === 'pending' ? [...moved, ...planned] : moved) {
      if (left.has(item.productId))
        left.set(item.productId, Math.max(0, left.get(item.productId)! - item.quantity))
    }
  }
  return left
}

/** Put units back into stock, answering the ones a product was there to take. */
export async function restock(trx: any, items: readonly RestockedItem[], now: string): Promise<RestockedItem[]> {
  const restocked: RestockedItem[] = []
  for (const item of items) {
    if (item.quantity > 0 && await adjustInventoryOnConnection(trx, item.productId, item.quantity, now) > 0)
      restocked.push(item)
  }
  return restocked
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
export async function settleOrderRefunds(trx: any, orderId: number, now: string, options: { support: LedgerSupport, markPartial?: boolean, reopen?: boolean }): Promise<SettledOrder> {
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
    const wasRefunded = payment.status === 'refunded' || payment.status === 'partiallyRefunded'
    const status = settled > 0 ? (isFull ? 'refunded' : 'partiallyRefunded') : (wasRefunded ? 'succeeded' : payment.status)
    if (status !== payment.status)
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
