import type { ModelRow, WaitlistRestaurant } from '@stacksjs/orm'
import { db } from '@stacksjs/database/runtime'
import { asModelRow, asModelRows } from '../../utils/model-row'
import { formatDate } from '@stacksjs/orm'
import { utcDayKey, utcHourOf } from '../time-buckets'
import { pageOfRows } from '../../utils/page'

type WaitlistRestaurantJsonResponse = ModelRow<typeof WaitlistRestaurant>

/**
 * Fetch a restaurant waitlist entry by ID
 */
export async function fetchById(id: number): Promise<WaitlistRestaurantJsonResponse | undefined> {
  const row = await db
    .selectFrom('waitlist_restaurants')
    .where('id', '=', id)
    .selectAll()
    .executeTakeFirst()

  return asModelRow<WaitlistRestaurantJsonResponse>(row, true)
}

/**
 * Fetch all restaurant waitlist entries
 */
export async function fetchAll(limit?: number, offset?: number): Promise<WaitlistRestaurantJsonResponse[]> {
  return asModelRows<WaitlistRestaurantJsonResponse>(await pageOfRows(db.selectFrom('waitlist_restaurants').selectAll(), limit, offset).execute())
}

/**
 * Fetch the count of restaurant waitlist entries grouped by table preference
 * @returns An object containing the count for each table preference
 */
export async function fetchCountByTablePreference(): Promise<Record<string, number>> {
  const results = await db
    .selectFrom('waitlist_restaurants')
    .select(['table_preference', db.fn.count('id').as('count')])
    .groupBy('table_preference')
    .execute() as { table_preference: string, count: number }[]

  return results.reduce((acc: Record<string, number>, { table_preference, count }) => {
    acc[table_preference as string] = Number(count)
    return acc
  }, {} as Record<string, number>)
}

/**
 * Fetch the count of restaurant waitlist entries for a specific date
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
    .selectFrom('waitlist_restaurants')
    .select(db.fn.count('id').as('count'))
    .where('created_at', '>=', startDateStr)
    .where('created_at', '<=', endDateStr)
    .executeTakeFirst() as { count: number } | undefined

  return Number(result?.count ?? 0)
}

/**
 * Fetch the count of restaurant waitlist entries with a specific party size
 * @param partySize The party size to count entries for
 * @returns The count of entries with the specified party size
 */
export async function fetchCountByPartySize(partySize: number): Promise<number> {
  const result = await db
    .selectFrom('waitlist_restaurants')
    .select(db.fn.count('id').as('count'))
    .where('party_size', '=', partySize)
    .executeTakeFirst() as { count: number } | undefined

  return Number(result?.count ?? 0)
}

/**
 * Fetch the count of restaurant waitlist entries grouped by party size
 * @returns An object containing the count for each party size
 */
export async function fetchCountByAllPartySizes(): Promise<Record<number, number>> {
  const results = await db
    .selectFrom('waitlist_restaurants')
    .select(['party_size', db.fn.count('id').as('count')])
    .groupBy('party_size')
    .execute() as { party_size: number, count: number }[]

  return results.reduce((acc: Record<number, number>, { party_size, count }) => {
    acc[party_size] = Number(count)
    return acc
  }, {} as Record<number, number>)
}

/**
 * Fetch restaurant waitlist entries between two dates
 * @param startDate The start date of the range
 * @param endDate The end date of the range
 * @returns Array of waitlist entries within the date range
 */
export async function fetchBetweenDates(
  startDate: Date,
  _endDate: Date,
): Promise<WaitlistRestaurantJsonResponse[]> {
  const startDateStr = formatDate(startDate)
  const endDateStr = formatDate(_endDate)

  const rows = await db
    .selectFrom('waitlist_restaurants')
    .selectAll()
    .where('created_at', '>=', startDateStr)
    .where('created_at', '<=', endDateStr)
    .execute()

  return asModelRows<WaitlistRestaurantJsonResponse>(rows)
}

/**
 * Fetch restaurant waitlist entries that were seated between two dates
 * @param startDate The start date of the range
 * @param endDate The end date of the range
 * @returns Array of waitlist entries that were seated within the date range
 */
export async function fetchSeatedBetweenDates(
  startDate: Date,
  _endDate: Date,
): Promise<WaitlistRestaurantJsonResponse[]> {
  const startDateStr = formatDate(startDate)
  const endDateStr = formatDate(_endDate)

  const rows = await db
    .selectFrom('waitlist_restaurants')
    .selectAll()
    .where('check_in_time', '>=', startDateStr)
    .where('check_in_time', '<=', endDateStr)
    .where('status', '=', 'seated')
    .execute()

  return asModelRows<WaitlistRestaurantJsonResponse>(rows)
}

