import type { ModelRow, ProductUnit } from '@stacksjs/orm'

type ProductUnitJsonResponse = ModelRow<typeof ProductUnit>
import { db } from '@stacksjs/database/runtime'
import { asModelRow, asModelRows } from '../../utils/model-row'
import { pageOfRows } from '../../utils/page'

/**
 * Fetch a product unit by ID
 */
export async function fetchById(id: number): Promise<ProductUnitJsonResponse | undefined> {
  const row = await db
    .selectFrom('product_units')
    .where('id', '=', id)
    .selectAll()
    .executeTakeFirst()

  return asModelRow<ProductUnitJsonResponse>(row, true)
}

/**
 * Fetch all product units
 */
export async function fetchAll(limit?: number, offset?: number): Promise<ProductUnitJsonResponse[]> {
  return asModelRows<ProductUnitJsonResponse>(await pageOfRows(db.selectFrom('product_units').selectAll(), limit, offset).execute())
}
