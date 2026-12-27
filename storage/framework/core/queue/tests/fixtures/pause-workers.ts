import assert from 'node:assert/strict'

/**
 * A paused queue, through the real worker of one driver: nothing of it is
 * taken while it is paused, everything once it is resumed, and the circuit
 * breaker hears how each job ended. For pause-workers.test.ts, which writes the
 * jobs.
 *
 * Redis runs against the server at REDIS_URL, or, with PAUSE_FAKE_REDIS set,
 * against a stand-in with a poller like bun-queue's.
 */
const driver = process.env.QUEUE_DRIVER as 'database' | 'memory' | 'sqs' | 'redis'
const fakeRedis = driver === 'redis' && !!process.env.PAUSE_FAKE_REDIS

// The worker keeps its process alive through any error, a failed check here included.
process.on('uncaughtException', (error) => {
  console.error(error)
  process.exit(1)
})

const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH } }, queryLogging: { enabled: false } } })
for (const statement of [
  'CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT, payload TEXT, attempts INTEGER, reserved_at INTEGER, available_at INTEGER, created_at TEXT)',
  'CREATE TABLE failed_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, connection TEXT, queue TEXT, payload TEXT, exception TEXT, attempts INTEGER, max_attempts INTEGER, duration_ms BIGINT, failed_at TEXT, created_at TEXT, updated_at TEXT)',
  'CREATE TABLE queue_circuit_state (queue_name TEXT PRIMARY KEY, success_count INTEGER, failure_count INTEGER, window_start TEXT, paused_at TEXT, resume_at TEXT)',
])
  await db.unsafe(statement).execute()

