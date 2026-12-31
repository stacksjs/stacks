import type { ModelRow, ShippingMethod, UpdateModelData } from '@stacksjs/orm'
import { db } from '@stacksjs/database/runtime'
import { asModelRow } from '../../utils/model-row'
import { formatDate } from '@stacksjs/orm'
import { shippingMethodWriteData } from '../write-data'

type ShippingMethodJsonResponse = ModelRow<typeof ShippingMethod>
type ShippingMethodUpdate = UpdateModelData<typeof ShippingMethod>

/**
 * Update a shipping method
 *
 * @param id The ID of the shipping method
 * @param data The shipping method data to update
 * @returns The updated shipping method record
 */
export async function update(id: number, data: ShippingMethodUpdate): Promise<ShippingMethodJsonResponse | undefined> {
  try {
    if (!id)
      throw new Error('Shipping method ID is required for update')

    const result = await db
      .updateTable('shipping_methods')
      .set({
        ...shippingMethodWriteData(data as Record<string, unknown>),
        updated_at: formatDate(new Date()),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst()

    if (!result)
      return undefined

    return asModelRow<ShippingMethodJsonResponse>(result)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to update shipping method: ${error.message}`)
    }

    throw error
  }
}

/**
 * Update a shipping method's status
 *
 * @param id The ID of the shipping method
 * @param status The new status
 * @returns The updated shipping method with the new status
 */
export async function updateStatus(
  id: number,
  status: string | string[],
): Promise<ShippingMethodJsonResponse> {
  try {
    const result = await db
      .updateTable('shipping_methods')
      .set({
        status: status as never,
        updated_at: formatDate(new Date()),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst()

    if (!result)
      throw new Error('Failed to update shipping method status')

    return asModelRow<ShippingMethodJsonResponse>(result)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to update shipping method status: ${error.message}`)
    }

    throw error
  }
}

/**
 * Update pricing information for a shipping method
 *
 * @param id The ID of the shipping method
 * @param base_rate Optional updated base rate
 * @param free_shipping Optional updated free shipping threshold
 * @returns The updated shipping method
 */
export async function updatePricing(
  id: number,
  base_rate?: number,
  free_shipping?: number,
): Promise<ShippingMethodJsonResponse> {
  try {
    const updateData: {
      updated_at: string
      base_rate?: number
      free_shipping?: number
    } = {
      updated_at: formatDate(new Date()),
    }

    if (base_rate !== undefined)
      updateData.base_rate = base_rate
    if (free_shipping !== undefined)
      updateData.free_shipping = free_shipping

    const result = await db
      .updateTable('shipping_methods')
      .set(updateData)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst()

    if (!result)
      throw new Error('Failed to update pricing information')

    return asModelRow<ShippingMethodJsonResponse>(result)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to update pricing information: ${error.message}`)
    }

    throw error
  }
}
