import type { ModelRow, Review } from '@stacksjs/orm'

type ReviewJsonResponse = ModelRow<typeof Review>
import { db } from '@stacksjs/database/runtime'
import { asModelRow, asModelRows } from '../../utils/model-row'
import { pageOfRows } from '../../utils/page'

/**
 * Fetch a product review by ID
 */
export async function fetchById(id: number): Promise<ReviewJsonResponse | undefined> {
  return asModelRow<ReviewJsonResponse>(await db
    .selectFrom('reviews')
    .where('id', '=', id)
    .selectAll()
    .executeTakeFirst(), true)
}

/**
 * Fetch all product reviews
 */
export async function fetchAll(limit?: number, offset?: number): Promise<ReviewJsonResponse[]> {
  return asModelRows<ReviewJsonResponse>(await pageOfRows(db.selectFrom('reviews').selectAll(), limit, offset).execute())
}

/**
 * Fetch reviews for a specific product
 */
export async function fetchByProductId(productId: number): Promise<ReviewJsonResponse[]> {
  return asModelRows<ReviewJsonResponse>(await db
    .selectFrom('reviews')
    .where('product_id', '=', productId)
    .selectAll()
    .execute())
}

/**
 * Fetch reviews by user ID
 */
export async function fetchByUserId(userId: number): Promise<ReviewJsonResponse[]> {
  return asModelRows<ReviewJsonResponse>(await db
    .selectFrom('reviews')
    .where('customer_id', '=', userId)
    .selectAll()
    .execute())
}

/**
 * Fetch approved reviews for a product
 */
export async function fetchApprovedByProductId(productId: number): Promise<ReviewJsonResponse[]> {
  return asModelRows<ReviewJsonResponse>(await db
    .selectFrom('reviews')
    .where('product_id', '=', productId)
    .where('is_approved', '=', true)
    .selectAll()
    .execute())
}

export async function fetchMostHelpfulByProductId(productId: number): Promise<ReviewJsonResponse[]> {
  return asModelRows<ReviewJsonResponse>(await db
    .selectFrom('reviews')
    .where('product_id', '=', productId)
    .orderBy('helpful_votes', 'desc')
    .selectAll()
    .execute())
}
