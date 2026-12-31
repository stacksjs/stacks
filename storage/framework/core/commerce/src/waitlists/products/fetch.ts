import type { ModelRow, WaitlistProduct } from '@stacksjs/orm'
import { db } from '@stacksjs/database/runtime'
import { asModelRow, asModelRows } from '../../utils/model-row'
import { formatDate } from '@stacksjs/orm'
import { utcDayKey } from '../time-buckets'
import { pageOfRows } from '../../utils/page'

type WaitlistProductJsonResponse = ModelRow<typeof WaitlistProduct>

/**
 * Fetch a waitlist product by ID
 */
export async function fetchById(id: number): Promise<WaitlistProductJsonResponse | undefined> {
  const row = await db
    .selectFrom('waitlist_products')
    .where('id', '=', id)
    .selectAll()
    .executeTakeFirst()

  return asModelRow<WaitlistProductJsonResponse>(row, true)
}

/**
 * Fetch all waitlist products
 */
export async function fetchAll(limit?: number, offset?: number): Promise<WaitlistProductJsonResponse[]> {
  return asModelRows<WaitlistProductJsonResponse>(await pageOfRows(db.selectFrom('waitlist_products').selectAll(), limit, offset).execute())
}

/**
 * Fetch the count of waitlist products grouped by source
 * @param startDate Optional start date to filter by
 * @param endDate Optional end date to filter by
 * @returns An object containing the count for each source
 */
export async function fetchCountBySource(
  startDate?: Date,
  _endDate?: Date,
): Promise<Record<string, number>> {
  let query = db
    .selectFrom('waitlist_products')
    .select(['source', db.fn.count('id').as('count')])
    .groupBy('source')

  if (startDate && _endDate) {
    const startDateStr = formatDate(startDate)
    const endDateStr = formatDate(_endDate)
    query = query
      .where('created_at', '>=', startDateStr)
      .where('created_at', '<=', endDateStr)
  }

  const results = await query.execute() as Array<{ source: string, count: number }>

  return results.reduce<Record<string, number>>((acc, { source, count }) => {
    acc[source] = count
    return acc
  }, {})
}

/**
 * Fetch the count of waitlist products for a specific date
 * @param date The date to count entries for (defaults to today)
 * @returns The count of entries for the specified date
 */
export async function fetchCountByDate(date: Date = new Date()): Promise<number> {
  const startOfDay = new Date(date)
  startOfDay.setHours(0, 0, 0, 0)

  const endOfDay = new Date(date)
  endOfDay.setHours(23, 59, 59, 999)

  const startDateStr = formatDate(startOfDay)
  const endDateStr = formatDate(endOfDay)

  const result = await db
    .selectFrom('waitlist_products')
    .select(db.fn.count('id').as('count'))
    .where('created_at', '>=', startDateStr)
    .where('created_at', '<=', endDateStr)
    .executeTakeFirst() as { count: number } | undefined

  return Number(result?.count ?? 0)
}

/**
 * Fetch the count of waitlist products with a specific quantity
 * @param quantity The quantity to count orders for
 * @returns The count of orders with the specified quantity
 */
export async function fetchCountByQuantity(quantity: number): Promise<number> {
  const result = await db
    .selectFrom('waitlist_products')
    .select(db.fn.count('id').as('count'))
    .where('quantity', '=', quantity)
    .executeTakeFirst() as { count: number } | undefined

  return Number(result?.count ?? 0)
}

/**
 * Fetch the count of waitlist products grouped by quantity
 * @param startDate Optional start date to filter by
 * @param endDate Optional end date to filter by
 * @returns An object containing the count for each quantity
 */
export async function fetchCountByAllQuantities(
  startDate?: Date,
  _endDate?: Date,
): Promise<Record<number, number>> {
  let query = db
    .selectFrom('waitlist_products')
    .select(['quantity', db.fn.count('id').as('count')])
    .groupBy('quantity')

  if (startDate && _endDate) {
    const startDateStr = formatDate(startDate)
    const endDateStr = formatDate(_endDate)
    query = query
      .where('created_at', '>=', startDateStr)
      .where('created_at', '<=', endDateStr)
  }

  const results = await query.execute() as Array<{ quantity: number, count: number }>

  return results.reduce<Record<number, number>>((acc, { quantity, count }) => {
    acc[quantity] = count
    return acc
  }, {})
}