/**
 * Fetch all restaurant waitlist entries with waiting status
 * @returns Array of waitlist entries with waiting status
 */
export async function fetchWaiting(): Promise<WaitlistRestaurantJsonResponse[]> {
  const rows = await db
    .selectFrom('waitlist_restaurants')
    .selectAll()
    .where('status', '=', 'waiting')
    .execute()

  return asModelRows<WaitlistRestaurantJsonResponse>(rows)
}

/**
 * Fetch conversion rates for restaurant waitlist entries
 * @returns Object containing total conversion rate and breakdown by status
 */
export async function fetchConversionRates(): Promise<{
  totalConversionRate: number
  statusBreakdown: Record<string, { count: number, percentage: number }>
}> {
  const results = await db
    .selectFrom('waitlist_restaurants')
    .select(['status', db.fn.count('id').as('count')])
    .groupBy('status')
    .execute() as { status: string, count: number }[]

  const totalCount = results.reduce((sum: number, { count }) => sum + Number(count), 0)
  const seatedCount = Number(results.find(r => r.status === 'seated')?.count ?? 0)

  const totalConversionRate = totalCount > 0 ? (Number(seatedCount) / totalCount) * 100 : 0

  const statusBreakdown = results.reduce((acc: Record<string, { count: number, percentage: number }>, { status, count }) => {
    acc[status as string] = {
      count: Number(count),
      percentage: totalCount > 0 ? (Number(count) / totalCount) * 100 : 0,
    }
    return acc
  }, {} as Record<string, { count: number, percentage: number }>)

  return {
    totalConversionRate,
    statusBreakdown,
  }
}

/**
 * Fetch average wait times for restaurant waitlist entries
 * @returns Object containing average quoted and actual wait times
 */
export async function fetchAverageWaitTimes(): Promise<{
  averageQuotedWaitTime: number
  averageActualWaitTime: number
}> {
  const result = await db
    .selectFrom('waitlist_restaurants')
    .select([db.fn.avg('quoted_wait_time').as('avg_quoted_wait_time'), db.fn.avg('actual_wait_time').as('avg_actual_wait_time')])
    .executeTakeFirst() as { avg_quoted_wait_time: number, avg_actual_wait_time: number } | undefined

  return {
    averageQuotedWaitTime: result?.avg_quoted_wait_time ?? 0,
    averageActualWaitTime: result?.avg_actual_wait_time ?? 0,
  }
}

/**
 * Fetch all waiting entries with their quoted wait times
 * @returns Array of waiting entries with their quoted wait times
 */
export async function fetchWaitingWithQuotedTimes(): Promise<{
  entries: WaitlistRestaurantJsonResponse[]
  totalQuotedWaitTime: number
  averageQuotedWaitTime: number
}> {
  const waitingEntries = asModelRows<WaitlistRestaurantJsonResponse>(await db
    .selectFrom('waitlist_restaurants')
    .selectAll()
    .where('status', '=', 'waiting')
    .execute())

  const totalQuotedWaitTime = waitingEntries.reduce((sum, entry) => sum + Number(entry.quoted_wait_time ?? 0), 0)
  const averageQuotedWaitTime = waitingEntries.length > 0 ? totalQuotedWaitTime / waitingEntries.length : 0

  return {
    entries: waitingEntries,
    totalQuotedWaitTime,
    averageQuotedWaitTime,
  }
}

/**
 * Fetch all waiting entries with party size calculations
 * @returns Object containing waiting entries and party size statistics
 */
export async function fetchWaitingWithPartySizes(): Promise<{
  entries: WaitlistRestaurantJsonResponse[]
  totalPartySize: number
  averagePartySize: number
  partySizeBreakdown: Record<number, number>
}> {
  const waitingEntries = asModelRows<WaitlistRestaurantJsonResponse>(await db
    .selectFrom('waitlist_restaurants')
    .selectAll()
    .where('status', '=', 'waiting')
    .execute())

  const totalPartySize = waitingEntries.reduce((sum, entry) => sum + Number(entry.party_size ?? 0), 0)
  const averagePartySize = waitingEntries.length > 0 ? totalPartySize / waitingEntries.length : 0

  // Calculate breakdown of party sizes
  const partySizeBreakdown = waitingEntries.reduce<Record<number, number>>((acc, entry) => {
    const size = Number(entry.party_size ?? 0)
    acc[size] = (acc[size] || 0) + 1
    return acc
  }, {})

  return {
    entries: waitingEntries as WaitlistRestaurantJsonResponse[],
    totalPartySize,
    averagePartySize,
    partySizeBreakdown,
  }
}

