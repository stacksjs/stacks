import type { Coupon, ModelRow } from '@stacksjs/orm'
import type { CouponCountStats, CouponRedemptionStats, CouponStats, CouponTimeStats } from '../types'
import { db, sql } from '@stacksjs/database/runtime'
import { asModelRow, asModelRows } from '../utils/model-row'
import { extractDate, formatDate } from '@stacksjs/orm'
import { camelCase } from '@stacksjs/strings'
import { pageOfRows } from '../utils/page'

type CouponJsonResponse = ModelRow<typeof Coupon>

/**
 * Process coupon data from the database.
 *
 * Rows arrive snake_case from the raw query builder while the model
 * (and `CouponJsonResponse`) declare camelCase, so every key is
 * normalized first - without this step the date/boolean coercions
 * below operated on camelCase keys that never existed on the row.
 * Also parses JSON strings for applicable_products and
 * applicable_categories.
 */
function processCouponData(coupon: CouponJsonResponse): CouponJsonResponse {
  // Create a normalized copy to avoid modifying the original object
  const processed = Object.fromEntries(
    Object.entries(coupon as Record<string, unknown>).map(([key, value]) => [camelCase(key), value]),
  ) as CouponJsonResponse

  if (processed.endDate) {
    processed.endDate = extractDate(new Date(processed.endDate))
  }

  if (processed.startDate) {
    processed.startDate = extractDate(new Date(processed.startDate))
  }

  // Convert isActive to boolean if needed
  if (processed.isActive !== undefined) {
    processed.isActive = Boolean(processed.isActive)
  }

  return processed
}

/**
 * Fetch all coupons from the database
 */
export async function fetchAll(limit?: number, offset?: number): Promise<CouponJsonResponse[]> {
  const coupons = await pageOfRows(db.selectFrom('coupons').selectAll(), limit, offset).execute()

  return asModelRows<CouponJsonResponse>(coupons).map(processCouponData)
}

/**
 * Fetch a coupon by ID
 */
export async function fetchById(id: number): Promise<CouponJsonResponse | undefined> {
  const coupon = await db
    .selectFrom('coupons')
    .where('id', '=', id)
    .selectAll()
    .executeTakeFirst()

  if (coupon) {
    return processCouponData(asModelRow<CouponJsonResponse>(coupon))
  }

  return undefined
}

/**
 * Fetch a coupon by code
 */
export async function fetchByCode(code: string): Promise<CouponJsonResponse | undefined> {
  const coupon = await db
    .selectFrom('coupons')
    .where('code', '=', code)
    .selectAll()
    .executeTakeFirst()

  if (coupon) {
    return processCouponData(asModelRow<CouponJsonResponse>(coupon))
  }

  return undefined
}

function activeCouponWindowSql(referenceDate: Date): ReturnType<typeof sql> {
  const nowSql = formatDate(referenceDate)
  const todayUtc = referenceDate.toISOString().slice(0, 10)
  return sql`(start_date IS NULL OR start_date <= ${sql.literal(nowSql)}) AND (end_date IS NULL OR end_date >= ${sql.literal(nowSql)} OR end_date = ${sql.literal(todayUtc)})`
}

/**
 * Fetch active coupons (is_active = true and within date range, including open-ended NULL bounds)
 */
export async function fetchActive(): Promise<CouponJsonResponse[]> {
  const coupons = await db
    .selectFrom('coupons')
    .where('is_active', '=', true)
    .whereRaw(activeCouponWindowSql(new Date()))
    .selectAll()
    .execute()

  return asModelRows<CouponJsonResponse>(coupons).map(processCouponData)
}

/**
 * Get coupon statistics
 */
