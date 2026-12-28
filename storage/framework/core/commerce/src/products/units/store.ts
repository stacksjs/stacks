import type { ModelRow, ProductUnit } from '@stacksjs/orm'
// Import dependencies
type ProductUnitJsonResponse = ModelRow<typeof ProductUnit>
import { randomUUIDv7 } from 'bun'
import { db } from '@stacksjs/database/runtime'
import { asModelRow } from '../../utils/model-row'
import type { ProductUnitWriteData } from './types'

/**
 * Create a new product unit
 *
 * @param data The product unit data to store
 * @returns The newly created product unit record
 */
export async function store(data: ProductUnitWriteData): Promise<ProductUnitJsonResponse> {
  try {
    return await db.transaction(async (trx) => {
      const unitData = {
        ...data,
        uuid: randomUUIDv7(),
      }

      const result = await trx
        .insertInto('product_units')
        .values(unitData)
        .returningAll()
        .executeTakeFirst()

      if (!result)
        throw new Error('Failed to create product unit')

      if (unitData.is_default && unitData.type) {
        await trx
          .updateTable('product_units')
          .set({ is_default: false })
          .where('type', '=', unitData.type)
          .where('id', '!=', result.id)
          .execute()
      }

      return asModelRow<ProductUnitJsonResponse>(result)
    })
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to create product unit: ${error.message}`)
    }

    throw error
  }
}

/**
 * Create multiple product units at once
 *
 * @param data Array of product unit data to store
 * @returns Number of product units created
 */
export async function bulkStore(data: ProductUnitWriteData[]): Promise<number> {
  if (!data.length)
    return 0

  let createdCount = 0

  try {
    for (const unit of data) {
      const unitData = {
        ...unit,
        uuid: randomUUIDv7(),
      }

      const result = await db
        .insertInto('product_units')
        .values(unitData)
        .returningAll()
        .executeTakeFirst()

      // If this unit is set as default, update all other units of the same type
      if (unitData.is_default && unitData.type && result) {
        await db
          .updateTable('product_units')
          .set({ is_default: false })
          .where('type', '=', unitData.type)
          .where('id', '!=', result.id)
          .execute()
      }

      createdCount++
    }

    return createdCount
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to create product units in bulk: ${error.message}`)
    }

    throw error
  }
}

/**
 * Format product unit options for dropdown menus or selectors
 *
 * @param type Optional filter by unit type
 * @returns Array of formatted unit options with id, name, and abbreviation
 */
export async function formatUnitOptions(
  type?: string,
): Promise<{ id: string, name: string, abbreviation: string, is_default: boolean | undefined }[] | []> {
  try {
    let query = db
      .selectFrom('product_units')
      .select(['id', 'name', 'abbreviation', 'is_default'])

    // Filter by type if provided
    if (type)
      query = query.where('type', '=', type)

    query = query.orderBy('name')

    // Convert db results to ensure id is string and handle potentially undefined is_default
    const results = await query.execute() as unknown as Array<{ id: unknown, name: string, abbreviation: string, is_default?: boolean | number | null }>
    return results.map(result => ({
      id: String(result.id), // Convert id to string
      name: result.name,
      abbreviation: result.abbreviation,
      is_default: result.is_default === undefined || result.is_default === null ? undefined : Boolean(result.is_default),
    }))
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to format unit options: ${error.message}`)
    }

    throw error
  }
}

/**
 * Get the default unit for a specific type
 *
 * @param type The unit type to get the default for
 * @returns The default unit or undefined if none found
 */
export async function getDefaultUnit(type: string): Promise<ProductUnitJsonResponse | undefined> {
  try {
    const defaultUnit = await db
      .selectFrom('product_units')
      .selectAll()
      .where('type', '=', type)
      .where('is_default', '=', true)
      .executeTakeFirst()

    return asModelRow<ProductUnitJsonResponse>(defaultUnit, true)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to get default unit: ${error.message}`)
    }

    throw error
  }
}
