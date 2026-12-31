import type { Manufacturer, ModelRow, UpdateModelData } from '@stacksjs/orm'
import { db } from '@stacksjs/database/runtime'
import { asModelRow } from '../../utils/model-row'
import { HttpError } from '@stacksjs/error-handling'
import { formatDate, isUniqueViolation } from '@stacksjs/orm'

type ManufacturerJsonResponse = ModelRow<typeof Manufacturer>
type ManufacturerUpdate = UpdateModelData<typeof Manufacturer>

/**
 * Update a manufacturer
 *
 * @param id The ID of the manufacturer to update
 * @param data The manufacturer data to update
 * @returns The updated manufacturer record
 */
export async function update(id: number, data: ManufacturerUpdate): Promise<ManufacturerJsonResponse | undefined> {
  try {
    if (!id)
      throw new Error('Manufacturer ID is required for update')

    const result = await db
      .updateTable('manufacturers')
      .set({
        ...data,
        updated_at: formatDate(new Date()),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst()

    if (!result)
      return undefined

    return asModelRow<ManufacturerJsonResponse>(result)
  }
  catch (error) {
    if (error instanceof HttpError)
      throw error
    // Cross-dialect duplicate detection (#1957).
    if (isUniqueViolation(error))
      throw new HttpError(409, 'A manufacturer with this name already exists')
    if (error instanceof Error)
      throw new Error(`Failed to update manufacturer: ${error.message}`)

    throw error
  }
}

/**
 * Toggle the featured status of a manufacturer
 *
 * @param id The ID of the manufacturer
 * @param featured The new featured status (or toggle if not provided)
 * @returns The updated manufacturer with the new featured status
 */
export async function updateFeaturedStatus(
  id: number,
  featured?: boolean,
): Promise<ManufacturerJsonResponse> {
  try {
    const result = await db
      .updateTable('manufacturers')
      .set({
        featured,
        updated_at: formatDate(new Date()),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst()

    if (!result)
      throw new Error('Failed to update manufacturer featured status')

    return asModelRow<ManufacturerJsonResponse>(result)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to update manufacturer featured status: ${error.message}`)
    }

    throw error
  }
}

/**
 * Update a manufacturer by UUID
 *
 * @param uuid The UUID of the manufacturer to update
 * @param data The updated manufacturer data
 * @returns The updated manufacturer record
 */
export async function updateByUuid(uuid: string, data: Omit<ManufacturerUpdate, 'id'>): Promise<ManufacturerJsonResponse> {
  try {
    const result = await db
      .updateTable('manufacturers')
      .set({
        ...data,
        updated_at: formatDate(new Date()),
      })
      .where('uuid', '=', uuid)
      .returningAll()
      .executeTakeFirst()

    if (!result)
      throw new Error('Failed to update manufacturer')

    return asModelRow<ManufacturerJsonResponse>(result)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to update manufacturer: ${error.message}`)
    }

    throw error
  }
}