export async function fetchStats(): Promise<CouponStats> {
  // Total coupons
  const totalCoupons = await db
    .selectFrom('coupons')
    .select(db.fn.count('id').as('count'))
    .executeTakeFirst() as { count: number } | undefined

  // Active coupons
  const activeCoupons = await db
    .selectFrom('coupons')
    .where('is_active', '=', true)
    .whereRaw(activeCouponWindowSql(new Date()))
    .select(db.fn.count('id').as('count'))
    .executeTakeFirst() as { count: number } | undefined

  // Coupons by discount type
  const couponsByType = await db
    .selectFrom('coupons')
    .select(['discount_type', db.fn.count('id').as('count')])
    .groupBy('discount_type')
    .execute() as { discount_type: string, count: number }[]

  // Most used coupons
  const mostUsedCoupons = await db
    .selectFrom('coupons')
    .select(['id', 'code', 'discount_type', 'discount_value', 'usage_count'])
    .orderBy('usage_count', 'desc')
    .limit(5)
    .execute() as { id: number, code: string, discount_type: string, discount_value: number, usage_count: number }[]

  // Upcoming coupons (active but not yet started)
  const upcomingCoupons = await db
    .selectFrom('coupons')
    .where('is_active', '=', true)
    .where('start_date', '>', formatDate(new Date()))
    .select(['id', 'code', 'discount_type', 'discount_value', 'start_date', 'end_date'])
    .orderBy('start_date', 'asc')
    .limit(5)
    .execute() as { id: number, code: string, discount_type: string, discount_value: number, start_date: string | Date, end_date: string | Date }[]

  return {
    total: Number(totalCoupons?.count || 0),
    active: Number(activeCoupons?.count || 0),
    by_type: couponsByType,
    most_used: mostUsedCoupons,
    upcoming: upcomingCoupons,
  }
}

/**
 * Get count of active and inactive coupons for different time periods
 */
export async function fetchCouponCounts(): Promise<CouponTimeStats> {
  const currentDate = new Date()

  // Calculate start dates for different periods
  const weekStart = new Date(currentDate)
  weekStart.setDate(currentDate.getDate() - 7)

  const monthStart = new Date(currentDate)
  monthStart.setMonth(currentDate.getMonth() - 1)

  const yearStart = new Date(currentDate)
  yearStart.setFullYear(currentDate.getFullYear() - 1)

  // All-time counts
  const allTimeCounts = await fetchCountsForPeriod(null, null, currentDate)

  // Week counts
  const weekCounts = await fetchCountsForPeriod(weekStart, null, currentDate)

  // Month counts
  const monthCounts = await fetchCountsForPeriod(monthStart, null, currentDate)

  // Year counts
  const yearCounts = await fetchCountsForPeriod(yearStart, null, currentDate)

  return {
    week: weekCounts,
    month: monthCounts,
    year: yearCounts,
    all_time: allTimeCounts,
  }
}

/**
 * Helper function to fetch coupon counts for a specific time period
 *
 * @param startDate - Start of the period (or null for all time)
 * @param endDate - End of the period (or null for current date)
 * @param currentDate - Current date for active/inactive calculation
 */
async function fetchCountsForPeriod(
  startDate: Date | null,
  endDate: Date | null,
  currentDate: Date,
): Promise<CouponCountStats> {
  let query = db.selectFrom('coupons')

  // Apply date filter if startDate is provided
  if (startDate) {
    query = query.where('created_at', '>=', formatDate(startDate))
  }

  // Apply end date filter if endDate is provided
  if (endDate) {
    query = query.where('created_at', '<=', formatDate(endDate))
  }

  // Get total count
  const totalResult = await query
    .select(db.fn.count('id').as('count'))
    .executeTakeFirst() as { count: number } | undefined

  // Get active count (is_active = true, open-ended or within date range)
  let activeQuery = db.selectFrom('coupons')

  if (startDate) {
    activeQuery = activeQuery.where('created_at', '>=', formatDate(startDate))
  }

  if (endDate) {
    activeQuery = activeQuery.where('created_at', '<=', formatDate(endDate))
  }

  activeQuery = activeQuery
    .where('is_active', '=', true)
    .whereRaw(activeCouponWindowSql(currentDate))

  const activeResult = await activeQuery
    .select(db.fn.count('id').as('count'))
    .executeTakeFirst() as { count: number } | undefined

  // Calculate counts
  const total = Number(totalResult?.count || 0)
  const active = Number(activeResult?.count || 0)
  const inactive = total - active

  return {
    total,
    active,
    inactive,
  }
}

/**
 * Get detailed breakdown of active/inactive coupons by discount type
 */
