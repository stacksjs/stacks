import { Action } from '@stacksjs/actions/runtime'
import { formatCurrency } from '@stacksjs/commerce/money'
import { feature } from '@stacksjs/config'
import { db, getDatabaseDialect } from '@stacksjs/database/runtime'
import { Order, Product, User } from '@stacksjs/orm'
import { checkApplicationHealth, type ApplicationHealthCheck } from '@stacksjs/router'
import { formatRelative, loadModel, safeGet } from '../../../resources/functions/dashboard/data'
import { asText } from './Commerce/commerce-sql'
import { dashboardOperationalIssue } from './dashboard-response'

/** Totals over every captured request, counted by the database. */
export interface HttpRequestTotals {
  total: number
  /** 2xx and 3xx responses. */
  successful: number
  /** 4xx and 5xx responses. */
  failed: number
  /** Mean `duration_ms`, or 0 with no requests. */
  averageDuration: number
}

/**
 * The Home page's request cards, over all captured requests.
 *
 * The rates and the average used to come from the newest 1,000 rows, fetched
 * whole on every visit and averaged here, while the cards beside them said
 * "All captured requests" and the Requests page counted every row. So the two
 * pages disagreed, and the rates' labels did not say they were a sample. Every
 * card now reads the same totals the Requests page does.
 */
export function summarizeHttpRequests(totals: HttpRequestTotals) {
  const { total, successful, failed } = totals
  const rate = (count: number) => total > 0 ? `${((count / total) * 100).toFixed(1)}%` : 'N/A'

  return [
    { title: 'HTTP Requests', value: total.toLocaleString(), detail: 'All captured requests', icon: 'i-hugeicons-global' },
    { title: 'Average Response', value: `${Math.round(totals.averageDuration)}ms`, detail: 'All captured requests', icon: 'i-hugeicons-clock-01' },
    { title: 'Success Rate', value: rate(successful), detail: '2xx and 3xx responses', icon: 'i-hugeicons-checkmark-circle-02' },
    { title: 'Error Rate', value: rate(failed), detail: '4xx and 5xx responses', icon: 'i-hugeicons-alert-02' },
  ]
}

export function serializeHealthCheck(name: string, check: ApplicationHealthCheck) {
  return {
    name: name.charAt(0).toUpperCase() + name.slice(1),
    status: check.ok ? 'healthy' : 'critical',
    latency: `${check.ms}ms`,
    detail: check.ok ? '' : 'Dependency probe failed.',
  }
}

/** A check only for an order that is finished; one on its way is news, not a success. */
export function orderActivityStatus(status: unknown): 'success' | 'warning' | 'info' {
  const normalized = String(status || '').toLowerCase()
  if (normalized.startsWith('cancel') || normalized === 'failed' || normalized === 'refunded')
    return 'warning'

  return ['delivered', 'completed', 'fulfilled', 'paid'].includes(normalized) ? 'success' : 'info'
}

/** `OUT_FOR_DELIVERY` as a person would write it: `out for delivery`. */
export function orderStatusLabel(status: unknown): string {
  return String(status || '').replaceAll(/[_-]+/g, ' ').trim().toLowerCase()
}

function orderMessage(order: unknown): string {
  const amount = formatHomeMoney(safeGet(order, 'total_amount', 0), String(safeGet(order, 'currency', 'USD') || 'USD'))
  const status = orderStatusLabel(safeGet(order, 'status'))
  return `Order #${safeGet(order, 'id')} - ${amount}${status ? ` (${status})` : ''}`
}

function issue(source: string, result: PromiseSettledResult<unknown>) {
  return result.status === 'rejected'
    ? {
        source,
        message: dashboardOperationalIssue(
          result.reason,
          `${source} data could not be loaded.`,
          `DashboardHomeAction.${source.toLowerCase().replaceAll(' ', '-')}`,
        ),
      }
    : null
}

