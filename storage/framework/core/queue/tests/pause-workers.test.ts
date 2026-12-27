import { describe, expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { MemoryStore, Queue } from '@stacksjs/bun-queue'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'
import { RedisQueue } from '../src/drivers/redis'

/**
 * `pauseQueue()` and the circuit breaker were asked about by the database
 * worker alone: Redis, SQS and memory workers went on taking jobs from a paused
 * queue, and told the breaker nothing.
 */
async function run(driver: string, env: Record<string, string> = {}): Promise<void> {
  await withDisposableDatabase('sqlite', async (database) => {
    const jobs = join(database.directory, 'app/Jobs')
    await mkdir(jobs, { recursive: true })
    await mkdir(join(database.directory, 'config'), { recursive: true })
    await writeFile(join(database.directory, 'config/queue.ts'), `export default { default: '${driver}', connections: { redis: { driver: 'redis', prefix: 'pause-workers-${process.pid}', redis: { url: process.env.REDIS_URL } } } }`)
    await writeFile(join(jobs, 'Quick.ts'), `export default { name: 'Quick', tries: 1, handle(payload) { globalThis.pauseRan(payload.name) } }`)
    await writeFile(join(jobs, 'Slow.ts'), `export default { name: 'Slow', tries: 1, async handle() { globalThis.pauseRan('slow'); await globalThis.pauseGate } }`)
    await writeFile(join(jobs, 'Failing.ts'), `export default { name: 'Failing', tries: 1, handle() { throw new Error('always') } }`)
    assertIsolatedOk(await runIsolated(`${import.meta.dir}/fixtures/pause-workers.ts`, {
      cwd: database.directory,
      env: {
        ...database.env,
        APP_ENV: 'test',
        QUEUE_DRIVER: driver,
        AWS_REGION: 'us-east-1',
        AWS_ACCESS_KEY_ID: 'test',
        AWS_SECRET_ACCESS_KEY: 'test',
        AWS_ACCOUNT_ID: '000000000000',
        ...env,
      },
      envFile: false,
      preload: [],
      timeoutMs: 40_000,
    }), `paused queue OK (${driver})`)
  })
}

describe('a paused queue', () => {
  test('database', () => run('database'), 50_000)
  test('memory', () => run('memory'), 50_000)
  test('sqs', () => run('sqs'), 50_000)
  test('redis, without a server', () => run('redis', { PAUSE_FAKE_REDIS: '1' }), 50_000)
  test.skipIf(!process.env.REDIS_URL)('redis, against REDIS_URL', () => run('redis', { REDIS_URL: process.env.REDIS_URL! }), 50_000)

  test('holds and releases the poller of bun-queue itself', async () => {
    const bunQueue = new Queue<{ n: number }>('hold', { driver: 'memory', memory: { store: new MemoryStore() }, logLevel: 'silent' })
    const queue = Object.assign(Object.create(RedisQueue.prototype), { queue: bunQueue }) as RedisQueue
    const ran: number[] = []
    const ranAll = async (count: number) => {
      for (let i = 0; i < 200 && ran.length < count; i++)
        await Bun.sleep(10)
      return ran
    }

    try {
      bunQueue.process(1, async (job) => { ran.push(job.data.n) })
      await bunQueue.add({ n: 1 })
      expect(await ranAll(1)).toEqual([1])

      queue.holdWorker()
      queue.holdWorker()
      await bunQueue.add({ n: 2 })
      await bunQueue.add({ n: 3 })
      await Bun.sleep(250)
      expect(ran).toEqual([1])

      // The worker's loop releases on every pass, not only on the first.
      for (let i = 0; i < 20; i++)
        queue.releaseWorker()
      expect(await ranAll(3)).toEqual([1, 2, 3])
      await Bun.sleep(150)
      expect(ran).toEqual([1, 2, 3])
    }
    finally {
      await bunQueue.close()
    }
  })
})
