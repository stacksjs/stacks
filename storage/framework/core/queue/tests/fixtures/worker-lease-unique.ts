import assert from 'node:assert/strict'

// stacksjs/stacks#3571 and #3572, against a real SQLite queue: a unique job is
// queued once while it holds its lock, and a job running three reservation
// TTLs on a live worker is executed exactly once because its heartbeat keeps
// renewing the lease the sweep checks.
const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH } }, queryLogging: { enabled: false } } })
await db.unsafe('CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT, payload TEXT, attempts INTEGER, reserved_at BIGINT, available_at BIGINT, created_at TEXT)').execute()
await db.unsafe('CREATE TABLE failed_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, connection TEXT, queue TEXT, payload TEXT, exception TEXT, attempts INTEGER, max_attempts INTEGER, duration_ms BIGINT, failed_at TEXT, created_at TEXT, updated_at TEXT)').execute()

const { job, unlockUniqueJob, acquireUniqueLock, renewUniqueLock, uniqueLockClaim } = await import('../../src/index')
const { startProcessor, stopProcessor } = await import('../../src/worker')

let runs = 0
Object.assign(globalThis, { recordLeaseJob: () => { runs++ } })

try {
  // Unique: the second dispatch while the first is pending is skipped.
  const first = await job('LongJob', { area: 'de' }).unique().dispatch()
  const second = await job('LongJob', { area: 'de' }).unique().dispatch()
  const other = await job('LongJob', { area: 'fr' }).unique().dispatch()
  assert.deepEqual(first, { status: 'queued' })
  assert.deepEqual(second, { status: 'skipped', reason: 'unique' })
  assert.deepEqual(other, { status: 'queued' })
  // An operator clears the French one by hand, so only the German job runs here.
  await db.deleteFrom('jobs').where('payload', 'like', '%"fr"%').execute()
  assert.equal(await unlockUniqueJob('LongJob'), 2)
  // Re-take the German lock the operator cleared using the queued job's claim (with its owner token).
  const [germanJob] = await db.selectFrom('jobs').selectAll().execute() as Array<{ payload: string }>
  const germanClaim = JSON.parse(germanJob!.payload)._uniqueLock
  assert.equal(await acquireUniqueLock(germanClaim), true)

  // The job sleeps ~3.5 reservation TTLs; the sweep runs every second.
  const worker = startProcessor('default')
  const deadline = Date.now() + 20_000
  while (runs === 0 || (await db.selectFrom('jobs').selectAll().execute()).length > 0) {
    if (Date.now() > deadline)
      throw new Error('the long job never finished')
    await Bun.sleep(200)
  }
  await Bun.sleep(2_500)
  await stopProcessor({ graceMs: 2_000 })
  await worker
  assert.equal(runs, 1, 'a job longer than the reservation TTL on a live worker ran more than once')

  // Processed: the unique lock is released, so the job can be queued again.
  const again = await job('LongJob', { area: 'de' }).unique().dispatch()
  assert.deepEqual(again, { status: 'queued' })

  // A lock whose holder died expires after its TTL and is taken over.
  const claim = uniqueLockClaim('LongJob', { area: 'xx' }, { for: 60 })
  assert.equal(await acquireUniqueLock(claim), true)
  assert.equal(await acquireUniqueLock(claim), false)
  await db.unsafe(`UPDATE queue_unique_locks SET expires_at = ${Math.floor(Date.now() / 1000) - 1} WHERE lock_key = '${claim.key}'`).execute()
  assert.equal(await acquireUniqueLock(claim), true)

  // Time a job is told to wait is added to its lock, or the lock would run out
  // first and let a second copy in: a delayed dispatch, and the backoff before
  // a retry.
  const heldFor = async (jobName: string): Promise<number> => {
    const [lock] = await db.selectFrom('queue_unique_locks' as 'jobs').selectAll().where('lock_key' as 'id', 'like' as '=', `${jobName}:%` as never).execute() as unknown as Array<{ expires_at: number }>
    return Number(lock?.expires_at ?? 0) - Date.now() / 1000
  }
  assert.deepEqual(await job('DelayedJob', {}).unique({ for: 60 }).delay(7200).dispatch(), { status: 'queued' })
  assert.ok(Math.abs(await heldFor('DelayedJob') - 7260) < 10, `a delayed job's lock lives ${await heldFor('DelayedJob')}s`)
  const [delayed] = (await db.selectFrom('jobs').selectAll().where('payload', 'like', '%DelayedJob%').execute()) as Array<{ payload: string }>
  await renewUniqueLock(JSON.parse(delayed!.payload)._uniqueLock)
  assert.ok(await heldFor('DelayedJob') > 7200, 'a heartbeat cannot shorten a longer hold')
  await db.deleteFrom('jobs').where('payload', 'not like', '%FailsOnce%').execute()

  assert.deepEqual(await job('FailsOnce', {}).unique({ for: 60 }).dispatch(), { status: 'queued' })
  const retrying = startProcessor('default')
  const released = async (): Promise<boolean> => {
    const [row] = await db.selectFrom('jobs').selectAll().execute() as Array<{ available_at: number, reserved_at: number | null }>
    return row != null && row.reserved_at == null && Number(row.available_at) > Date.now() / 1000 + 4000
  }
  const retryDeadline = Date.now() + 10_000
  while (!await released()) {
    if (Date.now() > retryDeadline)
      throw new Error('the failing job was never released for its retry')
    await Bun.sleep(100)
  }
  assert.ok(await heldFor('FailsOnce') > 4000, `a retrying job's lock lives ${await heldFor('FailsOnce')}s`)
  await stopProcessor({ graceMs: 2_000 })
  await retrying

  console.log('worker lease and unique OK')
}
finally {
  await stopProcessor({ graceMs: 2_000 })
  resetDatabaseConnection()
}
