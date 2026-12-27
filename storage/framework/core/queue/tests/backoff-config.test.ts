import type { JobBackoffConfig } from '../src/backoff'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import process from 'node:process'
import { backoffConfigDelayMs, backoffConfigSchedule, backoffSettings, retryDelaySeconds } from '../src/backoff'
import { RedisQueue } from '../src/drivers/redis'
import { onQueueEvent, raiseQueueError } from '../src/events'
import { scheduledDispatchOptions } from '../src/scheduler'
import { buildScheduledJobRow } from '../src/utils'

const exact = { jitter: { enabled: false } }
const delays = (config: JobBackoffConfig, tries = 4): number[] => Array.from({ length: tries }, (_, index) => backoffConfigDelayMs(config, index + 1, () => 0.5))
const spread = process.env.STACKS_QUEUE_RETRY_JITTER

beforeEach(() => { delete process.env.STACKS_QUEUE_RETRY_JITTER })
afterEach(() => {
  if (spread === undefined) delete process.env.STACKS_QUEUE_RETRY_JITTER
  else process.env.STACKS_QUEUE_RETRY_JITTER = spread
})

describe('backoffConfig', () => {
  test('each strategy', () => {
    expect(delays({ strategy: 'fixed', initialDelay: 5000, factor: 9, ...exact })).toEqual([5000, 5000, 5000, 5000])
    expect(delays({ strategy: 'linear', initialDelay: 5000, ...exact })).toEqual([5000, 10_000, 15_000, 20_000])
    expect(delays({ strategy: 'linear', initialDelay: 5000, factor: 3, ...exact })).toEqual([5000, 20_000, 35_000, 50_000])
    expect(delays({ strategy: 'exponential', initialDelay: 1000, ...exact })).toEqual([1000, 2000, 4000, 8000])
    expect(delays({ strategy: 'exponential', initialDelay: 1000, factor: 3, ...exact })).toEqual([1000, 3000, 9000, 27_000])
    expect(delays({ strategy: 'random', initialDelay: 1000, maxDelay: 9000, ...exact })).toEqual([5000, 5000, 5000, 5000])
    expect(delays({ strategy: 'random', initialDelay: 1000, factor: 5, ...exact })).toEqual([3000, 3000, 3000, 3000])
  })

  test('what is left out, or is no usable number, has a default', () => {
    expect(delays({ ...exact })).toEqual([1000, 2000, 4000, 8000])
    expect(delays({ initialDelay: Number.NaN, factor: -1, ...exact })).toEqual([1000, 2000, 4000, 8000])
    expect(delays({ initialDelay: 0, ...exact })).toEqual([0, 0, 0, 0])
  })

  test('nothing passes the maximum', () => {
    expect(delays({ initialDelay: 1000, maxDelay: 3000, ...exact })).toEqual([1000, 2000, 3000, 3000])
    expect(delays({ initialDelay: 5000, maxDelay: 3000, ...exact })).toEqual([3000, 3000, 3000, 3000])
    // Without one a doubling delay stops at what SQS can wait, not at Infinity.
    expect(backoffConfigDelayMs({ ...exact }, 5000)).toBe(43_200_000)
    expect(backoffConfigDelayMs({ initialDelay: 1000, maxDelay: 1000, jitter: { factor: 1 } }, 3, () => 1)).toBe(1000)
  })

  test('jitter moves a delay both ways, within its own limits', () => {
    const at = (jitter: JobBackoffConfig['jitter'], sample: number): number => backoffConfigDelayMs({ strategy: 'fixed', initialDelay: 1000, jitter }, 1, () => sample)
    expect([0, 0.5, 1].map(sample => at({}, sample))).toEqual([800, 1000, 1200])
    expect([0, 0.5, 1].map(sample => at({ enabled: true, factor: 0.5 }, sample))).toEqual([500, 1000, 1500])
    expect([0, 1].map(sample => at({ factor: 0.5, minDelay: 900, maxDelay: 1100 }, sample))).toEqual([900, 1100])
    expect(at({ factor: 7 }, 0)).toBe(0)
    expect([0, 1].map(sample => at({ enabled: false, factor: 0.5 }, sample))).toEqual([1000, 1000])
  })

  test('without a jitter block it is spread like a plain backoff', () => {
    const at = (sample: number): number => backoffConfigDelayMs({ strategy: 'fixed', initialDelay: 1000 }, 1, () => sample)
    expect([0, 1].map(at)).toEqual([1000, 1200])
    process.env.STACKS_QUEUE_RETRY_JITTER = '0'
    expect([0, 1].map(at)).toEqual([1000, 1000])
  })

  test('the schedule has one delay for each retry', () => {
    expect(backoffConfigSchedule({ initialDelay: 1000, ...exact }, 4)).toEqual([1000, 2000, 4000])
    expect(backoffConfigSchedule({ initialDelay: 1000, ...exact }, 1)).toEqual([1000])
    expect(backoffConfigSchedule({ initialDelay: 1000, ...exact }, 1e9)).toHaveLength(100)
  })
})

