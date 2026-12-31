import type { Manufacturer, ModelRow, NewModelData } from '@stacksjs/orm'

type ManufacturerJsonResponse = ModelRow<typeof Manufacturer>
type NewManufacturer = NewModelData<typeof Manufacturer>
import { randomUUIDv7 } from 'bun'
import { db } from '@stacksjs/database/runtime'
import { asModelRow } from '../../utils/model-row'
import { HttpError } from '@stacksjs/error-handling'
import { isUniqueViolation } from '@stacksjs/orm'

/**
 * Create a new product manufacturer
 *
 * @param data The manufacturer data to store
 * @returns The newly created manufacturer record
 */
export async function store(data: NewManufacturer): Promise<ManufacturerJsonResponse> {
  try {
    const manufacturerData = {
      ...data,
      uuid: randomUUIDv7(),
      featured: data.featured ?? false,
    }

    const result = await db
      .insertInto('manufacturers')
      .values(manufacturerData)
      .returningAll()
      .executeTakeFirst()

    if (!result)
      throw new Error('Failed to create manufacturer')

    return asModelRow<ManufacturerJsonResponse>(result)
  }
  catch (error) {
    if (error instanceof HttpError)
      throw error
    // Cross-dialect duplicate detection (#1957).
    if (isUniqueViolation(error))
      throw new HttpError(409, 'A manufacturer with this name already exists')
    if (error instanceof Error)
      throw new Error(`Failed to create manufacturer: ${error.message}`)

    throw error
  }
}

/**
 * Create multiple manufacturers at once
 *
 * @param data Array of manufacturer data to store
 * @returns Number of manufacturers created
 */
export async function bulkStore(data: NewManufacturer[]): Promise<number> {
  if (!data.length)
    return 0

  let createdCount = 0

  try {
    for (const manufacturer of data) {
      const manufacturerData = {
        ...manufacturer,
        uuid: randomUUIDv7(),
        featured: manufacturer.featured ?? false,
      }

      await db
        .insertInto('manufacturers')
        .values(manufacturerData)
        .execute()

      createdCount++
    }

    return createdCount
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to create manufacturers in bulk: ${error.message}`)
    }

    throw error
  }
}
