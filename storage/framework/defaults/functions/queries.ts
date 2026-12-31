import { dashboardApi, DashboardApiError } from './dashboard-api'

export interface DashboardQueryLog {
  id: number | string
  query: string
  normalizedQuery: string
  type: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'OTHER'
  duration: number
  connection: string
  status: 'completed' | 'failed' | 'slow'
  error: string
  executedAt: string
  model: string
  method: string
  rowsAffected: number | null
  memoryUsage: number | null
  tags: string[]
  affectedTables: string[]
  indexesUsed: string[]
  missingIndexes: string[]
  suggestions: string[]
}

export interface DashboardQueryCounts {
  total: number
  reads: number
  writes: number
  slow: number
  failed: number
  averageDuration: number
}

/** One page of the query log, chosen by the server (stacksjs/stacks#3204). */
export interface DashboardQueryResponse {
  enabled: boolean
  slowThreshold: number
  queries: DashboardQueryLog[]
  total: number
  page: number
  perPage: number
  counts: DashboardQueryCounts
  connections: string[]
  error?: string
}

export interface DashboardQueryFilters {
  range: 'hour' | 'day' | 'week'
  status: DashboardQueryLog['status'] | 'all'
  type: DashboardQueryLog['type'] | 'all'
  connection: string
  page: number
  perPage: number
}

export interface DashboardQueryShowResponse {
  query: DashboardQueryLog | null
}

/**
 * One page of the query log. `query` is what the Queries page's useServerList
 * sends: the range, status, type and connection (each left out when it is
 * "all", which the server reads the same), page and per_page.
 */
export async function fetchDashboardQueries(query: URLSearchParams): Promise<DashboardQueryResponse> {
  return dashboardApi<DashboardQueryResponse>(`/api/dashboard/queries?${query}`)
}

function queryLogId(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value)))
    return null

  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

export async function fetchDashboardQuery(id: string): Promise<DashboardQueryLog | null> {
  try {
    const response = await dashboardApi<DashboardQueryShowResponse>(`/api/dashboard/queries/${encodeURIComponent(id)}`)
    const query = response?.query
    const requestedId = queryLogId(id)

    if (query !== null && (!query || typeof query.query !== 'string' || !Number.isFinite(query.duration)
      || requestedId === null || queryLogId(query.id) !== requestedId))
      throw new Error('Invalid query detail response.')

    return query
  }
  catch (error) {
    if (error instanceof DashboardApiError && error.status === 404)
      return null

    throw error
  }
}
