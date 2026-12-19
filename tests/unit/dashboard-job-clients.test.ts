import { afterEach, expect, test } from 'bun:test'
import { fetchJob, fetchJobs, useJobs } from '../../storage/framework/defaults/functions/jobs'
import { fetchDashboardQuery } from '../../storage/framework/defaults/functions/queries'
import { useQueue } from '../../storage/framework/defaults/functions/queue'
import { useRealtimeStats } from '../../storage/framework/defaults/functions/realtime'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

function respond(...responses: (Response | Promise<Response>)[]) {
  const requests: { path: string, signal?: AbortSignal | null }[] = []
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ path: String(url), signal: init?.signal })
    const response = responses.shift()
    if (!response)
      throw new Error('Unexpected request')
    return response
  }) as unknown as typeof fetch
  return requests
}

test('a refused retry never reloads the dashboard as if it succeeded', async () => {
  const refused = () => Response.json({ success: false, count: 0, message: 'Retry unavailable' })
  const requests = respond(refused(), refused(), refused())
  const jobs = useJobs()
  await jobs.retryJob('failed-12')
  expect(jobs.error.value).toBe('Failed to retry job failed-12.')
  await jobs.retryFailedJobs()
  expect(jobs.error.value).toBe('Failed to retry failed jobs.')
  const queue = useQueue()
  await queue.retryFailedJobs()
  expect(queue.error.value).toBe('Failed to retry failed jobs.')
  expect(requests).toHaveLength(3)
})

function page(total: number) {
  return Response.json({ data: [{ id: `job-${total}`, source: 'job', recordId: String(total) }], total })
}

test('a superseded history request cannot overwrite a newer page, error or loading state', async () => {
  const slow = Promise.withResolvers<Response>()
  const pending = Promise.withResolvers<Response>()
  const requests = respond(slow.promise, pending.promise, page(3))
  const jobs = useJobs()
  const first = jobs.fetchJobs()
  const second = jobs.fetchJobs({ page: 2 })
  slow.resolve(Response.json({}, { status: 422 }))
  await first
  expect(jobs.error.value).toBeNull()
  expect(jobs.isLoading.value).toBe(true)
  await jobs.fetchJobs({ search: 'mail' })
  pending.resolve(page(50))
  await second
  expect(jobs.jobs.value[0]?.id).toBe('job-3')
  expect(jobs.totalJobs.value).toBe(3)
  expect(jobs.isLoading.value).toBe(false)
  expect(requests[1]?.signal?.aborted).toBe(true)
})

test('single and bulk retries refresh the current page with its original filter values', async () => {
  const ok = () => Response.json({ success: true, count: 1 })
  const requests = respond(page(40), ok(), page(39), ok(), page(38))
  const filters = { queue: 'a+b', status: 'failed', page: 2, perPage: 10, search: 'invoice' }
  const jobs = useJobs()
  await jobs.fetchJobs(filters)
  filters.queue = 'mutated'
  await jobs.retryJob('failed-12')
  await jobs.retryFailedJobs()
  expect(requests[2]?.path).toBe('/api/dashboard/jobs?page=2&per_page=10&queue=a%2Bb&status=failed&search=invoice')
  expect(requests[4]?.path).toBe(requests[2]?.path)
})

function stats(totalJobs: number) {
  return Response.json({ stats: { totalJobs }, queues: [], queueConnected: true })
}

test('queue refreshes keep the newest stats and worker snapshots independently', async () => {
  const firstStats = Promise.withResolvers<Response>()
  const firstWorkers = Promise.withResolvers<Response>()
  respond(firstStats.promise, firstWorkers.promise, stats(3), Response.json({ data: [{ id: 'current' }] }))
  const queue = useQueue()
  const previous = queue.fetchAll()
  await Promise.all([queue.fetchStats(), queue.fetchWorkers()])
  firstStats.resolve(stats(1))
  firstWorkers.resolve(Response.json({ data: [{ id: 'previous' }] }))
  await previous
  expect(queue.stats.value.totalJobs).toBe(3)
  expect(queue.workers.value[0]?.id).toBe('current')
})

