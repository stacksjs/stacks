import type { ModelRow, Order } from '@stacksjs/orm'
type OrderJsonResponse = ModelRow<typeof Order>
import type {
  OrderStats,
  OrderTypeCount,
  StatusCount,
} from '../types'
import { db } from '@stacksjs/database/runtime'
import { formatDate } from '@stacksjs/orm'
import { asModelRow, asModelRows } from '../utils/model-row'

const EXCLUDED_REVENUE_STATUSES = ['CANCELLED', 'CANCELED', 'FAILED', 'REFUNDED']

async function attachOrderItems(orderRows: OrderJsonResponse[]): Promise<OrderJsonResponse[]> {
  if (orderRows.length === 0)
    return []
  const orderIds = [...new Set(orderRows.map(o => o.id).filter(id => id !== null && id !== undefined))]
  if (orderIds.length === 0)
    return orderRows.map(o => ({ ...o, items: [] }))

  const allItems = await db
    .selectFrom('order_items')
    .where('order_id', 'in', orderIds)
    .selectAll()
    .execute() as Array<Record<string, unknown>>

  const itemsByOrderId = new Map<unknown, Array<Record<string, unknown>>>()
  for (const item of allItems) {
    const key = item.order_id
    const bucket = itemsByOrderId.get(key)
    if (bucket) bucket.push(item)
    else itemsByOrderId.set(key, [item])
  }

  return orderRows.map(order => ({
    ...order,
    items: itemsByOrderId.get(order.id) ?? [],
  }))
}

/**
 * Fetch orders from the database with their items (batched in 2 queries instead of N+1).
 * @param limit Optional limit on number of orders to fetch
 * @param offset Optional row offset for pagination
 */
export async function fetchAll(limit?: number, offset?: number): Promise<OrderJsonResponse[]> {
  let query = db
    .selectFrom('orders')
    .selectAll()
    .orderBy('created_at', 'desc')

  if (limit !== undefined && limit > 0) {
    query = query.limit(limit)
  }
  if (offset !== undefined && offset > 0) {
    query = query.offset(offset)
  }

  const orders = asModelRows<OrderJsonResponse>(await query.execute())
  return await attachOrderItems(orders)
}

/**
 * Fetch the most recent orders
 * @param limit Number of recent orders to fetch (default: 10)
 */
export async function fetchRecent(limit: number = 10): Promise<OrderJsonResponse[]> {
  return fetchAll(limit)
}

/**
 * Fetch an order by ID
 */
export async function fetchById(id: number): Promise<OrderJsonResponse | undefined> {
  const order = await db
    .selectFrom('orders')
    .where('id', '=', id)
    .selectAll()
    .executeTakeFirst()

  return asModelRow<OrderJsonResponse>(order, true)
}

/**
 * Get order statistics
 */
export async function fetchStats(): Promise<OrderStats> {
  // Total orders
  const totalOrders = await db
    .selectFrom('orders')
    .select(db.fn.count('id').as('count'))
    .executeTakeFirst() as { count: number } | undefined

  // Orders by status
  const ordersByStatus = await db
    .selectFrom('orders')
    .select(['status', db.fn.count('id').as('count')])
    .groupBy('status')
    .execute() as unknown as StatusCount[]

  // Orders by type
  const ordersByType = await db
    .selectFrom('orders')
    .select(['order_type', db.fn.count('id').as('count')])
    .groupBy('order_type')
    .execute() as unknown as OrderTypeCount[]

  // Recent orders with their items (batched)
  const recentOrdersRaw = asModelRows<OrderJsonResponse>(await db
    .selectFrom('orders')
    .selectAll()
    .orderBy('created_at', 'desc')
    .limit(5)
    .execute())

  const recentOrders = await attachOrderItems(recentOrdersRaw)

  // Total revenue (excluding cancelled, failed, and refunded orders)
  const revenue = await db
    .selectFrom('orders')
    .select(db.fn.sum('total_amount').as('total'))
    .where('status', 'not in', EXCLUDED_REVENUE_STATUSES)
    .executeTakeFirst() as { total: number } | undefined

  return {
    total: Number(totalOrders?.count || 0),
    by_status: ordersByStatus,
    by_type: ordersByType,
    recent: recentOrders,
    revenue: Number(revenue?.total || 0),
  }
}

/**
 * Compare orders between different time periods
 * @param daysRange Number of days to look back (7, 30, 60, etc.)
 */
