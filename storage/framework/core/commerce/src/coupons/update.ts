import type { Coupon, ModelRow, UpdateModelData } from '@stacksjs/orm'
import type { CommerceDb } from '../utils/db'
import { db, getDatabaseDialect, mutationCount, sqlHelpers } from '@stacksjs/database/runtime'
import { HttpError } from '@stacksjs/error-handling'
import { formatDate, isUniqueViolation } from '@stacksjs/orm'

type CouponJsonResponse = ModelRow<typeof Coupon>
type CouponUpdate = UpdateModelData<typeof Coupon>
import { asModelRow } from '../utils/model-row'
import { fetchById } from './fetch'

/**
 * Discriminated result for `redeem` — `ok: true` on a successful
 * atomic redemption (the row's `usage_count` was bumped and the
 * limit wasn't already hit); `ok: false` with a `reason` when the
 * redemption failed (out of uses, expired, inactive, missing).
 * Callers branch on `reason` to surface a useful error to the user.
 */
export type CouponRedemptionResult =
  | { ok: true, coupon: CouponJsonResponse }
  | { ok: false, reason: 'not-found' | 'inactive' | 'expired' | 'limit-reached' }

/**
 * Update a coupon by ID
 *
 * @param id The ID of the coupon to update
 * @param data The updated coupon data
 * @returns The updated coupon record
 */
export async function update(id: number, data: Omit<CouponUpdate, 'id'>): Promise<CouponJsonResponse | undefined> {
  // Check if coupon exists
  const existingCoupon = await fetchById(id)
  if (!existingCoupon)
    return undefined

  try {
    // Update the coupon
    await db
      .updateTable('coupons')
      .set({
        ...data,
        updated_at: formatDate(new Date()),
      })
      .where('id', '=', id)
      .execute()

    // Fetch and return the updated coupon. `fetchById` already runs
    // `processCouponData`, which coerces `isActive` to a real boolean.
    return await fetchById(id)
  }
  catch (error) {
    if (error instanceof HttpError)
      throw error
    // Cross-dialect duplicate detection (#1957).
    if (isUniqueViolation(error))
      throw new HttpError(409, 'A coupon with this code already exists')
    if (error instanceof Error)
      throw new Error(`Failed to update coupon: ${error.message}`)

    throw error
  }
}

/**
 * Atomically redeem a coupon (stacksjs/stacks#1879 Co-5).
 *
 * Pre-fix: callers fetched the coupon, checked `usage_count <
 * usage_limit`, then bumped `usage_count` via `update()`. Two concurrent
 * redemption requests against a coupon with `usage_limit=1` both saw
 * `usage_count=0`, both incremented, both succeeded. The coupon
 * was redeemed twice — direct revenue loss equal to `discount_value`
 * times the over-redemption count.
 *
 * Post-fix: single conditional UPDATE that bumps `usage_count` and
 * enforces `usage_limit` / `is_active` / expiry in the WHERE clause.
 * The database guarantees only one writer wins the race. Returns a
 * discriminated result so callers can surface a useful reason
 * ("limit reached" vs "expired" vs "inactive") instead of a generic
 * failure.
 *
 * @example
 * ```ts
 * const result = await redeem(couponId)
 * if (!result.ok) {
 *   throw new HttpError(400, `Coupon cannot be redeemed: ${result.reason}`)
 * }
 * // Use result.coupon — it reflects the post-redemption state.
 * ```
 */
export async function redeem(id: number, conn: CommerceDb = db): Promise<CouponRedemptionResult> {
  const dialectName = getDatabaseDialect()
  const dialect = sqlHelpers(dialectName)
  const p = dialect.param
  const nowDate = new Date()
  const now = formatDate(nowDate)
  const todayUtc = nowDate.toISOString().slice(0, 10)
  const compareDate = dialectName === 'postgres' ? todayUtc : now
  const statement = await conn.unsafe(
    `UPDATE coupons
    SET usage_count = COALESCE(usage_count, 0) + 1, updated_at = ${p(1)}
    WHERE id = ${p(2)}
      AND (usage_limit IS NULL OR COALESCE(usage_count, 0) < usage_limit)
      AND is_active = ${dialect.boolTrue}
      AND (start_date IS NULL OR start_date <= ${p(3)})
      AND (end_date IS NULL OR end_date >= ${p(4)} OR end_date = ${p(5)})`,
    [now, id, compareDate, compareDate, todayUtc],
  )

  if (mutationCount(statement) > 0) {
    const refreshed = conn === db
      ? await fetchById(id)
      : asModelRow<CouponJsonResponse>(await conn.selectFrom('coupons').where('id', '=', id).selectAll().executeTakeFirst(), true)
    if (refreshed)
      return { ok: true, coupon: refreshed }

    return { ok: false, reason: 'not-found' }
  }

  // UPDATE matched zero rows — figure out which precondition failed.
  const existing = conn === db
    ? await fetchById(id)
    : await conn.selectFrom('coupons').where('id', '=', id).selectAll().executeTakeFirst() as Record<string, unknown> | undefined
  if (!existing) return { ok: false, reason: 'not-found' }

  const isActive = 'isActive' in existing
    ? Boolean(existing.isActive)
    : Boolean(existing.is_active === true || existing.is_active === 1 || existing.is_active === '1')
  if (!isActive) return { ok: false, reason: 'inactive' }

  const startDate = ('startDate' in existing ? existing.startDate : existing.start_date) as string | null | undefined
  const endDate = ('endDate' in existing ? existing.endDate : existing.end_date) as string | null | undefined
  const startOk = !startDate || startDate <= now
  const endOk = !endDate || endDate >= now
  if (!startOk || !endOk) return { ok: false, reason: 'expired' }
  // Fell through every other check → limit must have been reached.
  return { ok: false, reason: 'limit-reached' }
}
