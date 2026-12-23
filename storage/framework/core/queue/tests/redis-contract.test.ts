import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createRedisCache } from '@stacksjs/cache'
import { RedisQueue } from '../src/drivers/redis'
import { RateLimited, runJobMiddleware } from '../src/middleware'

const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379/0'
const queue = new RedisQueue<{ contract: string }>(`stacks-protocol-${process.pid}`, {
  driver: 'redis',
  redis: { url: redisUrl },
})

beforeAll(async () => {
  expect(await queue.ping()).toBe(true)
  await queue.empty()
})

afterAll(async () => {
  await queue.empty()
  await queue.close()
})

describe('Redis queue contract', () => {
  test('enqueues, looks up, counts, and removes a live Redis job', async () => {
    const added = await queue.add({ contract: 'live-redis' }, { maxTries: 1 })
    expect(added.id).toBeTruthy()

    const stored = await queue.getJob(added.id)
    expect(stored?.data).toEqual({ contract: 'live-redis' })

    const counts = await queue.getJobCounts()
    expect(counts.waiting).toBeGreaterThanOrEqual(1)

    await queue.removeJob(added.id)
    expect(await queue.getJob(added.id)).toBeNull()
  })

  // stacksjs/stacks#3572: bun-queue's stalled-job checker reads the lease from
  // the job's stored options, in milliseconds, in whichever process checks.
  test('stores a job\'s lease where the stalled-job checker reads it', async () => {
    const added = await queue.add({ contract: 'leased' }, { maxTries: 1, lease: { ttlSeconds: 90 } })
    const stored = await queue.getJob(added.id)
    expect(stored?.opts.lease).toBe(90_000)
    await queue.removeJob(added.id)
  })

  // A long job on a live worker is heartbeated, so it runs once.
  test('runs a job longer than its lease exactly once', async () => {
    const worker = new RedisQueue<{ contract: string }>(`stacks-lease-${process.pid}`, {
      driver: 'redis',
      redis: { url: redisUrl },
      stalledJobCheckInterval: 100,
    } as ConstructorParameters<typeof RedisQueue>[1])
    try {
      await worker.empty()
      let runs = 0
      let done = false
      worker.process(1, async () => {
        runs++
        await Bun.sleep(2_500)
        done = true
      })
      await worker.add({ contract: 'long' }, { maxTries: 1, lease: { ttlSeconds: 1 } })
      for (let i = 0; i < 60 && !done; i++) await Bun.sleep(100)
      await Bun.sleep(300)
      expect(done).toBe(true)
      expect(runs).toBe(1)
    }
    finally {
      await worker.empty()
      await worker.close()
    }
  }, 15_000)

  test('two workers counting in one Redis share a rate limit', async () => {
    const prefix = `stacks-rate-${process.pid}-${Date.now()}`
    const stores = [createRedisCache({ url: redisUrl, prefix }), createRedisCache({ url: redisUrl, prefix })]
    let ran = 0
    try {
      await Promise.allSettled(stores.flatMap((store) => {
        const limit = RateLimited('mail-api', { maxAttempts: 5, decaySeconds: 60, store })
        return Array.from({ length: 10 }, () => runJobMiddleware(
          [limit],
          { jobName: 'Mail', payload: {}, attempt: 1, maxTries: 1, queue: 'default' },
          () => { ran++ },
        ))
      }))
      expect(ran).toBe(5)
    }
    finally {
      await stores[0]!.del(await stores[0]!.keys('mail-api*'))
      await Promise.all(stores.map(store => store.close()))
    }
  }, 15_000)
})
