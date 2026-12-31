import type { ModelRow, ProductVariant } from '@stacksjs/orm'

type ProductVariantJsonResponse = ModelRow<typeof ProductVariant>
import { db } from '@stacksjs/database/runtime'
import { asModelRow, asModelRows } from '../../utils/model-row'
import { pageOfRows } from '../../utils/page'

/**
 * Fetch a product variant by ID
 */
export async function fetchById(id: number): Promise<ProductVariantJsonResponse | undefined> {
  const row = await db
    .selectFrom('product_variants')
    .where('id', '=', id)
    .selectAll()
    .executeTakeFirst()

  return asModelRow<ProductVariantJsonResponse>(row, true)
}

/**
 * Fetch all product variants
 */
export async function fetchAll(limit?: number, offset?: number): Promise<ProductVariantJsonResponse[]> {
  return asModelRows<ProductVariantJsonResponse>(await pageOfRows(db.selectFrom('product_variants').selectAll(), limit, offset).execute())
}
