import type { OrderStatus } from './events'
import { db, enqueueAfterCommit } from '@stacksjs/database/runtime'
import { mutationCount } from '../utils/mutation-count'
import { canTransition, emitForStatus, InvalidOrderTransitionError } from './events'

export interface OrderTransitionOptions {
  values?: Record<string, unknown>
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
  trx: any,
  id: number,
  from: OrderStatus,
  to: OrderStatus,
  values: Record<string, unknown>,
): Promise<boolean> {
  const payload = { ...values, status: to, updated_at: new Date().toISOString() }
  const query = trx
    .updateTable('orders')
    .set(payload)
    .where('id', '=', id)
    .where('status', '=', from)

  if (typeof query.returning === 'function') {
    try {
      const result = await query.returning('id').execute()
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
    .set(payload)
    .where('id', '=', id)
    .where('status', '=', from)
    .execute()

  return didUpdateMatchRow(fallbackResult)
}

/** A conditional status change and its delivery share one commit and one event. */
export async function transitionStatus(
  id: number,
  from: OrderStatus,
  to: OrderStatus,
  options: OrderTransitionOptions = {},
): Promise<boolean> {
  if (!canTransition(from, to))
    throw new InvalidOrderTransitionError(from, to)
  if (from === to)
    return false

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

    await options.apply?.(trx, order as Record<string, unknown>)

    const emit = () => emitForStatus(to, order as Record<string, unknown>)
    if (!enqueueAfterCommit(emit))
      await emit()

    return true
  })
}
