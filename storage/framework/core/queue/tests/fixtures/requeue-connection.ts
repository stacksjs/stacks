import assert from 'node:assert/strict'
import { mock } from 'bun:test'

// Redis and SQS, with the driver's edge replaced: what reaches the queue, what
// reaches failed_jobs, and what a retry sends back.
const connection = process.env.QUEUE_DRIVER as 'redis' | 'sqs'
const sent: Array<{ queue: string, envelope: any, options: any }> = []
let refuse = false
let handler: ((job: any) => Promise<void>) | undefined

function accept(queue: string, envelope: any, options: any): void {
  if (refuse)
    throw new Error('queue unreachable')
  sent.push({ queue, envelope, options })
}

mock.module('../../src/drivers/redis', () => ({
  RedisQueue: class {
    process(_: number, fn: typeof handler): void { handler = fn }
    async close(): Promise<void> {}
  },
  sharedRedisQueue: (queue: string) => ({
    add: async (envelope: any, options: any) => accept(queue, envelope, options),
    getJobs: async (status: string) => status === 'delayed' ? sent.map(item => ({ data: item.envelope })) : [],
  }),
  closeSharedRedisQueues: async () => {},
}))
mock.module('../../src/drivers/sqs', () => ({
  getConfiguredSqsQueue: async (queue: string) => ({
    sendMessage: async (body: string, options: any) => accept(queue, JSON.parse(body), options),
  }),
}))

const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH } }, queryLogging: { enabled: false } } })
await db.unsafe('CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT, payload TEXT, attempts INTEGER, reserved_at BIGINT, available_at BIGINT, created_at TEXT)').execute()
await db.unsafe('CREATE TABLE failed_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, connection TEXT, queue TEXT, payload TEXT, exception TEXT, attempts INTEGER, max_attempts INTEGER, duration_ms BIGINT, failed_at TEXT, created_at TEXT, updated_at TEXT)').execute()
await db.unsafe('CREATE TABLE dead_letter_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, connection TEXT, queue TEXT, payload TEXT, exception TEXT, reason TEXT, total_failures INTEGER, first_failed_at TEXT, last_failed_at TEXT, dead_lettered_at TEXT)').execute()

const { moveToFailedJobs, retryFailedJob, startProcessor, stopProcessor } = await import('../../src/worker')
const { moveToDeadLetter, retryDeadLetterJob } = await import('../../src/dead-letter')
const { hasUnfinishedRun, storeScheduledRun } = await import('../../src/scheduler-persistence')
const all = async (table: string): Promise<any[]> => await db.selectFrom(table as 'jobs').selectAll().execute()
const envelope = { jobName: 'Failing', payload: { id: 1 }, options: { queue: 'mail' }, envelopeVersion: 1, dispatchedAt: new Date().toISOString() }
const metrics = { attempts: 2, maxAttempts: 2, durationMs: 1 }

try {
  // A retry goes back to the connection the job came from.
  await moveToFailedJobs({ connection, queue: 'mail', payload: JSON.stringify(envelope) }, new Error('no luck'), metrics)
  const [row] = await all('failed_jobs')
  assert.equal(row.connection, connection)

  refuse = true
  await assert.rejects(async () => retryFailedJob(row.id), /unreachable/)
  assert.equal((await all('failed_jobs')).length, 1, 'a retry the queue refused leaves the failed job where it was')
  refuse = false

  await retryFailedJob(row.id)
  assert.equal((await all('failed_jobs')).length, 0)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.queue, 'mail')
  assert.equal(sent[0]!.envelope._retriedFromFailed, true)
  if (connection === 'redis') {
    assert.equal(sent[0]!.options.maxTries, 2)
    assert.equal(sent[0]!.options.timeout, 7)
    assert.equal(sent[0]!.options.backoff, 9)
  }

  // So does a row written before the connection was recorded.
  await moveToFailedJobs({ queue: 'mail', payload: JSON.stringify(envelope) }, new Error('no luck'), metrics)
  await retryFailedJob((await all('failed_jobs'))[0].id)
  assert.equal(sent.length, 2)

  await moveToDeadLetter({ connection, queue: 'mail', payload: JSON.stringify(envelope) }, 'manual')
  assert.equal(await retryDeadLetterJob((await all('dead_letter_jobs'))[0].id), true)
  assert.equal((await all('dead_letter_jobs')).length, 0)
  assert.equal(sent.length, 3)

  // A scheduled run is queued where this app's workers are, once a minute, with
  // the job's own settings.
  const when = new Date()
  const settings = { queue: 'cron', maxTries: 4, timeout: 90, backoff: [5, 10], payload: {} }
  refuse = true
  await assert.rejects(storeScheduledRun('Nightly', when, settings), /unreachable/)
  refuse = false
  assert.equal(await storeScheduledRun('Nightly', when, settings), true, 'a run that was not queued can be tried again')
  assert.equal(await storeScheduledRun('Nightly', when, settings), false, 'a queued one is not repeated')
  const scheduled = sent.at(-1)!
  assert.equal(scheduled.queue, 'cron')
  assert.deepEqual([scheduled.envelope.options.tries, scheduled.envelope.options.timeout, scheduled.envelope.options.backoff], [4, 90, [5, 10]])
  if (connection === 'redis') {
    assert.equal(scheduled.options.timeout, 90)
    assert.deepEqual(scheduled.options.backoff, [5, 10])
    assert.equal(await hasUnfinishedRun('Nightly', 'cron'), true)
    assert.equal(await hasUnfinishedRun('Night', 'cron'), false)

    // The worker: an exhausted job is recorded, and a second failure after a
    // retry goes to the dead-letter table.
    const worker = startProcessor('mail', { pollIntervalMs: 10 })
    while (!handler) await Bun.sleep(5)
    const run = (data: any, attemptsMade: number) => handler!({ id: 'r1', data, attemptsMade, opts: { attempts: 2 } })
    await assert.rejects(run(envelope, 0), /no luck/)
    assert.equal((await all('failed_jobs')).length, 0, 'a job with tries left has not failed yet')
    await assert.rejects(run(envelope, 1), /no luck/)
    assert.equal((await all('failed_jobs'))[0].connection, 'redis')
    await assert.rejects(run({ ...envelope, _retriedFromFailed: true }, 1), /no luck/)
    assert.equal((await all('failed_jobs')).length, 1)
    assert.equal((await all('dead_letter_jobs'))[0].reason, 'repeat-failure')
    await stopProcessor({ graceMs: 500 })
    await worker
  }

  assert.equal((await all('jobs')).length, 0, 'nothing was left in the SQL table, which no worker here reads')
  console.log('requeue connection OK')
}
finally {
  resetDatabaseConnection()
}
