import type { ModelRow, Payment } from '@stacksjs/orm'
import { db, parseSqlDateTime } from '@stacksjs/database/runtime'
import { asModelRow, asModelRows } from '../utils/model-row'
import { formatDate } from '@stacksjs/orm'
import { pageOfRows } from '../utils/page'
type PaymentJsonResponse = ModelRow<typeof Payment>

/**
 * Payment statistics response interface
 */
export interface PaymentStats {
  total_transactions: number
  total_revenue: number
  average_transaction: number
  successful_rate: number
  comparison: {
    transactions: {
      difference: number
      percentage: number
      is_increase: boolean
    }
    revenue: {
      difference: number
      percentage: number
      is_increase: boolean
    }
    average: {
      difference: number
      percentage: number
      is_increase: boolean
    }
  }
}

export async function fetchAll(limit?: number, offset?: number): Promise<PaymentJsonResponse[]> {
  const rows = await pageOfRows(db.selectFrom('payments').selectAll(), limit, offset).execute()

  return asModelRows<PaymentJsonResponse>(rows)
}

export async function fetchById(id: number): Promise<PaymentJsonResponse | undefined> {
  const row = await db
    .selectFrom('payments')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst()

  return asModelRow<PaymentJsonResponse>(row, true)
}

/**
 * Fetch payment statistics for a specific time period
 *
 * @param daysRange Number of days to look back (7, 30, 60, etc.)
 */
export async function fetchPaymentStats(daysRange: number = 30): Promise<PaymentStats> {
  const today = new Date()

  // Current period (last N days)
  const currentPeriodStart = new Date(today)
  currentPeriodStart.setDate(today.getDate() - daysRange)

  // Previous period (N days before the current period)
  const previousPeriodStart = new Date(currentPeriodStart)
  previousPeriodStart.setDate(currentPeriodStart.getDate() - daysRange)

  const SETTLED_PAYMENT_STATUSES = ['completed', 'succeeded'] as const

  // Get current period stats for settled payments (both legacy 'completed' and gateway 'succeeded')
  const currentStats = await db
    .selectFrom('payments')
    .select([
      db.fn.count('id').as('transaction_count'),
      db.fn.sum('amount').as('total_revenue'),
    ])
    .where('created_at', '>=', formatDate(currentPeriodStart))
    .where('created_at', '<=', formatDate(today))
    .where('status', 'in', [...SETTLED_PAYMENT_STATUSES])
    .executeTakeFirst() as { transaction_count: number, total_revenue: number } | undefined

  // Get previous period stats for settled payments
  const previousStats = await db
    .selectFrom('payments')
    .select([
      db.fn.count('id').as('transaction_count'),
      db.fn.sum('amount').as('total_revenue'),
    ])
    .where('created_at', '>=', formatDate(previousPeriodStart))
    .where('created_at', '<', formatDate(currentPeriodStart))
    .where('status', 'in', [...SETTLED_PAYMENT_STATUSES])
    .executeTakeFirst() as { transaction_count: number, total_revenue: number } | undefined

  // Get total transactions count (including non-completed ones) for calculating success rate
  const totalTransactions = await db
    .selectFrom('payments')
    .select(db.fn.count('id').as('count'))
    .where('created_at', '>=', formatDate(currentPeriodStart))
    .where('created_at', '<=', formatDate(today))
    .executeTakeFirst() as { count: number } | undefined

  // Calculate current period stats
  const currentTransactions = Number(currentStats?.transaction_count || 0)
  const currentRevenue = Number(currentStats?.total_revenue || 0)
  const currentAverage = currentTransactions > 0 ? currentRevenue / currentTransactions : 0

  // Calculate previous period stats
  const previousTransactions = Number(previousStats?.transaction_count || 0)
  const previousRevenue = Number(previousStats?.total_revenue || 0)
  const previousAverage = previousTransactions > 0 ? previousRevenue / previousTransactions : 0

  // Calculate differences
  const transactionDifference = currentTransactions - previousTransactions
  const revenueDifference = currentRevenue - previousRevenue
  const averageDifference = currentAverage - previousAverage

  // Calculate percentage changes
  const transactionPercentage = previousTransactions > 0
    ? (transactionDifference / previousTransactions) * 100
    : (currentTransactions > 0 ? 100 : 0)

  const revenuePercentage = previousRevenue > 0
    ? (revenueDifference / previousRevenue) * 100
    : (currentRevenue > 0 ? 100 : 0)

  const averagePercentage = previousAverage > 0
    ? (averageDifference / previousAverage) * 100
    : (currentAverage > 0 ? 100 : 0)

  // Calculate success rate
  const allTransactions = Number(totalTransactions?.count || 0)
  const successRate = allTransactions > 0
    ? (currentTransactions / allTransactions) * 100
    : 0

  return {
    total_transactions: currentTransactions,
    total_revenue: currentRevenue,
    average_transaction: currentAverage,
    successful_rate: successRate,
    comparison: {
      transactions: {
        difference: transactionDifference,
        percentage: Math.abs(transactionPercentage),
        is_increase: transactionDifference >= 0,
      },
      revenue: {
        difference: revenueDifference,
        percentage: Math.abs(revenuePercentage),
        is_increase: revenueDifference >= 0,
      },
      average: {
        difference: averageDifference,
        percentage: Math.abs(averagePercentage),
        is_increase: averageDifference >= 0,
      },
    },
  }
}