/**
 * Fetch waitlist products between two dates
 * @param startDate The start date of the range
 * @param endDate The end date of the range
 * @returns Array of waitlist products within the date range
 */
export async function fetchBetweenDates(
  startDate: Date,
  endDate: Date,
): Promise<WaitlistProductJsonResponse[]> {
  const startDateStr = formatDate(startDate)
  const endDateStr = formatDate(endDate)

  const rows = await db
    .selectFrom('waitlist_products')
    .selectAll()
    .where('created_at', '>=', startDateStr)
    .where('created_at', '<=', endDateStr)
    .execute()

  return asModelRows<WaitlistProductJsonResponse>(rows)
}

/**
 * Fetch waitlist products that were notified between two dates
 * @param startDate The start date of the range
 * @param endDate The end date of the range
 * @returns Array of waitlist products that were notified within the date range
 */
export async function fetchNotifiedBetweenDates(
  startDate: Date,
  endDate: Date,
): Promise<WaitlistProductJsonResponse[]> {
  const startDateStr = formatDate(startDate)
  const endDateStr = formatDate(endDate)

  const rows = await db
    .selectFrom('waitlist_products')
    .selectAll()
    .where('notified_at', '>=', startDateStr)
    .where('notified_at', '<=', endDateStr)
    .whereNotNull('notified_at')
    .execute()

  return asModelRows<WaitlistProductJsonResponse>(rows)
}

/**
 * Fetch waitlist products that were purchased between two dates
 * @param startDate The start date of the range
 * @param endDate The end date of the range
 * @returns Array of waitlist products that were purchased within the date range
 */
export async function fetchPurchasedBetweenDates(
  startDate: Date,
  endDate: Date,
): Promise<WaitlistProductJsonResponse[]> {
  const startDateStr = formatDate(startDate)
  const endDateStr = formatDate(endDate)

  const rows = await db
    .selectFrom('waitlist_products')
    .selectAll()
    .where('purchased_at', '>=', startDateStr)
    .where('purchased_at', '<=', endDateStr)
    .whereNotNull('purchased_at')
    .execute()

  return asModelRows<WaitlistProductJsonResponse>(rows)
}

/**
 * Fetch waitlist products that were cancelled between two dates
 * @param startDate The start date of the range
 * @param endDate The end date of the range
 * @returns Array of waitlist products that were cancelled within the date range
 */
export async function fetchCancelledBetweenDates(
  startDate: Date,
  endDate: Date,
): Promise<WaitlistProductJsonResponse[]> {
  const startDateStr = formatDate(startDate)
  const endDateStr = formatDate(endDate)

  const rows = await db
    .selectFrom('waitlist_products')
    .selectAll()
    .where('cancelled_at', '>=', startDateStr)
    .where('cancelled_at', '<=', endDateStr)
    .whereNotNull('cancelled_at')
    .execute()

  return asModelRows<WaitlistProductJsonResponse>(rows)
}

/**
 * Fetch all waitlist products with waiting status
 * @returns Array of waitlist products with waiting status
 */
export async function fetchWaiting(): Promise<WaitlistProductJsonResponse[]> {
  const rows = await db
    .selectFrom('waitlist_products')
    .selectAll()
    .where('status', '=', 'waiting')
    .execute()

  return asModelRows<WaitlistProductJsonResponse>(rows)
}

/**
 * Fetch the count of waitlist products by status
 * @param status The status to filter by
 * @param startDate Optional start date to filter by
 * @param endDate Optional end date to filter by
 * @returns The count of waitlist products with the specified status
 */
