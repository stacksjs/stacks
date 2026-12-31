import { db } from '@stacksjs/database/runtime'
import { mutationCount } from '../utils/mutation-count'
import { update } from './update'

/**
 * Delete an order by ID
 *
 * @param id The ID of the order to delete
 * @returns True if the order was deleted, false otherwise
 */
export async function destroy(id: number): Promise<boolean> {
  try {
    const result = await db
      .deleteFrom('orders')
      .where('id', '=', id)
      .executeTakeFirst()

    return mutationCount(result) > 0
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to delete order: ${error.message}`)
    }

    throw error
  }
}

/**
 * Take an order out of the way by cancelling it, keeping the row. Its stock is
 * given back and `order:cancelled` is emitted, as for any cancellation.
 *
 * @param id The ID of the order to cancel
 * @returns True if the order is cancelled, false when there is no such order
 * @throws InvalidOrderTransitionError for one that can no longer be cancelled,
 * such as a delivered or refunded order
 */
export async function softDelete(id: number): Promise<boolean> {
  const order = await db.selectFrom('orders').where('id', '=', id).select(['status']).executeTakeFirst() as { status?: string | null } | undefined
  if (!order)
    return false
  // Older versions wrote CANCELED, which nothing else reads as cancelled.
  if (order.status === 'CANCELED') {
    await db.updateTable('orders').set({ status: 'CANCELLED' }).where('id', '=', id).where('status', '=', 'CANCELED').execute()
    return true
  }

  return await update(id, { status: 'CANCELLED' }) !== undefined
}

/**
 * Delete multiple orders by ID
 *
 * @param ids Array of order IDs to delete
 * @returns Number of orders deleted
 */
export async function bulkDestroy(ids: number[]): Promise<number> {
  if (!ids.length)
    return 0

  try {
    // Perform the delete operation
    const result = await db
      .deleteFrom('orders')
      .where('id', 'in', ids)
      .executeTakeFirst()

    // Return the number of deleted rows
    return mutationCount(result)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to delete orders: ${error.message}`)
    }

    throw error
  }
}

/**
 * Cancel several orders, as {@link softDelete} does one. Each is its own
 * commit: one that can no longer be cancelled throws, after those before it.
 *
 * @param ids Array of order IDs to cancel
 * @returns Number of orders cancelled
 */
export async function bulkSoftDelete(ids: number[]): Promise<number> {
  let cancelled = 0

  for (const id of ids) {
    if (await softDelete(id))
      cancelled++
  }

  return cancelled
}
