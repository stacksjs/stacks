import assert from 'node:assert/strict'

/**
 * One job that fails all four of its tries and one that succeeds, through the
 * real worker of one driver: how long each retry waits, and which events are
 * raised, each how often. For retry-schedule.test.ts, which writes the jobs.
 *
 * Redis runs against the server at REDIS_URL, or, with RETRY_FAKE_REDIS set,
 * against a stand-in that does what bun-queue does with a job that throws.
 */
const driver = process.env.QUEUE_DRIVER as 'database' | 'memory' | 'sqs' | 'redis'
const fakeRedis = driver === 'redis' && !!process.env.RETRY_FAKE_REDIS
/** What each of the three retries has to wait, in milliseconds. */
const schedule = JSON.parse(process.env.RETRY_EXPECTED_MS!) as number[]

const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH } }, queryLogging: { enabled: false } } })
for (const statement of [
  'CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT, payload TEXT, attempts INTEGER, reserved_at INTEGER, available_at INTEGER, created_at TEXT)',
  'CREATE TABLE failed_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, connection TEXT, queue TEXT, payload TEXT, exception TEXT, attempts INTEGER, max_attempts INTEGER, duration_ms BIGINT, failed_at TEXT, created_at TEXT, updated_at TEXT)',
  'CREATE TABLE queue_circuit_state (queue_name TEXT PRIMARY KEY, success_count INTEGER, failure_count INTEGER, window_start TEXT, paused_at TEXT, resume_at TEXT)',
  'CREATE TABLE job_batches (id TEXT PRIMARY KEY, name TEXT, total_jobs INTEGER, pending_jobs INTEGER, failed_jobs INTEGER, failed_job_ids TEXT, options TEXT, cancelled_at TEXT, created_at TEXT, finished_at TEXT, then_handler TEXT, catch_handler TEXT, finally_handler TEXT)',
])
  await db.unsafe(statement).execute()

// --- SQS: an endpoint with one queue, which hides a message until it is asked back.
interface Message { id: string, body: string, received: number }
const messages: Message[] = []
const timeouts: number[] = []
let refusals = 0
let sqs: ReturnType<typeof Bun.serve> | undefined
if (driver === 'sqs') {
  sqs = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.json() as { ReceiptHandle?: string, MessageBody?: string, VisibilityTimeout?: number }
      switch (request.headers.get('x-amz-target')) {
        case 'AmazonSQS.SendMessage':
          messages.push({ id: `message-${messages.length + 1}`, body: body.MessageBody!, received: 0 })
          return Response.json({ MessageId: messages.at(-1)!.id })
        case 'AmazonSQS.ReceiveMessage': {
          if (refusals++ === 0)
            return Response.json({ message: 'refused' }, { status: 500 })
          const current = messages[0]
          if (!current) {
            await Bun.sleep(20)
            return Response.json({})
          }
          current.received++
          return Response.json({ Messages: [{ MessageId: current.id, Body: current.body, ReceiptHandle: current.id, Attributes: { ApproximateReceiveCount: String(current.received) } }] })
        }
        case 'AmazonSQS.ChangeMessageVisibility':
          timeouts.push(body.VisibilityTimeout!)
          return Response.json({})
        case 'AmazonSQS.DeleteMessage':
          messages.splice(messages.findIndex(message => message.id === body.ReceiptHandle), 1)
          return Response.json({})
        default:
          return new Response('unexpected request', { status: 400 })
      }
    },
  })
  process.env.SQS_ENDPOINT = sqs.url.href
}