export async function fetchCouponCountsByType(): Promise<Record<string, CouponCountStats>> {
  const now = new Date()

  // Aggregate in two grouped SQL queries instead of N+1 queries per discount_type.
  const totalRows = await db
    .selectFrom('coupons')
    .select(['discount_type', db.fn.count('id').as('count')])
    .groupBy('discount_type')
    .execute() as Array<{ discount_type: string, count: number }>

  const activeRows = await db
    .selectFrom('coupons')
    .select(['discount_type', db.fn.count('id').as('count')])
    .where('is_active', '=', true)
    .whereRaw(activeCouponWindowSql(now))
    .groupBy('discount_type')
    .execute() as Array<{ discount_type: string, count: number }>

  const activeMap = new Map(activeRows.map(r => [r.discount_type, Number(r.count || 0)]))
  const result: Record<string, CouponCountStats> = {}

  for (const row of totalRows) {
    const total = Number(row.count || 0)
    const active = activeMap.get(row.discount_type) ?? 0
    result[row.discount_type] = {
      total,
      active,
      inactive: Math.max(0, total - active),
    }
  }

  return result
}

/**
 * Fetch coupon redemption statistics based on usage_count
 */
export async function fetchRedemptionStats(): Promise<CouponRedemptionStats> {
  // Total redemptions (sum of all usage_count)
  const totalResult = await db
    .selectFrom('coupons')
    .select(db.fn.sum('usage_count').as('total'))
    .executeTakeFirst() as { total: number } | undefined

  const currentDate = new Date()

  // Calculate start dates for different periods
  const weekStart = new Date(currentDate)
  weekStart.setDate(currentDate.getDate() - 7)

  const monthStart = new Date(currentDate)
  monthStart.setMonth(currentDate.getMonth() - 1)

  const yearStart = new Date(currentDate)
  yearStart.setFullYear(currentDate.getFullYear() - 1)

  // Weekly redemptions (for coupons updated in the last week)
  const weekResult = await db
    .selectFrom('coupons')
    .where('updated_at', '>=', weekStart.toISOString())
    .select(db.fn.sum('usage_count').as('total'))
    .executeTakeFirst() as { total: number } | undefined

  // Monthly redemptions
  const monthResult = await db
    .selectFrom('coupons')
    .where('updated_at', '>=', monthStart.toISOString())
    .select(db.fn.sum('usage_count').as('total'))
    .executeTakeFirst() as { total: number } | undefined

  // Yearly redemptions
  const yearResult = await db
    .selectFrom('coupons')
    .where('updated_at', '>=', yearStart.toISOString())
    .select(db.fn.sum('usage_count').as('total'))
    .executeTakeFirst() as { total: number } | undefined

  // Redemptions by discount type
  const byTypeResults = await db
    .selectFrom('coupons')
    .select(['discount_type', db.fn.sum('usage_count').as('total')])
    .groupBy('discount_type')
    .execute() as { discount_type: string, total: number }[]

  const byType: Record<string, number> = {}
  byTypeResults.forEach((item) => {
    byType[item.discount_type] = Number(item.total || 0)
  })

  return {
    total: Number(totalResult?.total || 0),
    week: Number(weekResult?.total || 0),
    month: Number(monthResult?.total || 0),
    year: Number(yearResult?.total || 0),
    by_type: byType,
  }
}

export interface TopRedeemedCoupon {
  id: number
  code: string
  discount_type: string
  discount_value: number
  usage_count: number
  start_date: string | Date | null
  end_date: string | Date | null
}

export interface CouponRedemptionTrendPoint {
  date: string
  count: number
}

/**
 * Get top redeemed coupons
 */
export async function fetchTopRedeemedCoupons(limit: number = 5): Promise<TopRedeemedCoupon[]> {
  return await db
    .selectFrom('coupons')
    .select([
      'id',
      'code',
      'discount_type',
      'discount_value',
      'usage_count',
      'start_date',
      'end_date',
    ])
    .where('usage_count', '>', 0)
    .orderBy('usage_count', 'desc')
    .limit(limit)
    .execute() as TopRedeemedCoupon[]
}

/**
 * Get redemption trend data in a simplified manner
 */