/**
 * Run each query inside the promise, so one that throws before returning one -
 * `Product.count()` when commerce is off, where the model is not loaded and
 * `count` is undefined - is a rejected entry rather than a 500 for the page.
 * `Promise.allSettled([Product.count(), ...])` evaluated every call first.
 */
// eslint-disable-next-line pickier/no-unused-vars
export function settleEach<T extends readonly (() => unknown)[]>(queries: T): Promise<{ [K in keyof T]: PromiseSettledResult<Awaited<ReturnType<T[K]>>> }> {
  return Promise.allSettled(queries.map(query => Promise.resolve().then(query))) as never
}

type Settled = PromiseSettledResult<unknown>

export function formatHomeMoney(minorUnits: unknown, currency = 'USD'): string {
  const numeric = Number(minorUnits || 0)
  const code = String(currency || 'USD').trim().toUpperCase() || 'USD'

  try {
    return formatCurrency(Number.isFinite(numeric) ? numeric : 0, code, 'en-US')
  }
  catch {
    return formatCurrency(Number.isFinite(numeric) ? numeric : 0, 'USD', 'en-US')
  }
}

export function formatHomeRevenueSummary(totalsByCurrency: ReadonlyMap<string, number>): string {
  if (totalsByCurrency.size === 0)
    return formatHomeMoney(0, 'USD')

  if (totalsByCurrency.size === 1) {
    const [only] = totalsByCurrency.entries()
    return formatHomeMoney(only![1], only![0])
  }

  return [...totalsByCurrency.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([code, amount]) => formatHomeMoney(amount, code))
    .join(' / ')
}

/**
 * The headline numbers. Products, revenue and orders are commerce's, so with
 * commerce off they are left out rather than shown as "Unavailable" - there is
 * nothing to be unavailable.
 */
export function homeStats(
  results: { users: Settled, products?: Settled, revenue?: Settled, orders?: Settled },
  commerce: boolean,
): Array<{ label: string, value: string, color: string }> {
  const value = (result: Settled | undefined, format: (raw: unknown) => string) =>
    result?.status === 'fulfilled' ? format(result.value) : 'Unavailable'

  const stats = [{ label: 'Total Users', value: value(results.users, String), color: 'blue' }]
  if (commerce) {
    stats.push(
      { label: 'Products', value: value(results.products, String), color: 'green' },
      {
        label: 'Revenue',
        value: value(results.revenue, raw => typeof raw === 'string' ? raw : formatHomeMoney(raw)),
        color: 'orange',
      },
      { label: 'Orders', value: value(results.orders, String), color: 'red' },
    )
  }
  return stats
}

/** An order and a new account can have the same primary key. */
export function homeActivities(orders: readonly unknown[], users: readonly unknown[]) {
  return [
    ...orders.map(order => ({
      id: `order:${safeGet(order, 'id')}`,
      type: 'order',
      message: orderMessage(order),
      time: formatRelative(safeGet(order, 'created_at')),
      timestamp: String(safeGet(order, 'created_at', '')),
      user: 'Commerce',
      status: orderActivityStatus(safeGet(order, 'status')),
    })),
    ...users.map(user => ({
      id: `user:${safeGet(user, 'id')}`,
      type: 'user',
      message: `User ${safeGet(user, 'name') || `#${safeGet(user, 'id')}`} registered`,
      time: formatRelative(safeGet(user, 'created_at')),
      timestamp: String(safeGet(user, 'created_at', '')),
      user: 'System',
      status: 'success',
    })),
  ]
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
    .slice(0, 5)
    .map(activity => ({
      id: activity.id,
      type: activity.type,
      message: activity.message,
      time: activity.time,
      user: activity.user,
      status: activity.status,
    }))
}