// --- Redis without a server: the driver's own `add`, bun-queue's own retry rule.
if (fakeRedis) {
  const { mock } = await import('bun:test')
  const real = { ...await import('../../src/drivers/redis') }
  const waiting: any[] = []
  let handler: ((job: any) => Promise<unknown>) | undefined
  let next = 0
  const run = async (job: any): Promise<void> => {
    try {
      await handler!(job)
    }
    catch {
      job.attemptsMade++
      if (job.attemptsMade < (job.opts.attempts ?? 1))
        setTimeout(() => { void run(job) }, real.backoffDelayMs(job.opts.backoff, job.attemptsMade))
    }
  }
  const bunQueue = {
    add: async (data: unknown, opts: Record<string, unknown>) => {
      const job = { id: String(++next), data: JSON.parse(JSON.stringify(data)), opts: JSON.parse(JSON.stringify(opts)), attemptsMade: 0 }
      if (handler) void run(job)
      else waiting.push(job)
      return job
    },
  }
  const queue = Object.assign(Object.create(real.RedisQueue.prototype), {
    queue: bunQueue,
    config: { driver: 'redis' },
    process: (_: number, fn: typeof handler) => { handler = fn; waiting.splice(0).forEach(job => void run(job)) },
    ping: async () => false,
    close: async () => {},
  })
  mock.module('../../src/drivers/redis', () => ({
    ...real,
    RedisQueue: function RedisQueue() { return queue },
    sharedRedisQueue: () => queue,
    closeSharedRedisQueues: async () => {},
  }))
}

const { getQueueEvents, job, startProcessor, stopProcessor } = await import('../../src/index')

interface Seen { event: string, at: number, jobName?: string, queueName?: string, workerId?: string, attemptsMade?: number, delay?: number, error?: Error }
const seen: Seen[] = []
const of = (event: string, jobName?: string): Seen[] => seen.filter(item => item.event === event && (!jobName || item.jobName === jobName))
/** What the database held a job back for, in seconds. */
const rowDelays: number[] = []
getQueueEvents().onAny(async (event, payload) => {
  seen.push({ ...payload, event, at: Date.now() })
  if (driver === 'database' && event === 'job:retrying') {
    const row = await db.selectFrom('jobs').selectAll().where('id', '=', Number(payload.jobId)).executeTakeFirst() as any
    assert.equal(row.reserved_at, null, 'a job is back on the queue when job:retrying is raised')
    rowDelays.push(Number(row.available_at) - Math.floor(payload.timestamp / 1000))
    // Its turn now, so that the test need not wait.
    await db.unsafe('UPDATE jobs SET available_at = 0').execute()
  }
})
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000
  while (!condition()) {
    assert(Date.now() < deadline, `timed out waiting for ${what}: ${seen.map(item => `${item.event}(${item.jobName ?? ''})`).join(', ')}`)
    await Bun.sleep(10)
  }
}

await job('Failing' as never, {} as never).dispatch()
await job('Working' as never, {} as never).dispatch()
// A job whose worker died: on SQS its message has been received for the last time.
const abandoned = JSON.stringify({ envelopeVersion: 1, jobName: 'Abandoned', payload: {}, options: { queue: 'default', tries: 1 } })
const stalls = driver === 'database' || driver === 'sqs'
if (driver === 'database')
  await db.insertInto('jobs').values({ queue: 'default', payload: abandoned, attempts: 0, reserved_at: 1000, available_at: 1000 } as never).execute()
if (driver === 'sqs')
  messages.push({ id: 'abandoned', body: abandoned, received: 1 })

const processing = startProcessor('default', { pollIntervalMs: 5 })
await until(() => of('job:failed', 'Failing').length === 4 && of('job:completed', 'Working').length === 1, 'both jobs to finish')
if (stalls)
  await until(() => of('job:completed', 'Abandoned').length === 1, 'the abandoned job to run')

if (driver === 'database') {
  // Every poll fails until the column is back; the event is raised once.
  await db.unsafe('ALTER TABLE jobs RENAME COLUMN available_at TO gone').execute()
  await until(() => of('queue:error').length > 0, 'the queue error')
  await Bun.sleep(300)
  await db.unsafe('ALTER TABLE jobs RENAME COLUMN gone TO available_at').execute()
}
await stopProcessor({ graceMs: 1000 })
await processing