/**
 * Fetch tables turned statistics for today
 * @returns Object containing tables turned statistics
 */
export async function fetchTablesTurnedToday(): Promise<{
  totalTablesTurned: number
  averagePartySize: number
  totalCustomersSeated: number
  breakdownByTablePreference: Record<string, number>
  breakdownByPartySize: Record<number, number>
}> {
  const today = new Date()
  const startOfDay = new Date(today)
  startOfDay.setHours(0, 0, 0, 0)
  const endOfDay = new Date(today)
  endOfDay.setHours(23, 59, 59, 999)

  const startDateStr = formatDate(startOfDay)
  const endDateStr = formatDate(endOfDay)

  // Fetch all seated entries for today
  const seatedEntries = await db
    .selectFrom('waitlist_restaurants')
    .selectAll()
    .where('status', '=', 'seated')
    .where('check_in_time', '>=', startDateStr)
    .where('check_in_time', '<=', endDateStr)
    .execute()

  // Calculate total tables turned
  const totalTablesTurned = seatedEntries.length

  // Calculate total customers seated
  const totalCustomersSeated = seatedEntries.reduce((sum, entry) => sum + Number(entry.party_size ?? 0), 0)

  // Calculate average party size
  const averagePartySize = totalTablesTurned > 0 ? totalCustomersSeated / totalTablesTurned : 0

  // Calculate breakdown by table preference
  const breakdownByTablePreference = seatedEntries.reduce<Record<string, number>>((acc, entry) => {
    const pref = String(entry.table_preference)
    acc[pref] = (acc[pref] || 0) + 1
    return acc
  }, {})

  // Calculate breakdown by party size
  const breakdownByPartySize = seatedEntries.reduce<Record<number, number>>((acc, entry) => {
    const size = Number(entry.party_size ?? 0)
    acc[size] = (acc[size] || 0) + 1
    return acc
  }, {})

  return {
    totalTablesTurned,
    averagePartySize,
    totalCustomersSeated,
    breakdownByTablePreference,
    breakdownByPartySize,
  }
}

/**
 * Fetch seating rate statistics
 * @param startDate Start date for filtering entries
 * @param endDate End date for filtering entries
 * @returns Object containing seating rate and status breakdown
 */
export async function fetchSeatingRate(
  _startDate: Date,
  _endDate: Date,
): Promise<{
    totalEntries: number
    seatedEntries: number
    seatingRate: number
    statusBreakdown: Record<string, { count: number, percentage: number }>
  }> {
  const startDateStr = formatDate(_startDate)
  const endDateStr = formatDate(_endDate)

  const results = await db
    .selectFrom('waitlist_restaurants')
    .select(['status', db.fn.count('id').as('count')])
    .where('check_in_time', '>=', startDateStr)
    .where('check_in_time', '<=', endDateStr)
    .groupBy('status')
    .execute() as { status: string, count: number }[]

  const totalEntries = results.reduce((sum: number, { count }) => sum + Number(count), 0)
  const seatedCount = Number(results.find(r => r.status === 'seated')?.count ?? 0)

  const seatingRate = totalEntries > 0 ? (Number(seatedCount) / totalEntries) * 100 : 0

  const statusBreakdown = results.reduce((acc: Record<string, { count: number, percentage: number }>, { status, count }) => {
    acc[status as string] = {
      count: Number(count),
      percentage: totalEntries > 0 ? (Number(count) / totalEntries) * 100 : 0,
    }
    return acc
  }, {} as Record<string, { count: number, percentage: number }>)

  return {
    totalEntries,
    seatedEntries: seatedCount,
    seatingRate,
    statusBreakdown,
  }
}

/**
 * Fetch no-show statistics
 * @param startDate Start date for filtering entries
 * @param endDate End date for filtering entries
 * @returns Object containing no-show statistics and related information
 */