// --- SQS: one queue whose polls wait for a message, as a long poll does.
interface Message { id: string, body: string, received: number, hidden: boolean }
const messages: Message[] = []
let putBack = 0
/** Keeps polls open until there is a message, and counts those that are. */
let longPoll = false
let openPolls = 0
let sqs: ReturnType<typeof Bun.serve> | undefined
if (driver === 'sqs') {
  let sent = 0
  sqs = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.json() as { ReceiptHandle?: string, MessageBody?: string, VisibilityTimeout?: number, MaxNumberOfMessages?: number }
      switch (request.headers.get('x-amz-target')) {
        case 'AmazonSQS.SendMessage':
          messages.push({ id: `message-${++sent}`, body: body.MessageBody!, received: 0, hidden: false })
          return Response.json({ MessageId: messages.at(-1)!.id })
        case 'AmazonSQS.ReceiveMessage': {
          const visible = (): Message[] => messages.filter(message => !message.hidden)
          const long = longPoll
          if (long)
            openPolls++
          for (let waited = 0; waited < (long ? 10_000 : 20) && visible().length === 0; waited += 10)
            await Bun.sleep(10)
          return Response.json({
            Messages: visible().slice(0, body.MaxNumberOfMessages ?? 1).map((message) => {
              message.received++
              message.hidden = true
              return { MessageId: message.id, Body: message.body, ReceiptHandle: message.id, Attributes: { ApproximateReceiveCount: String(message.received) } }
            }),
          })
        }
        case 'AmazonSQS.ChangeMessageVisibility': {
          const message = messages.find(message => message.id === body.ReceiptHandle)
          if (message && body.VisibilityTimeout === 0) {
            putBack++
            message.hidden = false
          }
          return Response.json({})
        }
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

// --- Redis without a server: the driver's own queue around a poller of its own.
if (fakeRedis) {
  const { mock } = await import('bun:test')
  const real = { ...await import('../../src/drivers/redis') }
  const waiting: any[] = []
  let next = 0
  let active = 0
  const bunQueue = {
    name: 'default',
    worker: null as { running: boolean, timer: ReturnType<typeof setTimeout> | null, start: () => void } | null,
    add: async (data: unknown, opts: Record<string, unknown>) => {
      const job = { id: String(++next), data: JSON.parse(JSON.stringify(data)), opts: JSON.parse(JSON.stringify(opts)), attemptsMade: 0 }
      waiting.push(job)
      return job
    },
    process: (concurrency: number, handler: (job: any) => Promise<unknown>) => {
      const worker = { running: false, timer: null as ReturnType<typeof setTimeout> | null, start: () => {
        if (worker.running) return
        worker.running = true
        poll()
      } }
      const poll = (): void => {
        if (!worker.running) return
        while (active < concurrency && waiting.length > 0) {
          active++
          void handler(waiting.shift()).catch(() => {}).finally(() => { active-- })
        }
        worker.timer = setTimeout(poll, 5)
      }
      bunQueue.worker = worker
      worker.start()
    },
    ping: async () => true,
    close: async () => { bunQueue.worker!.running = false },
  }
  const queue = Object.assign(Object.create(real.RedisQueue.prototype), { queue: bunQueue, config: { driver: 'redis' } })
  mock.module('../../src/drivers/redis', () => ({
    ...real,
    RedisQueue: function RedisQueue() { return queue },
    sharedRedisQueue: () => queue,
    closeSharedRedisQueues: async () => {},
  }))
}

const { getQueueEvents, job, pauseQueue, resumeQueue, startProcessor, stopProcessor } = await import('../../src/index')

const ran: string[] = []
let release: () => void = () => {}
const gate = new Promise<void>((resolve) => { release = resolve })
Object.assign(globalThis, { pauseRan: (name: string) => { ran.push(name) }, pauseGate: gate })

const events: string[] = []
getQueueEvents().onAny(async (event) => { events.push(event) })
const count = (event: string): number => events.filter(item => item === event).length

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000
  while (!condition()) {
    assert(Date.now() < deadline, `timed out waiting for ${what}: ran ${ran.join(', ')}; ${events.join(', ')}`)
    await Bun.sleep(5)
  }
}
/** Many polls' worth of time, in which nothing more may run. */
async function nothingRuns(expected: string[], why: string): Promise<void> {
  await Bun.sleep(400)
  assert.deepEqual(ran, expected, why)
}
const dispatch = (name: string, payload: object = {}): Promise<unknown> => job(name as never, payload as never).dispatch() as Promise<unknown>
const circuit = async (): Promise<any> => db.selectFrom('queue_circuit_state').selectAll().where('queue_name', '=', 'default').executeTakeFirst()

// Paused before the worker starts.
await pauseQueue('default')
await dispatch('Quick', { name: 'first' })
const processing = startProcessor('default', { concurrency: 2, pollIntervalMs: 5 })
await nothingRuns([], 'a worker started on a paused queue takes nothing')
await resumeQueue('default')
await until(() => ran.includes('first'), 'the job of the resumed queue')

// Paused under a running job, with a slot free: that job finishes, no other starts.
await dispatch('Slow')
await until(() => ran.includes('slow'), 'the slow job to start')
// On SQS a poll is open meanwhile. It gets the message, although that is sent
// after the pause, and the worker has to put it back.
longPoll = true
if (driver === 'sqs')
  await until(() => openPolls > 0, 'a long poll')
await pauseQueue('default')
longPoll = false
if (driver !== 'sqs')
  await Bun.sleep(500) // for the worker to look
await dispatch('Quick', { name: 'second' })
await nothingRuns(['first', 'slow'], 'a paused queue starts no job')
const completed = count('job:completed')
release()
await until(() => count('job:completed') === completed + 1, 'the running job to finish')
await nothingRuns(['first', 'slow'], 'a slot that comes free on a paused queue stays free')
if (driver === 'sqs')
  assert.equal(putBack, 1, 'the open poll had its message put back')
await resumeQueue('default')
await until(() => ran.includes('second'), 'the held job')
await until(() => count('job:completed') === completed + 2, 'the held job to finish')
assert.equal(count('job:stalled'), 0, 'being put back used none of its tries')

// A pause that ends by itself. The worker is the one to notice.
await pauseQueue('default', 3) // kept in whole seconds, so it can be up to one shorter
await Bun.sleep(500)
await dispatch('Quick', { name: 'third' })
await until(() => ran.includes('third'), 'the pause to end')
await until(() => count('job:completed') === completed + 3, 'the third job to finish')
assert.equal(count('queue:paused'), 3, 'each pause is one event')
assert.equal(count('queue:resumed'), 3, 'each resume is one event')

// The breaker hears of successes and of final failures, and pauses the queue.
await resumeQueue('default') // starts its count again
await dispatch('Quick', { name: 'fourth' })
await until(() => count('job:completed') === completed + 4, 'the fourth job to finish')
for (let failures = 0; failures < 9; failures++)
  await dispatch('Failing')
await until(() => count('queue:paused') === 4, 'the circuit breaker to pause the queue')
const state = await circuit()
assert.deepEqual([state.success_count, state.failure_count], [1, 9])
assert(state.paused_at)
await Bun.sleep(500)
await dispatch('Quick', { name: 'fifth' })
await nothingRuns(['first', 'slow', 'second', 'third', 'fourth'], 'a tripped breaker stops the queue')
await resumeQueue('default')
await until(() => ran.includes('fifth'), 'the job behind the breaker')
await until(() => count('job:completed') === completed + 5, 'the last job to finish')
assert.equal(count('queue:paused'), 4)
assert.equal(count('queue:resumed'), 4)

if (driver === 'redis') {
  // bun-queue's own pause is another one: resuming the one leaves the other.
  if (!fakeRedis) {
    const { sharedRedisQueue } = await import('../../src/drivers/redis')
    const { queue: config } = await import('@stacksjs/config')
    const shared = sharedRedisQueue('default', config.connections!.redis as never)
    await shared.pause()
    await pauseQueue('default')
    await Bun.sleep(200)
    await dispatch('Quick', { name: 'sixth' })
    await resumeQueue('default')
    await Bun.sleep(400)
    assert(!ran.includes('sixth'), 'resumeQueue() does not lift RedisQueue.pause()')
    await shared.resume()
    await until(() => ran.includes('sixth'), 'the job behind the pause in Redis')
    await until(() => count('job:completed') === completed + 6, 'the sixth job to finish')
  }
}

// Not told apart from a queue nobody can ask about: the last answer stands.
await pauseQueue('default')
await Bun.sleep(100)
const { createPauseCheck } = await import('../../src/pause')
const isPaused = createPauseCheck()
assert.equal(await isPaused('default'), true)
await db.unsafe('ALTER TABLE queue_circuit_state RENAME COLUMN paused_at TO gone').execute()
assert.equal(await isPaused('default'), true, 'still paused while the database cannot say')
assert.equal(await isPaused('other'), false)
await db.unsafe('ALTER TABLE queue_circuit_state RENAME COLUMN gone TO paused_at').execute()
await resumeQueue('default')
assert.equal(await isPaused('default'), false)

await stopProcessor({ graceMs: 1000 })
await processing
sqs?.stop(true)
if (driver === 'redis')
  await (await import('../../src/drivers/redis')).closeSharedRedisQueues()
resetDatabaseConnection()
console.log(`paused queue OK (${driver})`)
process.exit(0)
