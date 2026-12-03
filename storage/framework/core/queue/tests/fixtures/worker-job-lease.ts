import assert from 'node:assert/strict'

// stacksjs/stacks#3572, per-job leases, against a real SQLite queue. The
// default reservation TTL is two seconds and the sweep runs every second.
const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH } }, queryLogging: { enabled: false } } })
await db.unsafe('CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT, payload TEXT, attempts INTEGER, reserved_at BIGINT, available_at BIGINT, created_at TEXT)').execute()
await db.unsafe('CREATE TABLE failed_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, connection TEXT, queue TEXT, payload TEXT, exception TEXT, attempts INTEGER, max_attempts INTEGER, duration_ms BIGINT, failed_at TEXT, created_at TEXT, updated_at TEXT)').execute()

const { job } = await import('../../src/index')
const { startProcessor, stopProcessor } = await import('../../src/worker')

const runs: Record<string, number> = {}
Object.assign(globalThis, { recordLeaseJob: (name: string) => { runs[name] = (runs[name] ?? 0) + 1 } })
const pending = async (): Promise<number> => (await db.selectFrom('jobs').selectAll().execute()).length

async function until(condition: () => Promise<boolean> | boolean, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await condition())) {
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(100)
  }
}

try {
  // 1. A job file declaring a lease longer than the default. It beats every
  // three seconds - longer than the two-second default TTL - so a sweep that
  // judged it by the default would hand it to a second run.
  assert.deepEqual(await job('LongLeaseJob', {}).dispatch(), { status: 'queued' })
  let worker = startProcessor('default')
  await until(async () => runs.LongLeaseJob === 1 && await pending() === 0, 'the leased job to finish')
  await Bun.sleep(2_500)
  await stopProcessor({ graceMs: 2_000 })
  await worker
  assert.equal(runs.LongLeaseJob, 1, 'a job inside its own lease ran more than once')

  // 2. A dispatch-time lease travels in the envelope and is stamped on the
  // claimed row, where every worker's sweep can read it.
  await job('QuickJob', {}).lease(5).dispatch()
  const queued = JSON.parse(String((await db.selectFrom('jobs').selectAll().executeTakeFirst())!.payload))
  assert.deepEqual(queued.options.lease, { ttlSeconds: 5 })
  worker = startProcessor('default')
  await until(async () => runs.QuickJob === 1 && await pending() === 0, 'the quick job to finish')
  await stopProcessor({ graceMs: 2_000 })
  await worker

  // 3. Rows a dead worker left reserved five seconds ago, as another host's
  // crash leaves them (no owner this process can check). The one with a
  // two-second lease is recovered by its own lease; the one on the default -
  // raised to an hour here - is left alone.
  process.env.STACKS_QUEUE_RESERVATION_TTL_SEC = '3600'
  const fiveSecondsAgo = Math.floor(Date.now() / 1000) - 5
  const envelope = (jobName: string, extra: Record<string, unknown>): string => JSON.stringify({ jobName, payload: {}, options: { queue: 'default' }, envelopeVersion: 1, dispatchedAt: new Date().toISOString(), ...extra })
  await db.insertInto('jobs').values({ queue: 'default', payload: envelope('OrphanLeased', { _queueLeaseSec: 2 }), attempts: 1, reserved_at: fiveSecondsAgo, available_at: fiveSecondsAgo, created_at: new Date().toISOString() }).execute()
  await db.insertInto('jobs').values({ queue: 'default', payload: envelope('OrphanDefault', {}), attempts: 1, reserved_at: fiveSecondsAgo, available_at: fiveSecondsAgo, created_at: new Date().toISOString() }).execute()
  worker = startProcessor('default')
  await until(() => runs.OrphanLeased === 1, 'the orphaned leased job to be recovered', 10_000)
  await Bun.sleep(2_000)
  await stopProcessor({ graceMs: 2_000 })
  await worker
  assert.equal(runs.OrphanDefault, undefined, 'a job on the default one-hour TTL was released after five seconds')
  const left = await db.selectFrom('jobs').selectAll().execute()
  assert.equal(left.length, 1)
  assert.equal(JSON.parse(String(left[0]!.payload)).jobName, 'OrphanDefault')

  console.log('worker job lease OK')
}
finally {
  await stopProcessor({ graceMs: 2_000 })
  resetDatabaseConnection()
}
