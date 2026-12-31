import type { DatabaseExecutor } from '@stacksjs/database/runtime'
import { sqlDateTime } from '@stacksjs/database/runtime'

/** Accept whole numbers from JSON or decimal form fields, never implicit zeroes. */
export function cartInteger(input: unknown): number | null {
  const value = typeof input === 'string' && /^\d+$/.test(input.trim()) ? Number(input) : input
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/** Rebuild the cart counters inside the transaction that edited its lines. */
export async function refreshCartTotals(tx: DatabaseExecutor, cartId: number): Promise<{ total_items: number, subtotal: number }> {
  const items = await tx.selectFrom('cart_items').where('cart_id', '=', cartId).select(['quantity', 'unit_price']).execute()
  let totalItems = 0
  let subtotal = 0

  for (const item of items) {
    totalItems += Number(item.quantity)
    subtotal += Number(item.quantity) * Number(item.unit_price)
  }

  await tx.updateTable('carts').set({ total_items: totalItems, subtotal, total: subtotal, updated_at: sqlDateTime() }).where('id', '=', cartId).execute()
  return { total_items: totalItems, subtotal }
}
