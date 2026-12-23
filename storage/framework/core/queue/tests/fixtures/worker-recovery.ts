import assert from 'node:assert/strict'

// The database worker against a real SQLite queue: what happens to jobs that
// kill their worker, are throttled, are rate limited, or share a worker with a
// slow one.
const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH } }, queryLogging: { enabled: false } } })
await db.unsafe('CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT, payload TEXT, attempts INTEGER, reserved_at BIGINT, available_at BIGINT, created_at TEXT)').execute()
await db.unsafe('CREATE TABLE failed_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, connection TEXT, queue TEXT, payload TEXT, exception TEXT, attempts INTEGER, max_attempts INTEGER, duration_ms BIGINT, failed_at TEXT, created_at TEXT, updated_at TEXT)').execute()

const { startProcessor, stopProcessor } = await import('../../src/worker')
const { storeJob } = await import('../../src/utils')

const runs: string[] = []
const gate = Promise.withResolvers<void>()
Object.assign(globalThis, { recordRun: (name: string) => { runs.push(name) }, slowGate: gate.promise })
const count = (name: string): number => runs.filter(run => run === name).length
const rows = async (): Promise<any[]> => await db.selectFrom('jobs').selectAll().execute()
const failed = async (): Promise<any[]> => await db.selectFrom('failed_jobs').selectAll().execute()
const failure = async (name: string): Promise<any> => (await failed()).find(row => JSON.parse(row.payload).jobName === name)

async function until(condition: () => Promise<boolean> | boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await condition())) {
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${what} (runs: ${runs.join(', ')})`)
    await Bun.sleep(20)
  }
}

const envelope = (jobName: string): string => JSON.stringify({ jobName, payload: {}, options: { queue: 'default' }, envelopeVersion: 1, dispatchedAt: new Date().toISOString() })
const crashed = async (jobName: string, attempts: number): Promise<void> => {
  await db.insertInto('jobs').values({ queue: 'default', payload: envelope(jobName), attempts, reserved_at: null, available_at: 0, created_at: '2026-01-01 00:00:00' }).execute()
}

let worker: Promise<unknown> | undefined
try {
  // A job whose worker died is started again, but not without end.
  await crashed('CrashedOnce', 1)
  await crashed('AlwaysCrashes', 4)
  // Throws every time under ThrottlesExceptions, with two tries.
  await storeJob('Throttled', { queue: 'default', maxTries: 2 })
  // Held back by its middleware six times, then throws once and succeeds.
  await storeJob('HeldBack', { queue: 'default', maxTries: 2, backoff: 0 })
  worker = startProcessor('default', { pollIntervalMs: 20 })
  await until(async () => (await rows()).length === 0, 'the first group to finish')

  assert.equal(count('CrashedOnce'), 1, 'one crash does not cost a job its run')
  assert.equal(count('AlwaysCrashes'), 0, 'a job that never finishes is not started forever')
  assert.match((await failure('AlwaysCrashes')).exception, /never finished/)

  assert.equal(count('Throttled'), 2, 'a throttled job stops at its tries')
  assert.match((await failure('Throttled')).exception, /upstream down/, 'and is recorded with what it threw')

  assert.equal(count('HeldBack'), 2, 'waiting behind a limit uses none of a job\'s tries')
  assert.equal(await failure('HeldBack'), undefined)
  await stopProcessor({ graceMs: 2_000 })
  await worker

  // One slow job holds one slot, not the worker.
  await storeJob('Slow', { queue: 'slow', maxTries: 1 })
  for (let i = 0; i < 4; i++)
    await storeJob('Quick', { queue: 'other', maxTries: 1 })
  worker = startProcessor('slow,other', { concurrency: 2, pollIntervalMs: 20 })
  await until(() => count('Quick') === 4, 'the quick jobs to run beside the slow one')
  assert.equal(count('Slow:done'), 0, 'the slow job was still running')

  // Stopping waits for it.
  const stopped = stopProcessor({ graceMs: 5_000 })
  setTimeout(() => gate.resolve(), 100)
  await stopped
  await worker
  assert.equal(count('Slow:done'), 1)
  assert.equal((await rows()).length, 0)

  console.log('worker recovery OK')
}
finally {
  gate.resolve()
  await stopProcessor({ graceMs: 1_000 })
  await worker
  resetDatabaseConnection()
}
