import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { useDashboard } from './dashboard'

describe('dashboard home composable', () => {
  test('starts empty instead of inventing healthy zero-value data', () => {
    const dashboard = useDashboard()

    expect(dashboard.stats.value).toEqual([])
    expect(dashboard.httpMetrics.value).toEqual([])
    expect(dashboard.recentActivity.value).toEqual([])
    expect(dashboard.systemHealth.value).toEqual([])
    expect(dashboard.issues.value).toEqual([])
  })

  test('uses the guarded canonical home endpoint', () => {
    // Read next to this file, not from the working directory: the same path
    // relative to cwd only exists when the suite is run from the framework
    // root, and resolves to nothing from the package it lives in.
    const source = readFileSync(resolve(import.meta.dir, 'dashboard.ts'), 'utf8')

    expect(source).toContain("dashboardApi<DashboardHomeResponse>('/api/dashboard/home')")
    expect(source).not.toContain('defaultStats')
    expect(source).not.toContain('defaultHealth')
    expect(source).not.toContain('resolveApiBaseUrl')
    expect(source).not.toContain('/dashboard/stats')
  })
})

async function withHomeRequests(run: (dashboard: ReturnType<typeof useDashboard>) => Promise<void>) {
  const original = globalThis.fetch
  let request = 0
  globalThis.fetch = (async () => {
    const id = ++request
    return Response.json({
      stats: [{ label: 'Orders', value: String(id) }],
      sections: { commerce: true },
      activities: [{ id: 'order:' + id, type: 'order', message: 'Activity ' + id, time: 'just now', status: 'success' }],
      services: [{ name: 'Service ' + id }],
      issues: [{ message: 'Issue ' + id }],
    })
  }) as unknown as typeof fetch
  try {
    await run(useDashboard())
  }
  finally {
    globalThis.fetch = original
  }
}

test('a panel refresh during initial load keeps the other cards and finishes loading', () => withHomeRequests(async (dashboard) => {
  await Promise.all([dashboard.fetchAll(), dashboard.fetchRecentActivity()])
  expect(dashboard.isLoading.value).toBe(false)
  expect(dashboard.stats.value[0]?.value).toBe('1')
  expect(dashboard.recentActivity.value[0]?.title).toBe('Activity 2')
  expect(dashboard.issues.value[0]?.message).toBe('Issue 2')
}))

test('concurrent panel refreshes each update their own cards and preserve the newest issues', () => withHomeRequests(async (dashboard) => {
  await Promise.all([dashboard.fetchDashboardStats(), dashboard.fetchRecentActivity(), dashboard.fetchSystemHealth()])
  expect(dashboard.stats.value[0]?.value).toBe('1')
  expect(dashboard.recentActivity.value[0]?.title).toBe('Activity 2')
  expect(dashboard.systemHealth.value[0]?.name).toBe('Service 3')
  expect(dashboard.issues.value[0]?.message).toBe('Issue 3')
}))

test('a failed reload clears obsolete sections and keeps a newer health update', () => withHomeRequests(async (dashboard) => {
  await dashboard.fetchAll()
  const pending = Promise.withResolvers<Response>()
  const respond = globalThis.fetch
  globalThis.fetch = (() => pending.promise) as unknown as typeof fetch
  const reload = dashboard.retry()
  globalThis.fetch = respond
  await dashboard.fetchSystemHealth()
  pending.reject(new Error('offline'))
  await expect(reload).rejects.toThrow('offline')
  expect(dashboard.sections.value).toEqual({})
  expect(dashboard.systemHealth.value[0]?.name).toBe('Service 2')
  expect(dashboard.issues.value[0]?.message).toBe('Issue 2')
}))
