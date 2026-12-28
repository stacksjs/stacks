import type { CommerceDb } from '../utils/db'
import type { OrderStatus } from './events'
import { db, enqueueAfterCommit, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { formatDate } from '@stacksjs/orm'
import { mutationCount } from '../utils/mutation-count'
import { canTransition, emitForStatus, InvalidOrderTransitionError } from './events'
import { refundLedgerSupport, restoreOrderInventory, retakeOrderInventory } from './refund-ledger'

/** A cancelled order cannot be opened again: its stock was sold meanwhile. */
export class OrderStockUnavailableError extends Error {
  constructor(readonly orderId: number, readonly productId: number) {
    super(`Order ${orderId} cannot be reopened: product ${productId} no longer has the stock it needs`)
    this.name = 'OrderStockUnavailableError'
  }
}

export interface OrderTransitionOptions {
  values?: Record<string, unknown>
  /** Skip the state machine, for an explicit administrative override. */
  force?: boolean
  /** Persist fulfilment or revocation using this transaction, before it commits. */
  apply?: (transaction: Parameters<Parameters<typeof db.transaction>[0]>[0], order: Record<string, unknown>) => Promise<void>
}

function didUpdateMatchRow(result: unknown): boolean {
  if (Array.isArray(result)) {
    if (result.length === 0)
      return false
    const first = result[0]
    if (first && typeof first === 'object' && 'id' in first)
      return true
    return mutationCount(result) > 0
  }
  return mutationCount(result) > 0
}

async function conditionalStatusUpdate(
  trx: CommerceDb,
  id: number,
  from: OrderStatus,
  to: OrderStatus,
  values: Record<string, unknown>,
): Promise<boolean> {
  const payload = { ...values, status: to, updated_at: formatDate(new Date()) }
  const query = trx
    .updateTable('orders')
    .set(payload as never)
    .where('id', '=', id)
    .where('status', '=', from)

  if ('returning' in query && typeof query.returning === 'function') {
    try {
      const result = await (query as unknown as { returning: (_col: string) => { execute: () => Promise<unknown> } }).returning('id').execute()
      return didUpdateMatchRow(result)
    }
    catch (error) {
      const msg = String((error as { message?: string } | null)?.message ?? '').toLowerCase()
      const unsupportedReturning = msg.includes('returning')
        || msg.includes('syntax error')
        || msg.includes('not supported')
      if (!unsupportedReturning)
        throw error
    }
  }

  // Fallback for SQLite/MySQL builds that do not support UPDATE ... RETURNING.
  const fallbackResult = await trx
    .updateTable('orders')
    .set(payload as never)
    .where('id', '=', id)
    .where('status', '=', from)
    .execute()

  return didUpdateMatchRow(fallbackResult)
}

/**
 * A conditional status change and its delivery share one commit and one event.
 *
 * Cancelling an order gives back the stock it still holds, and opening a
 * cancelled one takes it again, throwing `OrderStockUnavailableError` when it
 * has been sold. Goods that were delivered or already refunded are not on the
 * shelf to give back, so forcing such an order to CANCELLED leaves stock alone.
 *
 * Answers false when the order was no longer in `from`.
 */
export async function transitionStatus(
  id: number,
  from: OrderStatus,
  to: OrderStatus,
  options: OrderTransitionOptions = {},
): Promise<boolean> {
  if (!options.force && !canTransition(from, to))
    throw new InvalidOrderTransitionError(from, to)
  if (from === to)
    return false

  const cancels = to === 'CANCELLED' && from !== 'DELIVERED' && from !== 'REFUNDED'
  const reopens = from === 'CANCELLED' && to !== 'REFUNDED'
  const support = cancels || reopens ? await refundLedgerSupport() : 'none'

  return db.transaction(async (trx) => {
    const updated = await conditionalStatusUpdate(trx, id, from, to, options.values ?? {})
    if (!updated)
      return false

    const order = await (trx as unknown as typeof db)
      .selectFrom('orders')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst()

    if (!order)
      throw new Error(`Order ${id} disappeared during transition`)

    if (cancels) {
      await restoreOrderInventory(trx, id, formatDate(new Date()), support)
    }
    else if (reopens) {
      const retaken = await retakeOrderInventory(trx, id, formatDate(new Date()), support)
      if (!retaken.ok)
        throw new OrderStockUnavailableError(id, retaken.productId)
    }

    await options.apply?.(trx, order as Record<string, unknown>)

    const emit = () => emitForStatus(to, order as Record<string, unknown>)
    if (!enqueueAfterCommit(emit))
      await emit()

    return true
  }, sqliteWriteOptions())
}