export default new Action({
  name: 'DashboardHomeAction',
  description: 'Returns home dashboard data including stats, quick links, services, and recent activity.',
  method: 'GET',

  async handle() {
    const commerce = feature('commerce')
    const none = async () => null
    const healthResult = settleEach([() => checkApplicationHealth()] as const)
    const [
      userCount,
      productCount,
      orderCount,
      totalRevenue,
      recentOrders,
      recentUsers,
      requestMetrics,
    ] = await settleEach([
      () => User.count(),
      commerce ? () => Product.count() : none,
      commerce ? () => Order.count() : none,
      commerce
        ? async () => {
            const statusText = asText('status', getDatabaseDialect())
            const rows = await db
              .unsafe(`SELECT currency, SUM(total_amount) AS total FROM orders WHERE LOWER(COALESCE(${statusText}, '')) NOT IN ('cancelled', 'canceled', 'refunded') GROUP BY currency`)
              .execute() as Array<{ currency?: unknown, total?: unknown }>
            const totals = new Map<string, number>()

            for (const row of Array.isArray(rows) ? rows : []) {
              const code = String(row?.currency || 'USD').trim().toUpperCase() || 'USD'
              totals.set(code, (totals.get(code) ?? 0) + Number(row?.total || 0))
            }

            return formatHomeRevenueSummary(totals)
          }
        : none,
      commerce ? () => Order.orderBy('created_at', 'desc').limit(5).get() : async () => [],
      () => User.orderBy('created_at', 'desc').limit(5).get(),
      async () => {
        // A standalone developer dashboard may be open with the app's public
        // dashboard bundle off. Resolve the persisted model from its source.
        const Requests = await loadModel('Request')
        const [total, successful, failed, averageDuration] = await Promise.all([
          () => Requests.count(),
          () => Requests.where('status_code', '>=', 200).where('status_code', '<', 400).count(),
          () => Requests.where('status_code', '>=', 400).count(),
          () => Requests.avg('duration_ms'),
        ].map(query => Promise.resolve().then(query)))
        return summarizeHttpRequests({ total: Number(total), successful: Number(successful), failed: Number(failed), averageDuration: Number(averageDuration ?? 0) })
      },
    ] as const)

    const stats = homeStats({ users: userCount, products: productCount, revenue: totalRevenue, orders: orderCount }, commerce)

    const httpMetrics = requestMetrics.status === 'fulfilled' ? requestMetrics.value : []

    const [health] = await healthResult
    const services = health.status === 'fulfilled'
      ? Object.entries(health.value.checks).map(([name, check]) => {
          if (!check.ok) {
            dashboardOperationalIssue(
              check.message,
              'Dependency probe failed.',
              `DashboardHomeAction.health.${name}`,
            )
          }

          return serializeHealthCheck(name, check)
        })
      : []

    const activities = homeActivities(
      recentOrders.status === 'fulfilled' ? recentOrders.value : [],
      recentUsers.status === 'fulfilled' ? recentUsers.value : [],
    )

    const sources: Array<[string, PromiseSettledResult<unknown>]> = [
      ['Users', userCount],
      ['Products', productCount],
      ['Orders', orderCount],
      ['Revenue', totalRevenue],
      ['Recent orders', recentOrders],
      ['Recent users', recentUsers],
      ['HTTP metrics', requestMetrics],
    ]
    const issues = sources
      .map(([source, result]) => issue(source, result))
      .filter((entry): entry is { source: string, message: string } => entry !== null)

    if (health.status === 'rejected') {
      issues.push({
        source: 'System health',
        message: dashboardOperationalIssue(
          health.reason,
          'System health could not be loaded.',
          'DashboardHomeAction.health',
        ),
      })
    }

    // Which feature-backed sections exist, so the home page does not offer a
    // card for a section the sidebar has hidden and whose pages cannot load.
    // `feature()` is server-side only, and this component runs on the client.
    // See stacksjs/stacks#2928.
    const sections = { commerce, content: feature('cms'), marketing: feature('marketing') }

    return { stats, httpMetrics, services, activities, issues, sections }
  },
})
