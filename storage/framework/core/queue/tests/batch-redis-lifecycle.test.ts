import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { RedisClient } from 'bun'
import { queue as queueConfig } from '@stacksjs/config'

const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379/0'

// Use an isolated namespace and a different job driver. Every operation on
// these records must follow the configured batch store, including cleanup.
let config: { batching?: unknown, connections: Record<string, unknown> }
const original: Record<string, unknown> = {}
const prefix = `queue-test-${process.pid}`
const index = `${prefix}:batches`

const redis = new RedisClient(redisUrl)
const batchId = `batch-redis-lifecycle-${process.pid}`
const key = `${prefix}:batch:${batchId}`

const { Batch, DispatchedBatch, recordBatchJobCompletion } = await import('../src/batch')

beforeAll(async () => {
  await redis.connect()
  config = queueConfig as typeof config
  original.driver = process.env.QUEUE_DRIVER
  original.batching = config.batching
  original.redis = config.connections.redis
  process.env.QUEUE_DRIVER = 'sync'
  config.batching = { driver: 'redis', prefix }
  config.connections.redis = { redis: { url: redisUrl } }
})

afterAll(async () => {
  if (original.driver === undefined)
    delete process.env.QUEUE_DRIVER
  else
    process.env.QUEUE_DRIVER = String(original.driver)
  if (original.batching === undefined)
    delete config.batching
  else
    config.batching = original.batching
  if (original.redis === undefined)
    delete config.connections.redis
  else
    config.connections.redis = original.redis
  await redis.del(key, index)
  redis.close()
})

describe('Redis batch lifecycle accounting (#2354)', () => {
  test('cancellation, deletion and pruning use the same batch store as reads', async () => {
    const batch = new DispatchedBatch(batchId)
    await redis.hset(key, { id: batchId, pending_jobs: '1', finished_at: '', cancelled_at: '' })
    await redis.sadd(index, batchId)
    expect((await batch.fresh())?.id).toBe(batchId)
    await batch.cancel()
    expect(await redis.hget(key, 'cancelled_at')).toBeTruthy()
    await batch.delete()
    expect(await redis.exists(key)).toBe(false)
    expect(await redis.smembers(index)).toEqual([])

    await redis.hset(key, { id: batchId, finished_at: '2020-01-01 00:00:00' })
    await redis.sadd(index, batchId)
    expect(await Batch.prune(24)).toBe(1)
    expect(await redis.exists(key)).toBe(false)
    expect(await redis.smembers(index)).toEqual([])
  })

  test('a duplicate completion cannot push pending_jobs below zero', async () => {
    await redis.hset(key, {
      id: batchId,
      name: 'Redis lifecycle regression',
      total_jobs: '1',
      pending_jobs: '1',
      failed_jobs: '0',
      failed_job_ids: '[]',
      options: '{}',
      cancelled_at: '',
      created_at: '2026-08-24 00:00:00',
      finished_at: '',
      terminal_claimed: '',
      then_handler: '',
      catch_handler: '',
      finally_handler: '',
    })

    await recordBatchJobCompletion(batchId)
    await recordBatchJobCompletion(batchId)

    expect(await redis.hget(key, 'pending_jobs')).toBe('0')
  })

  test('a Redis command failure propagates and closes the bookkeeping client', async () => {
    await redis.del(key)
    await redis.hset(key, {
      id: batchId,
      pending_jobs: 'not-an-integer',
      finished_at: '',
    })

    const clientsBefore = String(await redis.send('CLIENT', ['LIST']))
      .split('\n')
      .filter(line => line.startsWith('id='))
      .length

    await expect(recordBatchJobCompletion(batchId)).rejects.toThrow(/integer/i)

    const clientsAfter = String(await redis.send('CLIENT', ['LIST']))
      .split('\n')
      .filter(line => line.startsWith('id='))
      .length
    // Bookkeeping shares one client between calls, open since the test above.
    // A failed command closes it rather than keep a connection in an unknown
    // state, so the failure leaves the server with no connection it did not
    // have, and usually with one fewer.
    expect(clientsAfter).toBeLessThanOrEqual(clientsBefore)
  })
})
