import type { ModelRow, WaitlistProduct } from '@stacksjs/orm'

type WaitlistProductJsonResponse = ModelRow<typeof WaitlistProduct>
import { db } from '@stacksjs/database/runtime'
import { asModelRow } from '../../utils/model-row'
import { mutationCount } from '../../utils/mutation-count'

/**
 * Delete a waitlist product entry by ID
 *
 * @param id The ID of the waitlist product to delete
 * @returns The deleted waitlist product record
 */
export async function destroy(id: number): Promise<WaitlistProductJsonResponse | undefined> {
  try {
    // First get the waitlist product to return it after deletion
    const waitlistProduct = await db
      .selectFrom('waitlist_products')
      .where('id', '=', id)
      .selectAll()
      .executeTakeFirst()

    if (!waitlistProduct)
      return undefined

    // Delete the waitlist product
    await db
      .deleteFrom('waitlist_products')
      .where('id', '=', id)
      .execute()

    return asModelRow<WaitlistProductJsonResponse>(waitlistProduct)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to delete waitlist product: ${error.message}`)
    }

    throw error
  }
}

/**
 * Delete multiple waitlist product entries by their IDs
 *
 * @param ids Array of waitlist product IDs to delete
 * @returns Number of waitlist products deleted
 */
export async function bulkDestroy(ids: number[]): Promise<number> {
  if (!ids.length)
    return 0

  try {
    const result = await db
      .deleteFrom('waitlist_products')
      .where('id', 'in', ids)
      .executeTakeFirst()

    return mutationCount(result)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to delete waitlist products in bulk: ${error.message}`)
    }

    throw error
  }
}
