import type { Cart, ModelRow, UpdateModelData } from '@stacksjs/orm'
import { db, matchedRows } from '@stacksjs/database/runtime'
import { asModelRow } from '../utils/model-row'
import { formatDate } from '@stacksjs/orm'

type CartJsonResponse = ModelRow<typeof Cart>
type CartUpdate = UpdateModelData<typeof Cart>

/**
 * Update a cart
 *
 * @param id The ID of the cart to update
 * @param data The cart data to update
 * @returns The updated cart record
 */
export async function update(id: number, data: Omit<CartUpdate, 'id'>): Promise<CartJsonResponse> {
  try {
    const result = await db
      .updateTable('carts')
      .set({
        ...data,
        updated_at: formatDate(new Date()),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst()

    if (!result)
      throw new Error('Failed to update cart')

    return asModelRow<CartJsonResponse>(result)
  }
  catch (error) {
    if (error instanceof Error)
      throw new TypeError(`Failed to update cart: ${error.message}`)

    throw error
  }
}

/**
 * Update multiple carts at once
 *
 * @param data Array of objects containing cart ID and update data
 * @returns Number of carts updated
 */
export async function bulkUpdate(data: CartUpdate[]): Promise<number> {
  if (!data.length)
    return 0

  let updatedCount = 0

  try {
    await db.transaction(async (trx) => {
      for (const cart of data) {
        const rawId = (cart as Record<string, unknown>).id
        if (typeof rawId !== 'number' && typeof rawId !== 'string')
          continue

        const cartId = typeof rawId === 'number' ? rawId : Number(rawId)
        if (!Number.isFinite(cartId))
          continue

        // MySQL counts rows CHANGED, so a cart re-saved with the values it
        // already holds went uncounted. `formatDate` has second precision, so
        // `updated_at` does not make it a change either (stacksjs/stacks#2639).
        const matched = await matchedRows(trx
          .updateTable('carts')
          .set({
            ...cart,
            updated_at: formatDate(new Date()),
          })
          .where('id', '=', cartId))

        if (matched.length > 0)
          updatedCount++
      }
    })

    return updatedCount
  }
  catch (error) {
    if (error instanceof Error)
      throw new TypeError(`Failed to update carts in bulk: ${error.message}`)

    throw error
  }
}