export async function compareOrdersByPeriod(_daysRange: number = 30): Promise<{
  current_period: number
  previous_period: number
  difference: number
  percentage_change: number
  days_range: number
}> {
  const today = new Date()

  // Current period (last N days)
  const currentPeriodStart = new Date(today)
  currentPeriodStart.setDate(today.getDate() - _daysRange)

  // Previous period immediately precedes currentPeriodStart with no 24h gap.
  const previousPeriodEnd = new Date(currentPeriodStart)
  const previousPeriodStart = new Date(previousPeriodEnd)
  previousPeriodStart.setDate(previousPeriodEnd.getDate() - _daysRange)

  // Get orders for current period
  const currentPeriodOrders = await db
    .selectFrom('orders')
    .select(db.fn.count('id').as('count'))
    .where('created_at', '>=', formatDate(currentPeriodStart))
    .where('created_at', '<=', formatDate(today))
    .executeTakeFirst() as { count: number } | undefined

  // Get orders for previous period
  const previousPeriodOrders = await db
    .selectFrom('orders')
    .select(db.fn.count('id').as('count'))
    .where('created_at', '>=', formatDate(previousPeriodStart))
    .where('created_at', '<', formatDate(previousPeriodEnd))
    .executeTakeFirst() as { count: number } | undefined

  const currentCount = Number(currentPeriodOrders?.count || 0)
  const previousCount = Number(previousPeriodOrders?.count || 0)
  const difference = currentCount - previousCount

  // Calculate percentage change, handling division by zero
  const percentageChange = previousCount !== 0
    ? (difference / previousCount) * 100
    : (currentCount > 0 ? 100 : 0)

  return {
    current_period: currentCount,
    previous_period: previousCount,
    difference,
    percentage_change: percentageChange,
    days_range: _daysRange,
  }
}

/**
 * Calculate order values and metrics for different time periods
 * @param daysRange Number of days to look back (7, 30, 60, etc.)
 */