export async function fetchRedemptionTrend(days: number = 30): Promise<CouponRedemptionTrendPoint[]> {
  const endDate = formatDate(new Date())
  const startDate = new Date()
  startDate.setDate(startDate.getDate() - days)

  // Get coupons updated in the specified timeframe
  const coupons = await db
    .selectFrom('coupons')
    .select(['id', 'code', 'updated_at', 'usage_count'])
    .where('updated_at', '>=', formatDate(startDate))
    .where('updated_at', '<=', endDate)
    .where('usage_count', '>', 0)
    .orderBy('updated_at', 'desc')
    .execute()

  // Group by date (YYYY-MM-DD), handling both ISO 'T' and SQL space separators
  const trendData: Record<string, number> = {}

  coupons.forEach((coupon) => {
    const raw = coupon.updated_at ? String(coupon.updated_at) : ''
    const dateString = raw ? (raw.split(/[T ]/)[0] ?? 'unknown-date') : 'unknown-date'

    if (!trendData[dateString]) {
      trendData[dateString] = 0
    }

    trendData[dateString] += Number(coupon?.usage_count || 0)
  })

  // Convert to array format
  return Object.entries(trendData).map(([date, count]) => ({
    date,
    count,
  }))
}

/**
 * Get conversion rate (number of redemptions / number of active coupons)
 */
export async function fetchConversionRate(): Promise<{
  rate: number
  total_active: number
  total_redeemed: number
}> {
  // Get count of active coupons
  const activeResult = await db
    .selectFrom('coupons')
    .where('is_active', '=', true)
    .whereRaw(activeCouponWindowSql(new Date()))
    .select(db.fn.count('id').as('count'))
    .executeTakeFirst() as { count: number } | undefined

  // Get count of coupons with usage > 0
  const redeemedResult = await db
    .selectFrom('coupons')
    .where('usage_count', '>', 0)
    .select(db.fn.count('id').as('count'))
    .executeTakeFirst() as { count: number } | undefined

  const totalActive = Number(activeResult?.count || 0)
  const totalRedeemed = Number(redeemedResult?.count || 0)

  // Calculate rate (avoid division by zero)
  const rate = totalActive > 0 ? (totalRedeemed / totalActive) * 100 : 0

  return {
    rate,
    total_active: totalActive,
    total_redeemed: totalRedeemed,
  }
}

/**
 * Calculate the month-over-month change in active coupons
 */
export async function getActiveCouponsMoMChange(): Promise<{
  current_month: number
  previous_month: number
  difference: number
  percentage_change: number
}> {
  const today = new Date()

  // Current month (start of current month to today)
  const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1)

  // Previous month
  const previousMonthStart = new Date(today.getFullYear(), today.getMonth() - 1, 1)
  const previousMonthEnd = new Date(today.getFullYear(), today.getMonth(), 0, 23, 59, 59)

  const todaySql = formatDate(today)
  const curStartSql = formatDate(currentMonthStart)
  const prevEndSql = formatDate(previousMonthEnd)
  const prevStartSql = formatDate(previousMonthStart)

  // Get active coupons for current month (including open-ended NULL bounds)
  const currentMonthActive = await db
    .selectFrom('coupons')
    .select(db.fn.count('id').as('count'))
    .where('is_active', '=', true)
    .whereRaw(sql`(start_date IS NULL OR start_date <= ${sql.literal(todaySql)}) AND (end_date IS NULL OR end_date >= ${sql.literal(curStartSql)})`)
    .executeTakeFirst() as { count: number } | undefined

  // Get active coupons for previous month
  const previousMonthActive = await db
    .selectFrom('coupons')
    .select(db.fn.count('id').as('count'))
    .where('is_active', '=', true)
    .whereRaw(sql`(start_date IS NULL OR start_date <= ${sql.literal(prevEndSql)}) AND (end_date IS NULL OR end_date >= ${sql.literal(prevStartSql)})`)
    .executeTakeFirst() as { count: number } | undefined

  const currentCount = Number(currentMonthActive?.count || 0)
  const previousCount = Number(previousMonthActive?.count || 0)
  const difference = currentCount - previousCount

  // Calculate percentage change, handling division by zero
  const percentageChange = previousCount !== 0
    ? (difference / previousCount) * 100
    : (currentCount > 0 ? 100 : 0) // If previous month was 0, and current is > 0, that's a 100% increase

  return {
    current_month: currentCount,
    previous_month: previousCount,
    difference,
    percentage_change: percentageChange,
  }
}
