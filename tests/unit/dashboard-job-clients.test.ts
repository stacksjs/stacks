import { afterEach, expect, test } from 'bun:test'
import { useJobs } from '../../storage/framework/defaults/functions/jobs'
import { useQueue } from '../../storage/framework/defaults/functions/queue'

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
  }) as typeof fetch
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
