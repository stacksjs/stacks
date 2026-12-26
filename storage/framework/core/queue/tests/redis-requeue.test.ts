import { expect, test } from 'bun:test'
import { backoffDelayMs, RedisQueue, remainingBackoff } from '../src/drivers/redis'

test('a job put back on the queue keeps the options it was dispatched with', async () => {
  const added: Array<{ data: unknown, options: Record<string, unknown> }> = []
  const queue = Object.assign(Object.create(RedisQueue.prototype) as RedisQueue<unknown>, {
    queue: { add: async (data: unknown, options: Record<string, unknown>) => { added.push({ data, options }) } },
  })
  const opts = { attempts: 5, backoff: [1000, 2000, 3000], priority: 7, timeout: 90_000, lease: 120_000, delay: 60_000, jobId: 'first', dependsOn: 'other' }

  await queue.requeue({ opts } as never, { delaySeconds: 30, attemptsMade: 2, maxAttempts: 5, data: { n: 1 } })
  expect(added).toEqual([{ data: { n: 1 }, options: { attempts: 3, backoff: [3000], priority: 7, timeout: 90_000, lease: 120_000, delay: 30_000, jobId: undefined, dependsOn: undefined } }])

  await queue.requeue({ opts } as never, { delaySeconds: 0, attemptsMade: 5, maxAttempts: 5, data: {} })
  expect(added[1]!.options).toMatchObject({ attempts: 1, delay: undefined })
})

test('the backoff schedule goes on from the tries already used', () => {
  expect(remainingBackoff([1, 2, 3], 0)).toEqual([1, 2, 3])
  expect(remainingBackoff([1, 2, 3], 1)).toEqual([2, 3])
  expect(remainingBackoff([1, 2, 3], 9)).toEqual([3])
  expect(remainingBackoff({ type: 'exponential', delay: 1000 }, 2)).toEqual({ type: 'exponential', delay: 4000 })
  expect(remainingBackoff({ type: 'fixed', delay: 1000 }, 2)).toEqual({ type: 'fixed', delay: 1000 })
  expect(remainingBackoff(undefined, 2)).toBeUndefined()

  // The next wait is the same whether the job stayed or was put back.
  for (const backoff of [[1, 2, 3], { type: 'exponential' as const, delay: 1000 }, { type: 'fixed' as const, delay: 1000 }])
    expect(backoffDelayMs(remainingBackoff(backoff, 2), 1)).toBe(backoffDelayMs(backoff, 3))
  expect(backoffDelayMs([], 1)).toBe(0)
  expect(backoffDelayMs(undefined, 1)).toBe(0)
})
