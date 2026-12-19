import assert from 'node:assert/strict'

// stacksjs/stacks#3571 on the Redis driver: the worker releases a unique
// job's lock as the database worker does. `until: 'processed'` holds it until
// the job succeeds or fails for good (not between retries), and
// `until: 'processing'` releases it as soon as the job starts.
const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH } }, queryLogging: { enabled: false } } })
await db.unsafe('CREATE TABLE failed_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, connection TEXT, queue TEXT, payload TEXT, exception TEXT, attempts INTEGER, max_attempts INTEGER, duration_ms BIGINT, failed_at TEXT, created_at TEXT, updated_at TEXT)').execute()

await db.unsafe(`CREATE TABLE job_batches (
  id TEXT PRIMARY KEY, name TEXT, total_jobs INTEGER, pending_jobs INTEGER, failed_jobs INTEGER,
  failed_job_ids TEXT, options TEXT, cancelled_at TEXT, created_at TEXT, finished_at TEXT,
  then_handler TEXT, catch_handler TEXT, finally_handler TEXT
)`).execute()

const { Batch, Job, job } = await import('../../src/index')
const { startProcessor, stopProcessor } = await import('../../src/worker')
const { closeSharedRedisQueues } = await import('../../src/drivers/redis')

const events: string[] = []
let releaseSlow: () => void = () => {}
const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve })
Object.assign(globalThis, { recordRedisUnique: (event: string) => { events.push(event) }, slowGate })

async function until(condition: () => boolean | Promise<boolean>, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!await condition()) {
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${what} (events: ${events.join(', ')})`)
    await Bun.sleep(100)
  }
}
const locks = async (): Promise<string[]> => ((await db.unsafe('SELECT lock_key FROM queue_unique_locks ORDER BY lock_key').execute()) as Array<{ lock_key: string }>).map(row => row.lock_key)

const cancelled = await Batch.create([{ job: new Job({ name: 'QuickJob', encrypted: true }), payload: { n: 'cancelled' } }]).dispatch()
await cancelled.cancel()
assert.deepEqual(await job('QuickJob', { n: 'locked', _batchId: cancelled.id }).encrypted().unique().dispatch(), { status: 'queued' })
assert.equal((await locks()).length, 1)
const worker = startProcessor('default')
try {
  await until(async () => (await locks()).length === 0, 'the cancelled encrypted member lock to be released')

  // processed: one copy at a time, released when it succeeds.
  assert.deepEqual(await job('QuickJob', { n: 1 }).unique().dispatch(), { status: 'queued' })
  assert.deepEqual(await job('QuickJob', { n: 1 }).unique().dispatch(), { status: 'skipped', reason: 'unique' })
  await until(() => events.includes('quick:1'), 'QuickJob to run')
  await until(async () => (await locks()).length === 0, 'the QuickJob lock to be released')
  assert.deepEqual(await job('QuickJob', { n: 1 }).unique().dispatch(), { status: 'queued' }, 'a succeeded unique job can be queued again')
  await until(() => events.filter(event => event === 'quick:1').length === 2, 'the second QuickJob')
  await until(async () => (await locks()).length === 0, 'the second QuickJob lock to be released')

  // processed: held between retries, released when the job fails for good.
  assert.deepEqual(await job('FlakyJob', { n: 2 }).unique().dispatch(), { status: 'queued' })
  await until(() => events.includes('flaky:1'), 'the first FlakyJob attempt')
  assert.deepEqual(await job('FlakyJob', { n: 2 }).unique().dispatch(), { status: 'skipped', reason: 'unique' }, 'the lock is held while a retry is pending')
  await until(() => events.includes('flaky:2'), 'the final FlakyJob attempt')
  await until(async () => (await locks()).length === 0, 'the FlakyJob lock to be released after its final attempt')

  const member = new Job({ name: 'RetryMember', tries: 2, backoff: 1 })
  const batch = await Batch.create([member])
    .then(() => { events.push('batch:then') })
    .catch(() => { events.push('batch:catch') })
    .finally(() => { events.push('batch:finally') })
    .dispatch()
  await until(() => events.includes('batch:finally'), 'the retrying batch to finish')
  assert.deepEqual(events.filter(value => /^(member|batch):/.test(value)), ['member:1', 'member:2', 'batch:then', 'batch:finally'])
  assert.equal(await batch.pendingJobs(), 0)
  assert.equal(await batch.failedJobs(), 0)
  assert.equal(await batch.cancelled(), false)

  // processing: released as soon as the job starts, so a second copy queues.
  assert.deepEqual(await job('SlowJob', { n: 3 }).unique({ until: 'processing' }).dispatch(), { status: 'queued' })
  await until(() => events.includes('slow:start'), 'SlowJob to start')
  await until(async () => (await locks()).length === 0, 'the SlowJob lock to be released at start')
  assert.deepEqual(await job('SlowJob', { n: 3 }).unique({ until: 'processing' }).dispatch(), { status: 'queued' }, 'a started processing-unique job lets another copy queue')
  releaseSlow()

  assert.ok(!events.includes('quick:locked') && !events.includes('quick:cancelled'), 'neither cancelled member should run')
  assert.equal(await cancelled.pendingJobs(), 1)
  console.log('redis unique OK')
}
finally {
  releaseSlow()
  await stopProcessor({ graceMs: 3_000 })
  await worker
  await closeSharedRedisQueues()
  resetDatabaseConnection()
}
