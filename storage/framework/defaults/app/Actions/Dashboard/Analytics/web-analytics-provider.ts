import type { HqClient } from '@stacksjs/hq/client'
import type { DashboardProviderUnavailable } from '../dashboard-provider'
import type { AnalyticsRange, AnalyticsScope } from './request-analytics'
import { sqlDateTime } from '@stacksjs/database/runtime'
import { Request } from '@stacksjs/orm'
import { dashboardHqClient, hqUnavailableReason, readThroughProvider, resolveDashboardDriver } from '../dashboard-provider'
import { buildWebAnalytics, requestAnalyticsRow } from './request-analytics'

/**
 * Where the web Analytics section reads from.
 *
 * The local provider aggregates this application's own recorded requests, and
 * it keeps the read exactly as `WebAnalyticsAction` performed it, including the
 * ten thousand row ceiling. That ceiling is applied by id before the range
 * filter runs, so a busy application reports on its ten thousand most recent
 * requests rather than on the window that was asked for. That is existing
 * behaviour, it is load bearing for the current numbers, and changing it here
 * would make this refactor impossible to verify as behaviour preserving. It is
 * worth fixing on its own, against its own tests.
 *
 * Only web analytics is seamed. Sales and marketing analytics aggregate orders
 * and campaigns from this application's own tables, which no hosted analytics
 * product has any view of.
 */

const ROW_CEILING = 10_000

/**
 * The exact shape `buildWebAnalytics` returns, taken from the function itself.
 *
 * Deliberately derived rather than declared. Writing this shape out by hand and
 * annotating the builder with it would narrow `source` from the literal
 * `'requests'` to `string` and would re-type the two empty arrays it returns,
 * which is a visible type change in a refactor that is supposed to have none.
 */
export type DashboardWebAnalyticsPayload
  = ReturnType<typeof buildWebAnalytics> & Partial<DashboardProviderUnavailable>

export interface DashboardWebAnalyticsQuery {
  range: AnalyticsRange
  scope: AnalyticsScope
}

export interface DashboardWebAnalyticsProvider {
  webAnalytics: (query: DashboardWebAnalyticsQuery) => Promise<DashboardWebAnalyticsPayload>
}

/**
 * An empty analytics payload, carrying the reason there is nothing to show.
 *
 * Built by running the real aggregation over no rows, so every key, every
 * zero and every placeholder string is whatever the section already renders
 * for an application that has served no traffic. A hand written empty object
 * would drift from that the first time the builder gains a field.
 */
export function emptyWebAnalyticsPayload(
  reason: string,
  query: DashboardWebAnalyticsQuery,
): DashboardWebAnalyticsPayload {
  return {
    ...buildWebAnalytics([], query.range, new Date(), query.scope),
    unavailable: reason,
  }
}

function isWebAnalyticsPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object')
    return false

  const candidate = payload as Partial<DashboardWebAnalyticsPayload>
  return Boolean(candidate.overview)
    && Array.isArray(candidate.traffic)
    && Array.isArray(candidate.pages)
}

/**
 * This application's own recorded requests.
 *
 * Not wrapped in a catch, so a local read failure still reaches the action's
 * operational error exactly as it did before the seam existed.
 */
export const localWebAnalyticsProvider: DashboardWebAnalyticsProvider = {
  async webAnalytics(query: DashboardWebAnalyticsQuery): Promise<DashboardWebAnalyticsPayload> {
    const days = RANGE_DAYS[query.range] ?? 7
    const cutoff = sqlDateTime(new Date(Date.now() - (days * 2 + 1) * 24 * 60 * 60 * 1000))
    const records = await Request
      .where('created_at', '>=', cutoff)
      .orderByDesc('id')
      .limit(ROW_CEILING)
      .get()
    const rows = records.map(requestAnalyticsRow)

    return {
      ...buildWebAnalytics(rows, query.range, new Date(), query.scope),
      ...(records.length >= ROW_CEILING ? { truncated: true } : {}),
    } as DashboardWebAnalyticsPayload
  },
}

const RANGE_DAYS: Record<AnalyticsRange, number> = {
  day: 1,
  week: 7,
  month: 30,
  year: 365,
}

const SCOPE_PREFIXES: Record<Exclude<AnalyticsScope, 'all'>, string[]> = {
  blog: ['/blog'],
  commerce: ['/commerce', '/products', '/product', '/cart', '/checkout', '/orders'],
}

function matchesAnalyticsScope(path: string, scope: AnalyticsScope): boolean {
  if (scope === 'all')
    return true

  return SCOPE_PREFIXES[scope].some(prefix => path === prefix || path.startsWith(`${prefix}/`))
}

/**
 * AnalyticsHQ, read with the site's read key.
 *
 * Reads `GET /api/v1/sites/{site}/summary?from&to` through `@stacksjs/hq/client`
 * and maps the summary into the dashboard payload. When the service is not
 * connected, refuses the key, or does not expose the summary endpoint yet, it
 * returns an empty payload with the reason rather than failing the page.
 */
export function hqWebAnalyticsProvider(
  client: Pick<HqClient, 'analytics'>,
  now: () => number = Date.now,
): DashboardWebAnalyticsProvider {
  return {
    async webAnalytics(query: DashboardWebAnalyticsQuery): Promise<DashboardWebAnalyticsPayload> {
      const end = new Date(now())
      const start = new Date(end.getTime() - RANGE_DAYS[query.range] * 24 * 60 * 60 * 1000)
      const result = await client.analytics.summary({
        from: start.toISOString().slice(0, 10),
        to: end.toISOString().slice(0, 10),
      })
      if (!result.ok)
        return emptyWebAnalyticsPayload(hqUnavailableReason(result), query)

      const base = buildWebAnalytics([], query.range, end, query.scope)
      const scopedTopPages = result.data.topPages.filter(page => matchesAnalyticsScope(page.path, query.scope))
      const pageViews = query.scope === 'all'
        ? result.data.pageviews
        : scopedTopPages.reduce((sum, page) => sum + page.pageviews, 0)
      const visitors = query.scope === 'all' ? result.data.visitors : 0

      return {
        ...base,
        overview: {
          ...base.overview,
          uniqueVisitors: visitors,
          pageViews,
        },
        pages: scopedTopPages.slice(0, 10).map(page => ({
          path: page.path,
          entries: page.pageviews,
          visitors: 0,
          views: page.pageviews,
          percentage: pageViews > 0 ? Math.round((page.pageviews / pageViews) * 1000) / 10 : 0,
        })),
      }
    },
  }
}

/** Reads the web Analytics section through whichever provider config selects. */
export async function readDashboardWebAnalytics(
  query: DashboardWebAnalyticsQuery,
): Promise<DashboardWebAnalyticsPayload> {
  const driver = await resolveDashboardDriver('analytics')

  if (driver.name === 'local')
    return localWebAnalyticsProvider.webAnalytics(query)

  return readThroughProvider(
    'analytics',
    reason => emptyWebAnalyticsPayload(reason, query),
    async () => hqWebAnalyticsProvider(await dashboardHqClient('analytics', driver.options)).webAnalytics(query),
    isWebAnalyticsPayload,
  )
}