describe('which setting counts', () => {
  const config: JobBackoffConfig = { strategy: 'fixed', initialDelay: 7000, ...exact }

  test('the first source that has either, and there backoffConfig over backoff', () => {
    expect(backoffSettings(undefined, {}, { backoff: 5 })).toEqual({ backoff: 5 })
    expect(backoffSettings({ backoff: 5 }, { backoffConfig: config })).toEqual({ backoff: 5 })
    expect(backoffSettings({ backoffConfig: {} }, { backoffConfig: config })).toEqual({ backoffConfig: config })
    process.env.STACKS_QUEUE_RETRY_JITTER = '0'
    expect(retryDelaySeconds(backoffSettings({ backoff: 5, backoffConfig: config }), 1, undefined)).toBe(7)
    expect(retryDelaySeconds({ backoff: 5 }, 1, undefined)).toBe(5)
  })

  test('part of a second waits a whole one, and a longer Retry-After wins', () => {
    process.env.STACKS_QUEUE_RETRY_JITTER = '0'
    const quick = { backoffConfig: { initialDelay: 200, maxDelay: 1000, ...exact } }
    expect(retryDelaySeconds(quick, 1, undefined)).toBe(1)
    expect(retryDelaySeconds(quick, 1, { retryAfter: 60 })).toBe(60)
    expect(retryDelaySeconds({ backoffConfig: config }, 1, { retryAfter: 2 })).toBe(7)
  })

  test('a scheduled job takes it along', () => {
    expect(scheduledDispatchOptions({ backoff: 3, backoffConfig: config })).toMatchObject({ backoff: 3, backoffConfig: config })
    expect(JSON.parse(buildScheduledJobRow('Nightly', { queue: 'default', payload: {}, backoffConfig: config } as never).payload).options.backoffConfig).toEqual(config)
  })
})

describe('Redis', () => {
  function stub(config: Record<string, unknown> = {}): { queue: RedisQueue<unknown>, added: any[] } {
    const added: any[] = []
    const queue = Object.assign(Object.create(RedisQueue.prototype) as RedisQueue<unknown>, {
      config,
      queue: { add: async (_: unknown, options: unknown) => { added.push(options); return { opts: options } } },
    })
    return { queue, added }
  }

  test('a job is stored with the wait of every retry, in milliseconds', async () => {
    const { queue, added } = stub()
    await queue.add({}, { maxTries: 5, backoff: 9, backoffConfig: { initialDelay: 1000, maxDelay: 5000, ...exact } } as never)
    expect(added[0].backoff).toEqual([1000, 2000, 4000, 5000])
  })

  test('a job put back goes on with the schedule, however often', async () => {
    const { queue, added } = stub()
    let copy: any = await queue.add({}, { maxTries: 5, backoffConfig: { initialDelay: 1000, ...exact } } as never)
    const hold = async (attemptsMade: number): Promise<void> => { copy = await queue.requeue(copy, { delaySeconds: 1, attemptsMade, maxAttempts: 5, data: {} }) }
    await hold(1)
    await hold(1)
    await hold(1)
    await hold(3)
    await hold(3)
    expect(added.map(options => [options.attempts, options.backoff])).toEqual([
      [5, [1000, 2000, 4000, 8000]],
      [4, [2000, 4000, 8000]],
      [4, [2000, 4000, 8000]],
      [4, [2000, 4000, 8000]],
      [2, [8000]],
      [2, [8000]],
    ])
  })

  test('bun-queue does not give a job up before its own tries are used', async () => {
    const { queue, added } = stub({ defaultDeadLetterOptions: { enabled: true, queueSuffix: '-dead' } })
    await queue.add({}, { maxTries: 5 } as never)
    await queue.add({}, { maxTries: 3 } as never)
    expect(added.map(options => options.deadLetter)).toEqual([{ enabled: true, queueSuffix: '-dead', maxRetries: 5 }, undefined])
  })

  test('a stalled job, a pause and a resume are raised', async () => {
    const seen: string[] = []
    const stops = (['job:stalled', 'queue:paused', 'queue:resumed'] as const).map(event => onQueueEvent(event, (payload) => { seen.push(`${event} ${payload.queueName} ${payload.jobId ?? ''}`.trim()) }))
    // Nothing listens on port 1: bun-queue reports that by itself.
    const queue = new RedisQueue('events', { driver: 'redis', redis: { url: 'redis://127.0.0.1:1' } })
    try {
      queue.getQueue().events.emitJobStalled('7')
      Object.assign(queue.getQueue(), { pause: async () => {}, resume: async () => {} })
      await queue.pause()
      await queue.resume()
      expect(seen).toEqual(['job:stalled events 7', 'queue:paused events', 'queue:resumed events'])
    }
    finally {
      stops.forEach(stop => stop())
      await Promise.race([queue.close().catch(() => {}), Bun.sleep(500)])
    }
  })
})

test('queue:error is raised at most once a minute for each queue', async () => {
  const seen: string[] = []
  const stop = onQueueEvent('queue:error', (payload) => { seen.push(`${payload.queueName} ${payload.error?.message}`) })
  try {
    const now = Date.now()
    await raiseQueueError('mail', new Error('gone'), now)
    await raiseQueueError('mail', new Error('gone'), now + 59_000)
    await raiseQueueError('reports', 'refused', now + 59_000)
    await raiseQueueError('mail', new Error('still gone'), now + 60_000)
    expect(seen).toEqual(['mail gone', 'reports refused', 'mail still gone'])
  }
  finally { stop() }
})