const retries = of('job:retrying')
assert.deepEqual(retries.map(item => item.attemptsMade), [1, 2, 3])
assert.deepEqual(retries.map(item => Math.round(item.delay! * 1000)), schedule)
assert(retries.every(item => item.jobName === 'Failing' && item.queueName === 'default' && item.error?.message === 'always'))
assert.deepEqual(of('job:failed').map(item => item.attemptsMade), [1, 2, 3, 4])
if (driver === 'database')
  assert(rowDelays.every((delay, index) => Math.abs(delay * 1000 - schedule[index]!) <= 1000), `the rows waited ${rowDelays}`)
if (driver === 'sqs')
  assert.deepEqual(timeouts.map(seconds => seconds * 1000), schedule)
if (driver === 'memory' || driver === 'redis') {
  const starts = of('job:processing', 'Failing').map(item => item.at)
  for (const [index, retry] of retries.entries())
    assert(starts[index + 1]! - retry.at >= schedule[index]! - 5, `try ${index + 2} began after ${starts[index + 1]! - retry.at}ms`)
}

const counts: Record<string, number> = {}
for (const { event } of seen) counts[event] = (counts[event] ?? 0) + 1
assert.deepEqual(counts, {
  'job:added': 2,
  'job:processing': stalls ? 6 : 5,
  'job:completed': stalls ? 2 : 1,
  'job:failed': 4,
  'job:retrying': 3,
  'worker:started': 1,
  'worker:stopped': 1,
  ...(stalls ? { 'job:stalled': 1 } : {}),
  ...(driver === 'memory' || (driver === 'redis' && !fakeRedis) ? {} : { 'queue:error': 1 }),
})
if (stalls)
  assert.equal(of('job:stalled')[0]!.jobName, 'Abandoned')
assert.match(of('worker:started')[0]!.workerId!, /^worker-/)
assert.equal(of('worker:stopped')[0]!.workerId, of('worker:started')[0]!.workerId)

if (driver === 'database') {
  // Pausing, resuming, and a batch: in the database, whatever runs the jobs.
  seen.length = 0
  const { isCircuitOpen, pauseQueue, recordCircuitFailure, resumeQueue } = await import('../../src/circuit-breaker')
  const order = (): string[] => seen.map(item => `${item.event} ${item.queueName}`)
  await pauseQueue('mail')
  await pauseQueue('mail')
  await resumeQueue('mail')
  await resumeQueue('mail')
  assert.deepEqual(order(), ['queue:paused mail', 'queue:resumed mail'], 'only a change is an event')
  seen.length = 0
  for (let failures = 0; failures < 3; failures++)
    await recordCircuitFailure('trip', { minObservations: 2 })
  assert.equal(await isCircuitOpen('trip'), true)
  await db.unsafe('UPDATE queue_circuit_state SET resume_at = \'2000-01-01 00:00:00\'').execute()
  assert.equal(await isCircuitOpen('trip'), false)
  assert.equal(await isCircuitOpen('trip'), false)
  assert.deepEqual(order(), ['queue:paused trip', 'queue:resumed trip'], 'the breaker says when it opens and closes')

  const { recordBatchJobCompletion, recordBatchJobFailure } = await import('../../src/batch')
  for (const [id, allowFailures, ended] of [['tolerant', true, 'batch:completed'], ['strict', false, 'batch:failed']] as const) {
    seen.length = 0
    await db.insertInto('job_batches' as never).values({ id, name: id, total_jobs: 3, pending_jobs: 3, failed_jobs: 0, failed_job_ids: '[]', options: JSON.stringify({ allowFailures }) } as never).execute()
    await recordBatchJobFailure(id, 'one', new Error('one'))
    await recordBatchJobCompletion(id)
    await recordBatchJobFailure(id, 'three', new Error('three'))
    assert.deepEqual(seen.map(item => item.event), [ended], `a ${id} batch ends once`)
  }
}

sqs?.stop(true)
if (driver === 'redis')
  await (await import('../../src/drivers/redis')).closeSharedRedisQueues()
resetDatabaseConnection()
console.log(`retry schedule OK (${driver})`)
process.exit(0)
