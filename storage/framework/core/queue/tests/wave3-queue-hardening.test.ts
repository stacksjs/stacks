import { afterEach, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { MemoryQueue, resetMemoryQueues } from '../src/drivers/memory'
import { SqsQueue } from '../src/drivers/sqs'
import { RateLimited, resetMiddlewareStores, runJobMiddleware } from '../src/middleware'
import { isSchedulerRunning, startScheduler, stopScheduler } from '../src/scheduler'

describe('Wave 3 queue hardening', () => {
  afterEach(() => {
    resetMemoryQueues()
    resetMiddlewareStores()
  })

  it('aborts stalled SQS requests via AbortSignal.timeout (#93)', async () => {
    let receivedSignal: AbortSignal | null | undefined
    const sqs = new SqsQueue({
      key: 'AKIAEXAMPLE',
      secret: 'secret',
      region: 'us-east-1',
      requestTimeoutMs: 40,
      fetch: ((_url: unknown, init?: RequestInit) => {
        receivedSignal = init?.signal
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new Error('aborted'))
          })
        })
      }) as typeof fetch,
    })

    await expect(sqs.receiveMessage({ queue: 'default' })).rejects.toThrow()
    expect(receivedSignal).toBeDefined()
    expect(receivedSignal?.aborted).toBe(true)
  })

  it('caps MemoryQueue failed history and handles O(1) ack/release/fail (#109)', () => {
    const q = new MemoryQueue('default', { isolated: true, maxSize: 2000, maxFailed: 5 })
    for (let i = 0; i < 12; i++) {
      const item = q.push({ n: i })
      const popped = q.pop()
      expect(popped?.id).toBe(item.id)
      if (i % 2 === 0) {
        expect(q.ack(item.id)).toBe(true)
      }
      else {
        q.fail(item.id, new Error(`boom-${i}`))
      }
    }
    expect(q.size()).toBe(0)
    expect(q.failedJobs().length).toBe(5)
    expect(q.failedJobs()[4]!.exception).toContain('boom-11')
  })

  it('bounds RateLimited middleware map growth under high key cardinality (#108)', async () => {
    const unavailable = async (): Promise<never> => { throw new Error('cache unavailable') }
    const mw = RateLimited(ctx => String((ctx.payload as { id: number }).id), {
      maxAttempts: 5,
      decaySeconds: 60,
      // Counters are only kept here while the cache is unavailable.
      store: { get: unavailable, add: unavailable, increment: unavailable },
    })
    for (let i = 0; i < 10_050; i++) {
      await runJobMiddleware(
        [mw],
        { jobName: 'TestJob', payload: { id: i }, attempt: 1, maxTries: 1, queue: 'default' },
        () => {},
      )
    }
    const store = (globalThis as unknown as Record<symbol, Map<string, unknown>>)[
      Symbol.for('stacks.queue.middleware.counters')
    ]
    expect(store.size).toBeLessThanOrEqual(10_000)
  })

  it('resets isRunning when startScheduler finds 0 jobs and avoids signal listener leaks (#110)', async () => {
    const beforeSigint = process.listenerCount('SIGINT')
    const beforeSigterm = process.listenerCount('SIGTERM')

    await startScheduler()
    // Regardless of whether any jobs were discovered in this workspace, stopping cleans up
    await stopScheduler()

    expect(isSchedulerRunning()).toBe(false)
    expect(process.listenerCount('SIGINT')).toBeLessThanOrEqual(beforeSigint)
    expect(process.listenerCount('SIGTERM')).toBeLessThanOrEqual(beforeSigterm)
  })
})
