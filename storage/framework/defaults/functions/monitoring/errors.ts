import { resolveApiBaseUrl } from '../api-url'
import { dashboardApi } from '../dashboard-api'
import { useStorage } from '@stacksjs/browser/composables/useStorage'

export interface GroupedError {
  id: number | string
  type: string
  message: string
  stack: string | null
  status: string
  count: number
  first_seen: string
  last_seen: string
}

export interface ErrorRecord {
  id: number | string
  type: string
  message: string
  stack: string | null
  status: number | null
  additional_info: string | null
  created_at: string
  updated_at: string | null
}

export interface ErrorStats {
  total: number
  unresolved: number
  resolved: number
  ignored: number
  last_24h: number
  trend: number
}

export interface ErrorTimelinePoint {
  hour: string
  count: number
}

// The Errors page lists the groups itself, through useServerList
// (stacksjs/stacks#3195); these are the cards and the timeline.
const errorStats = useStorage<ErrorStats | null>('error-stats', null)
const errorTimeline = useStorage<ErrorTimelinePoint[]>('error-timeline', [])

// The two shared displays can refresh independently after triage.
let statsRequest = 0
let timelineRequest = 0

const baseURL = `${resolveApiBaseUrl()}/dashboard/monitoring`

export function errorGroupParams(type: string, message: string): URLSearchParams {
  return new URLSearchParams({ type, message })
}

/** One page of error groups, and what the pager and the type filter need. */
export interface ErrorGroupPage {
  groups: GroupedError[]
  total: number
  page: number
  /** Every recorded type, for the filter: a page alone would list only its own. */
  types: string[]
}

/**
 * One page of grouped errors, searched, filtered, sorted and paged by the
 * server (stacksjs/stacks#3195), for the page's useServerList. It throws
 * when the groups cannot be read, so the page can say so: this used to log
 * to the console and leave the last list cached in localStorage on screen.
 */
export async function fetchErrorGroupPage(query: URLSearchParams): Promise<ErrorGroupPage> {
  const { data, unavailable } = await dashboardApi<{ data?: Partial<ErrorGroupPage>, unavailable?: string }>(`${baseURL}/errors?${query}`)
  if (unavailable)
    throw new Error(unavailable)
  if (!data || !Array.isArray(data.groups))
    throw new TypeError('Error groups were not returned in the expected shape.')

  return {
    groups: data.groups,
    total: Number(data.total || 0),
    page: Number(data.page || 1),
    types: Array.isArray(data.types) ? data.types.map(String) : [],
  }
}

/**
 * Fetch a single error by ID
 */
async function fetchErrorById(id: number | string): Promise<ErrorRecord | null> {
  try {
    const res = await dashboardApi<{ data?: ErrorRecord }>(`${baseURL}/errors/${encodeURIComponent(String(id))}`)
    return res?.data ?? null
  }
  catch (error) {
    console.error('Error fetching error by ID:', error)
    return null
  }
}

/**
 * Fetch all errors in a specific group
 */
async function fetchErrorGroup(type: string, message: string): Promise<ErrorRecord[]> {
  try {
    const res = await dashboardApi<{ data?: ErrorRecord[] }>(`${baseURL}/errors/group?${errorGroupParams(type, message)}`)
    return res?.data || []
  }
  catch (error) {
    console.error('Error fetching error group:', error)
    return []
  }
}

/**
 * Fetch error statistics
 */
async function fetchErrorStats(): Promise<ErrorStats | null> {
  const current = ++statsRequest

  try {
    const res = await dashboardApi<{ data?: ErrorStats }>(`${baseURL}/errors/stats`)
    if (current === statsRequest && res?.data)
      errorStats.value = res.data
    return res?.data ?? null
  }
  catch (error) {
    console.error('Error fetching error stats:', error)
    return null
  }
}

/**
 * Fetch error timeline
 */
async function fetchErrorTimeline(): Promise<ErrorTimelinePoint[]> {
  const current = ++timelineRequest

  try {
    const res = await dashboardApi<{ data?: ErrorTimelinePoint[] }>(`${baseURL}/errors/timeline`)
    const data = res?.data ?? []
    if (current === timelineRequest)
      errorTimeline.value = data
    return data
  }
  catch (error) {
    console.error('Error fetching error timeline:', error)
    return []
  }
}

/**
 * Resolve all errors in a group
 */
async function resolveErrorGroup(type: string, message: string): Promise<boolean> {
  try {
    // Through dashboardApi, which sends the CSRF token: a bare fetch was
    // refused with 403, so every resolve from this page did nothing
    // (stacksjs/stacks#3194).
    const result = await dashboardApi<{ data?: { success?: boolean } }>(`${baseURL}/errors/resolve`, { method: 'PATCH', body: { type, message } })
    return result?.data?.success === true
  }
  catch (error) {
    console.error('Error resolving error group:', error)
    return false
  }
}

/**
 * Ignore all errors in a group
 */
async function ignoreErrorGroup(type: string, message: string): Promise<boolean> {
  try {
    // Through dashboardApi, which sends the CSRF token: a bare fetch was
    // refused with 403, so every ignore from this page did nothing
    // (stacksjs/stacks#3194).
    const result = await dashboardApi<{ data?: { success?: boolean } }>(`${baseURL}/errors/ignore`, { method: 'PATCH', body: { type, message } })
    return result?.data?.success === true
  }
  catch (error) {
    console.error('Error ignoring error group:', error)
    return false
  }
}

/**
 * Unresolve (reopen) all errors in a group
 */
async function unresolveErrorGroup(type: string, message: string): Promise<boolean> {
  try {
    // Through dashboardApi, which sends the CSRF token: a bare fetch was
    // refused with 403, so every unresolve from this page did nothing
    // (stacksjs/stacks#3194).
    const result = await dashboardApi<{ data?: { success?: boolean } }>(`${baseURL}/errors/unresolve`, { method: 'PATCH', body: { type, message } })
    return result?.data?.success === true
  }
  catch (error) {
    console.error('Error unresolving error group:', error)
    return false
  }
}

/**
 * Delete all errors in a group
 */
async function deleteErrorGroup(type: string, message: string): Promise<boolean> {
  try {
    // Through dashboardApi for the CSRF token, as the triage writes above.
    const result = await dashboardApi<{ data?: { success?: boolean } }>(`${baseURL}/errors?${errorGroupParams(type, message)}`, { method: 'DELETE' })
    return result?.data?.success === true
  }
  catch (error) {
    console.error('Error deleting error group:', error)
    return false
  }
}

export function useErrors() {
  return {
    errorStats,
    errorTimeline,
    fetchErrorById,
    fetchErrorGroup,
    fetchErrorStats,
    fetchErrorTimeline,
    resolveErrorGroup,
    ignoreErrorGroup,
    unresolveErrorGroup,
    deleteErrorGroup,
  }
}
