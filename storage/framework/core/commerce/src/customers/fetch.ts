import type { Customer, ModelRow } from '@stacksjs/orm'

type CustomerJsonResponse = ModelRow<typeof Customer>
import { db } from '@stacksjs/database/runtime'
import { asModelRow, asModelRows } from '../utils/model-row'
import { pageOfRows } from '../utils/page'

/**
 * Fetch a customer by ID
 */
export async function fetchById(id: number): Promise<CustomerJsonResponse | undefined> {
  const row = await db
    .selectFrom('customers')
    .where('id', '=', id)
    .selectAll()
    .executeTakeFirst()

  return asModelRow<CustomerJsonResponse>(row, true)
}

/**
 * Fetch all customers
 */
export async function fetchAll(limit?: number, offset?: number): Promise<CustomerJsonResponse[]> {
  return asModelRows<CustomerJsonResponse>(await pageOfRows(db.selectFrom('customers').selectAll(), limit, offset).execute())
}