export async function fetchCountByStatus(
  status: 'waiting' | 'purchased' | 'notified' | 'cancelled',
  startDate?: Date,
  _endDate?: Date,
): Promise<number> {
  let query = db
    .selectFrom('waitlist_products')
    .select(db.fn.count('id').as('count'))
    .where('status', '=', status)

  if (startDate && _endDate) {
    const startDateStr = formatDate(startDate)
    const endDateStr = formatDate(_endDate)
    query = query
      .where('created_at', '>=', startDateStr)
      .where('created_at', '<=', endDateStr)
  }

  const result = await query.executeTakeFirst()
  return Number(result?.count ?? 0)
}

/**
 * Fetch conversion rates for waitlist products
 * @param startDate Optional start date to filter by
 * @param endDate Optional end date to filter by
 * @returns Object containing total conversion rate and breakdown by status
 */
export async function fetchConversionRates(
  _startDate?: Date,
  _endDate?: Date,
): Promise<{
    totalConversionRate: number
    statusBreakdown: Record<string, { count: number, percentage: number }>
  }> {
  let query = db
    .selectFrom('waitlist_products')
    .select(['status', db.fn.count('id').as('count')])
    .groupBy('status')

  if (_startDate && _endDate) {
    const startDateStr = formatDate(_startDate)
    const endDateStr = formatDate(_endDate)
    query = query
      .where('created_at', '>=', startDateStr)
      .where('created_at', '<=', endDateStr)
  }

  const results = await query.execute() as Array<{ status: string, count: number | string }>

  // Calculate total count and purchased count
  const totalCount = results.reduce((sum, { count }) => sum + Number(count), 0)
  // Coerced: `count` is a SQL aggregate, which the drivers type loosely - a
  // string for some, a number for others - and it is divided by below.
  const purchasedCount = Number(results.find(r => r.status === 'purchased')?.count ?? 0)

  // Calculate conversion rate
  const totalConversionRate = totalCount > 0 ? (purchasedCount / totalCount) * 100 : 0

  // Create status breakdown with percentages
  const statusBreakdown = results.reduce<Record<string, { count: number, percentage: number }>>((acc, { status, count }) => {
    acc[status] = {
      count: Number(count),
      percentage: totalCount > 0 ? (Number(count) / totalCount) * 100 : 0,
    }
    return acc
  }, {})

  return {
    totalConversionRate,
    statusBreakdown,
  }
}

/**
 * Fetch the count of waitlist products between two dates
 * @param startDate The start date of the range
 * @param endDate The end date of the range
 * @returns The count of waitlist products within the date range
 */
export async function fetchCountBetweenDates(
  startDate: Date,
  endDate: Date,
): Promise<number> {
  const startDateStr = formatDate(startDate)
  const endDateStr = formatDate(endDate)

  const result = await db
    .selectFrom('waitlist_products')
    .select(db.fn.count('id').as('count'))
    .where('created_at', '>=', startDateStr)
    .where('created_at', '<=', endDateStr)
    .executeTakeFirst() as { count: number } | undefined

  return Number(result?.count ?? 0)
}

/**
 * Fetch the count of waitlist products grouped by date
 * @param startDate Optional start date to filter by
 * @param endDate Optional end date to filter by
 * @returns An array of objects containing date and count
 */
export async function fetchCountByDateGrouped(
  startDate?: Date,
  _endDate?: Date,
): Promise<{ date: string, count: number }[]> {
  let query = db
    .selectFrom('waitlist_products')
    .select(['created_at'])

  if (startDate && _endDate) {
    const startDateStr = formatDate(startDate)
    const endDateStr = formatDate(_endDate)
    query = query
      .where('created_at', '>=', startDateStr)
      .where('created_at', '<=', endDateStr)
  }

  const results = await query.execute()

  // Group by date and count
  const dateCounts = results.reduce<Record<string, number>>((acc, { created_at }) => {
    const date = utcDayKey(created_at) ?? 'unknown'
    acc[date] = (acc[date] || 0) + 1
    return acc
  }, {})

  // Convert to array and sort by date
  return Object.entries(dateCounts)
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => a.date.localeCompare(b.date))
}
