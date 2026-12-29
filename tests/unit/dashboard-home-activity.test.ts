import { expect, test } from 'bun:test'
import { homeActivities } from '../../storage/framework/defaults/app/Actions/Dashboard/DashboardHomeAction'
import { useDashboard } from '../../storage/framework/defaults/functions/dashboard'

test('recent activity keeps an order distinct from a user and follows the order through refunds and new arrivals', async () => {
  const original = globalThis.fetch
  const order = { id: 7, created_at: '2026-01-02T12:00:00Z', status: 'PAID', currency: 'EUR', total_amount: 759 }
  const users = [{ id: 7, created_at: '2026-01-01T12:00:00Z', name: 'Sam' }]
  const orders = [order]
  const dashboard = useDashboard()
  globalThis.fetch = (async () => Response.json({ activities: homeActivities(orders, users) })) as typeof fetch

  try {
    await dashboard.fetchAll()
    const initial = dashboard.recentActivity.value
    expect(initial.map(item => item.id)).toEqual(['order:7', 'user:7'])
    expect(initial[0]?.title).toContain('€7.59')
    expect(initial[0]?.status).toBe('success')

    order.status = 'REFUNDED'
    orders.unshift({ ...order, id: 8, status: 'PAID', created_at: '2026-01-03T12:00:00Z' })
    await dashboard.fetchRecentActivity()
    const refreshed = dashboard.recentActivity.value
    expect(refreshed.map(item => item.id)).toEqual(['order:8', 'order:7', 'user:7'])
    expect(refreshed[1]?.status).toBe('warning')
    expect(refreshed[1]?.title).toContain('(refunded)')
  }
  finally {
    globalThis.fetch = original
  }
})

test('an order still on its way is news, not a success, and its status reads as words', () => {
  const order = (id: number, status: string) => ({ id, status, created_at: `2026-02-0${id}T12:00:00Z`, total_amount: 500, currency: 'USD' })
  const feed = homeActivities([order(1, 'DELIVERED'), order(2, 'OUT_FOR_DELIVERY'), order(3, 'CANCELED')], [])

  expect(feed.map(item => item.status)).toEqual(['warning', 'info', 'success'])
  expect(feed[1]?.message).toBe('Order #2 - $5.00 (out for delivery)')
})

test('the feed merges the latest five ORM records without keying by name or visible text', () => {
  function account(id: number) {
    const fields: Record<string, unknown> = { id, name: 'Sam', created_at: `2026-02-0${id}T12:00:00Z` }
    return { get: (field: string) => fields[field] }
  }

  const orders = [{ id: 4, created_at: '2026-02-04T13:00:00Z', status: 'PAID', total_amount: 500, currency: 'USD' }]
  const feed = homeActivities(orders, [1, 2, 3, 4, 5].map(account))
  expect(feed.map(item => item.id)).toEqual(['user:5', 'order:4', 'user:4', 'user:3', 'user:2'])
  expect(feed[0]?.message).toBe('User Sam registered')
  expect(feed[2]?.message).toBe(feed[0]?.message)
  expect(feed[1]?.message).toContain('$5.00')
})