/**
 * Fetch payment statistics by payment method
 *
 * @param daysRange Number of days to look back
 */
export async function fetchPaymentStatsByMethod(_daysRange: number = 30): Promise<Record<string, {
  count: number
  revenue: number
  percentage_of_total: number
}>> {
  const today = new Date()

  const startDate = new Date(today)
  startDate.setDate(today.getDate() - _daysRange)

  // Get total stats for the period
  const totalStats = await db
    .selectFrom('payments')
    .select([
      db.fn.count('id').as('total_count'),
      db.fn.sum('amount').as('total_revenue'),
    ])
    .where('created_at', '>=', formatDate(startDate))
    .where('created_at', '<=', formatDate(today))
    .where('status', 'in', ['completed', 'succeeded'])
    .executeTakeFirst() as { total_count: number, total_revenue: number } | undefined

  const totalCount = Number(totalStats?.total_count || 0)

  // Get stats grouped by payment method
  const methodStats = await db
    .selectFrom('payments')
    .select([
      'method',
      db.fn.count('id').as('count'),
      db.fn.sum('amount').as('revenue'),
    ])
    .where('created_at', '>=', formatDate(startDate))
    .where('created_at', '<=', formatDate(today))
    .where('status', 'in', ['completed', 'succeeded'])
    .groupBy('method')
    .execute() as { method: string, count: number, revenue: number }[]

  // Format the results
  const result: Record<string, {
    count: number
    revenue: number
    percentage_of_total: number
  }> = {}

  methodStats.forEach((item: any) => {
    const count = Number(item.count || 0)
    const revenue = Number(item.revenue || 0)
    const percentageOfTotal = totalCount > 0 ? (count / totalCount) * 100 : 0

    result[item.method] = {
      count,
      revenue,
      percentage_of_total: percentageOfTotal,
    }
  })

  return result
}

/**
 * The first day (UTC) of the month eleven months before `today`, so the window
 * covers twelve calendar months including the current one.
 *
 * `setMonth(getMonth() - 11)` on the 29th-31st overflowed into the next month
 * whenever the target month was shorter (May 31 became July 1 of the previous
 * year), and the trend silently lost a month.
 */
export function trailingTwelveMonthsStart(today: Date = new Date()): Date {
  return new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 11, 1))
}

/**
 * Fetch monthly payment trends for the last 12 months
 */
export async function fetchMonthlyPaymentTrends(): Promise<Array<{
  month: string
  year: number
  transactions: number
  revenue: number
  average: number
}>> {
  const twelveMonthsAgo = trailingTwelveMonthsStart()

  // Fetch all settled payments within the date range
  const payments = await db
    .selectFrom('payments')
    .select(['created_at', 'amount'])
    .where('created_at', '>=', formatDate(twelveMonthsAgo))
    .where('status', 'in', ['completed', 'succeeded'])
    .execute() as Array<Record<string, unknown>>

  // Group by year-month in JavaScript
  const monthlyMap: Record<string, { year: number, month: number, transactions: number, revenue: number }> = {}

  for (const payment of payments) {
    // The row is generic - `payments` is not in the generated database types -
    // so the timestamp arrives as `unknown` and is coerced before parsing.
    // Stored timestamps are UTC; `new Date()` would read the SQL form as local time.
    const createdAt = parseSqlDateTime(payment.created_at)
    if (!createdAt)
      continue
    const year = createdAt.getUTCFullYear()
    const month = createdAt.getUTCMonth() + 1 // 1-indexed
    const key = `${year}-${String(month).padStart(2, '0')}`

    if (!monthlyMap[key]) {
      monthlyMap[key] = { year, month, transactions: 0, revenue: 0 }
    }

    monthlyMap[key].transactions++
    monthlyMap[key].revenue += Number(payment.amount || 0)
  }

  // Convert to array and sort by year-month
  const sortedKeys = Object.keys(monthlyMap).sort()

  return sortedKeys.map((key) => {
    const item = monthlyMap[key]!
    const transactions = item.transactions
    const revenue = item.revenue
    const average = transactions > 0 ? revenue / transactions : 0

    // Format month name
    const monthDate = new Date(Date.UTC(item.year, item.month - 1, 1))
    const monthName = monthDate.toLocaleString('default', { month: 'short', timeZone: 'UTC' })

    return {
      month: monthName,
      year: item.year,
      transactions,
      revenue,
      average,
    }
  })
}