test('a failed queue read waits for its sibling and cannot end a newer refresh', async () => {
  const slow = Promise.withResolvers<Response>()
  const next = Promise.withResolvers<Response>()
  const refused = () => Response.json({}, { status: 422 })
  respond(refused(), slow.promise, next.promise, Response.json({ data: [] }), refused(), Response.json({ data: [{ id: 'available' }] }))
  const queue = useQueue()
  const previous = queue.fetchAll()
  await Bun.sleep(0)
  expect(queue.isLoading.value).toBe(true)
  const current = queue.fetchAll()
  slow.resolve(Response.json({ data: [] }))
  await previous
  expect(queue.isLoading.value).toBe(true)
  expect(queue.error.value).toBeNull()
  next.resolve(stats(2))
  await current
  await queue.fetchAll()
  expect(queue.error.value).toBe('Failed to load queue data.')
  expect(queue.workers.value[0]?.id).toBe('available')
  expect(queue.isLoading.value).toBe(false)
})

test('late realtime responses cannot restore obsolete event counts', async () => {
  const slow = Promise.withResolvers<Response>()
  const snapshot = (recordedEvents: number) => Response.json({ overview: { recordedEvents, successRate: 100 } })
  respond(slow.promise, snapshot(12))
  const realtime = useRealtimeStats()
  const previous = realtime.fetchStats()
  await realtime.fetchStats()
  slow.resolve(snapshot(3))
  await previous
  expect(realtime.stats.value.connectionsTriggered).toBe(12)
})

test('a deleted query reaches the empty detail state while other failures remain errors', async () => {
  respond(Response.json({}, { status: 404 }), Response.json({}, { status: 422 }))
  expect(await fetchDashboardQuery('12')).toBeNull()
  await expect(fetchDashboardQuery('x')).rejects.toMatchObject({ status: 422 })
})

test('invalid job rows cannot replace valid history or supply the wrong retry target', async () => {
  respond(page(3), Response.json({ data: [null], total: 12 }), Response.json({ job: { id: 'failed-4', source: 'failed', recordId: '4' } }))
  const jobs = useJobs()
  await jobs.fetchJobs()
  await jobs.fetchJobs()
  expect(jobs.error.value).toBe('Failed to load job history.')
  expect(jobs.totalJobs.value).toBe(3)
  expect(jobs.jobs.value[0]?.id).toBe('job-3')
  await expect(fetchJob('failed-3')).rejects.toThrow('Invalid job')
})

test('fractional and nonfinite paging inputs cannot produce invalid job offsets', async () => {
  const requests = respond(page(1), page(1))
  await fetchJobs({ page: 2.7, perPage: 12.5 })
  await fetchJobs({ page: Number.POSITIVE_INFINITY, perPage: Number.NaN })
  expect(requests[0]?.path).toBe('/api/dashboard/jobs?page=2&per_page=12')
  expect(requests[1]?.path).toBe('/api/dashboard/jobs')
})

test('the job history server list preserves filters and cancellation while validating rows', async () => {
  const requests = respond(page(1), Response.json({ total: 1, data: [{ id: 'broken' }] }))
  const query = new URLSearchParams('queue=emails&search=report&page=3&per_page=20')
  const controller = new AbortController()
  const pending = fetchJobs(query, controller.signal)
  controller.abort()
  expect(requests[0]?.path).toEndWith(`/api/dashboard/jobs?${query}`)
  expect(requests[0]?.signal?.aborted).toBe(true)
  await pending
  await expect(fetchJobs(query)).rejects.toThrow('Invalid job history')
})

test('query details reject missing rows in a success envelope and nonnumeric durations', async () => {
  respond(Response.json({}), Response.json({ query: { id: 3, query: 'SELECT 1', duration: '1' } }), Response.json({ query: null }))
  await expect(fetchDashboardQuery('3')).rejects.toThrow('Invalid query')
  await expect(fetchDashboardQuery('3')).rejects.toThrow('Invalid query')
  expect(await fetchDashboardQuery('3')).toBeNull()
})

test('query details require a matching positive decimal identifier', async () => {
  for (const id of [true, [3], '0x3', '3e0', -3, 0]) {
    respond(Response.json({ query: { id, query: 'SELECT 1', duration: 1 } }))
    await expect(fetchDashboardQuery(String(Number(id)))).rejects.toThrow('Invalid query')
  }
  respond(Response.json({ query: { id: '3', query: 'SELECT 1', duration: 1 } }))
  expect(await fetchDashboardQuery('3')).toMatchObject({ id: '3' })
})