export async function calculateOrderMetrics(_daysRange: number = 30): Promise<{
  current_period: {
    total_orders: number
    total_revenue: number
    average_order_value: number
    orders_by_status: { status: string, count: number }[]
    orders_by_type: { order_type: string, count: number }[]
  }
  previous_period: {
    total_orders: number
    total_revenue: number
    average_order_value: number
  }
  comparison: {
    orders: {
      difference: number
      percentage: number
      is_increase: boolean
    }
    revenue: {
      difference: number
      percentage: number
      is_increase: boolean
    }
    average_order_value: {
      difference: number
      percentage: number
      is_increase: boolean
    }
  }
  days_range: number
}> {
  const today = new Date()

  // Current period (last N days)
  const currentPeriodStart = new Date(today)
  currentPeriodStart.setDate(today.getDate() - _daysRange)

  // Previous period immediately precedes currentPeriodStart with no 24h gap.
  const previousPeriodEnd = new Date(currentPeriodStart)
  const previousPeriodStart = new Date(previousPeriodEnd)
  previousPeriodStart.setDate(previousPeriodEnd.getDate() - _daysRange)

  const currentStartSql = formatDate(currentPeriodStart)
  const todaySql = formatDate(today)
  const prevStartSql = formatDate(previousPeriodStart)
  const prevEndSql = formatDate(previousPeriodEnd)

  // Get values for current period (excluding cancelled/failed/refunded from revenue)
  const currentPeriodValues = await db
    .selectFrom('orders')
    .select([
      db.fn.count('id').as('total_orders'),
      db.fn.sum('total_amount').as('total_revenue'),
    ])
    .where('created_at', '>=', currentStartSql)
    .where('created_at', '<=', todaySql)
    .where('status', 'not in', EXCLUDED_REVENUE_STATUSES)
    .executeTakeFirst() as { total_orders: number, total_revenue: number } | undefined

  // Get values for previous period
  const previousPeriodValues = await db
    .selectFrom('orders')
    .select([
      db.fn.count('id').as('total_orders'),
      db.fn.sum('total_amount').as('total_revenue'),
    ])
    .where('created_at', '>=', prevStartSql)
    .where('created_at', '<', prevEndSql)
    .where('status', 'not in', EXCLUDED_REVENUE_STATUSES)
    .executeTakeFirst() as { total_orders: number, total_revenue: number } | undefined

  // Get orders by status for current period
  const ordersByStatus = await db
    .selectFrom('orders')
    .select(['status', db.fn.count('id').as('count')])
    .where('created_at', '>=', currentStartSql)
    .where('created_at', '<=', todaySql)
    .groupBy('status')
    .execute() as { status: string, count: number }[]

  // Get orders by type for current period
  const ordersByType = await db
    .selectFrom('orders')
    .select(['order_type', db.fn.count('id').as('count')])
    .where('created_at', '>=', currentStartSql)
    .where('created_at', '<=', todaySql)
    .groupBy('order_type')
    .execute() as { order_type: string, count: number }[]

  // Calculate values for current period
  const currentTotalOrders = Number(currentPeriodValues?.total_orders || 0)
  const currentTotalRevenue = Number(currentPeriodValues?.total_revenue || 0)
  const currentAverageOrderValue = currentTotalOrders > 0
    ? currentTotalRevenue / currentTotalOrders
    : 0

  // Calculate values for previous period
  const previousTotalOrders = Number(previousPeriodValues?.total_orders || 0)
  const previousTotalRevenue = Number(previousPeriodValues?.total_revenue || 0)
  const previousAverageOrderValue = previousTotalOrders > 0
    ? previousTotalRevenue / previousTotalOrders
    : 0

  // Calculate differences
  const ordersDifference = currentTotalOrders - previousTotalOrders
  const revenueDifference = currentTotalRevenue - previousTotalRevenue
  const aovDifference = currentAverageOrderValue - previousAverageOrderValue

  // Calculate percentage changes
  const ordersPercentageChange = previousTotalOrders !== 0
    ? (ordersDifference / previousTotalOrders) * 100
    : (currentTotalOrders > 0 ? 100 : 0)

  const revenuePercentageChange = previousTotalRevenue !== 0
    ? (revenueDifference / previousTotalRevenue) * 100
    : (currentTotalRevenue > 0 ? 100 : 0)

  const aovPercentageChange = previousAverageOrderValue !== 0
    ? (aovDifference / previousAverageOrderValue) * 100
    : (currentAverageOrderValue > 0 ? 100 : 0)

  return {
    current_period: {
      total_orders: currentTotalOrders,
      total_revenue: currentTotalRevenue,
      average_order_value: currentAverageOrderValue,
      orders_by_status: ordersByStatus.map((item: any) => ({
        status: item.status,
        count: Number(item.count),
      })),
      orders_by_type: ordersByType.map((item: any) => ({
        order_type: item.order_type,
        count: Number(item.count),
      })),
    },
    previous_period: {
      total_orders: previousTotalOrders,
      total_revenue: previousTotalRevenue,
      average_order_value: previousAverageOrderValue,
    },
    comparison: {
      orders: {
        difference: ordersDifference,
        percentage: Math.abs(ordersPercentageChange),
        is_increase: ordersDifference >= 0,
      },
      revenue: {
        difference: revenueDifference,
        percentage: Math.abs(revenuePercentageChange),
        is_increase: revenueDifference >= 0,
      },
      average_order_value: {
        difference: aovDifference,
        percentage: Math.abs(aovPercentageChange),
        is_increase: aovDifference >= 0,
      },
    },
    days_range: _daysRange,
  }
}

/**
 * Get daily order counts for a time period
 * @param daysRange Number of days to look back
 */
export async function fetchDailyOrderTrends(_daysRange: number = 30): Promise<{
  date: string
  order_count: number
  revenue: number
}[]> {
  const today = new Date()
  const startDate = new Date(today)
  startDate.setDate(today.getDate() - _daysRange)

  // Query orders in the range (excluding cancelled/failed/refunded from revenue)
  const orders = await db
    .selectFrom('orders')
    .select(['created_at', 'total_amount'])
    .where('created_at', '>=', formatDate(startDate))
    .where('created_at', '<=', formatDate(today))
    .where('status', 'not in', EXCLUDED_REVENUE_STATUSES)
    .orderBy('created_at', 'asc')
    .execute() as { created_at: string, total_amount: number }[]

  // Group by date (YYYY-MM-DD), handling both ISO 'T' and SQL space separators
  const dailyMap = new Map<string, { order_count: number, revenue: number }>()
  for (const order of orders) {
    const raw = String(order.created_at || '')
    const date = raw.split(/[T ]/)[0] || 'unknown'
    const entry = dailyMap.get(date) || { order_count: 0, revenue: 0 }
    entry.order_count++
    entry.revenue += Number(order.total_amount || 0)
    dailyMap.set(date, entry)
  }

  return Array.from(dailyMap.entries()).map(([date, stats]) => ({
    date,
    order_count: stats.order_count,
    revenue: stats.revenue,
  }))
}