export async function fetchNoShowStats(
  _startDate: Date,
  _endDate: Date,
): Promise<{
    totalNoShows: number
    noShowRate: number
    averageQuotedWaitTime: number
    averagePartySize: number
    breakdownByTablePreference: Record<string, number>
    breakdownByPartySize: Record<number, number>
  }> {
  const startDateStr = formatDate(_startDate)
  const endDateStr = formatDate(_endDate)

  // Build base query for no-show entries
  const noShowQuery = db
    .selectFrom('waitlist_restaurants')
    .selectAll()
    .where('status', '=', 'no_show')
    .where('check_in_time', '>=', startDateStr)
    .where('check_in_time', '<=', endDateStr)

  // Build base query for total entries using a db.fn count fragment
  const totalResult = await db
    .selectFrom('waitlist_restaurants')
    .select(db.fn.count('id').as('count'))
    .where('check_in_time', '>=', startDateStr)
    .where('check_in_time', '<=', endDateStr)
    .executeTakeFirst() as { count: number } | undefined

  // Execute queries
  const noShowEntries = await noShowQuery.execute()

  const totalNoShows = noShowEntries.length

  const totalCount = Number(totalResult?.count ?? 0)
  const noShowRate = totalCount > 0 ? (totalNoShows / totalCount) * 100 : 0

  // Calculate average quoted wait time for no-shows
  const totalQuotedWaitTime = noShowEntries.reduce((sum, entry) => sum + Number(entry.quoted_wait_time ?? 0), 0)
  const averageQuotedWaitTime = totalNoShows > 0 ? totalQuotedWaitTime / totalNoShows : 0

  // Calculate average party size for no-shows
  const totalPartySize = noShowEntries.reduce((sum, entry) => sum + Number(entry.party_size ?? 0), 0)
  const averagePartySize = totalNoShows > 0 ? totalPartySize / totalNoShows : 0

  // Calculate breakdown by table preference
  const breakdownByTablePreference = noShowEntries.reduce<Record<string, number>>((acc, entry) => {
    const pref = String(entry.table_preference)
    acc[pref] = (acc[pref] || 0) + 1
    return acc
  }, {})

  // Calculate breakdown by party size
  const breakdownByPartySize = noShowEntries.reduce<Record<number, number>>((acc, entry) => {
    const size = Number(entry.party_size ?? 0)
    acc[size] = (acc[size] || 0) + 1
    return acc
  }, {})

  return {
    totalNoShows,
    noShowRate,
    averageQuotedWaitTime,
    averagePartySize,
    breakdownByTablePreference,
    breakdownByPartySize,
  }
}

/**
 * Fetch current wait time statistics
 * @returns Object containing average quoted and actual wait times
 */
export async function fetchCurrentWaitTimes(): Promise<{
  averageQuoted: number
  averageActual: number
}> {
  const waitingEntries = await db
    .selectFrom('waitlist_restaurants')
    .select(['quoted_wait_time', 'actual_wait_time'])
    .where('status', '=', 'waiting')
    .execute()

  const totalQuoted = waitingEntries.reduce((sum, entry) => sum + Number(entry.quoted_wait_time || 0), 0)
  const totalActual = waitingEntries.reduce((sum, entry) => sum + Number(entry.actual_wait_time || 0), 0)
  const count = waitingEntries.length

  return {
    averageQuoted: count > 0 ? totalQuoted / count : 0,
    averageActual: count > 0 ? totalActual / count : 0,
  }
}

/**
 * Fetch seated statistics for the last 24 hours
 * @returns Object containing total seated count and hourly breakdown
 */
export async function fetchSeatedStats(): Promise<{
  total: number
  byHour: Array<{ hour: number, count: number }>
}> {
  // `seated_at` is a timestamp column: compare it to a timestamp, not to epoch
  // milliseconds, which SQLite orders before every text value.
  const twentyFourHoursAgo = formatDate(Date.now() - 24 * 60 * 60 * 1000)
  const seatedEntries = await db
    .selectFrom('waitlist_restaurants')
    .select(['seated_at'])
    .where('status', '=', 'seated')
    .where('seated_at', '>=', twentyFourHoursAgo)
    .execute()

  const hours = seatedEntries.map(entry => utcHourOf(entry.seated_at))
  const byHour = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    count: hours.filter(entryHour => entryHour === hour).length,
  }))

  return {
    total: seatedEntries.length,
    byHour,
  }
}

/**
 * Fetch time series statistics for all statuses
 * @returns Object containing daily counts for each status
 */
export async function fetchTimeSeriesStats(): Promise<Record<string, {
  total: number
  waiting: number
  seated: number
  cancelled: number
  no_show: number
}>> {
  const entries = await db
    .selectFrom('waitlist_restaurants')
    .select(['created_at', 'status'])
    .execute()

  return entries.reduce<Record<string, {
    total: number
    waiting: number
    seated: number
    cancelled: number
    no_show: number
  }>>((acc, curr) => {
    const date = utcDayKey(curr.created_at) ?? 'unknown'

    if (!acc[date]) {
      acc[date] = {
        total: 0,
        waiting: 0,
        seated: 0,
        cancelled: 0,
        no_show: 0,
      }
    }

    acc[date].total++
    const status = curr.status
    if (status === 'waiting' || status === 'seated' || status === 'cancelled' || status === 'no_show')
      acc[date][status]++

    return acc
  }, {})
}
