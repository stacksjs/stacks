import assert from 'node:assert/strict'

// Chains and batches on the database queue: what is stored, and what happens
// when the queue refuses a job partway.
const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH } }, queryLogging: { enabled: false } } })
const createJobs = async () => await db.unsafe('CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT, payload TEXT, attempts INTEGER, reserved_at BIGINT, available_at BIGINT, created_at TEXT)').execute()
await createJobs()
await db.unsafe('CREATE TABLE failed_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, connection TEXT, queue TEXT, payload TEXT, exception TEXT, attempts INTEGER, max_attempts INTEGER, duration_ms BIGINT, failed_at TEXT, created_at TEXT, updated_at TEXT)').execute()
await db.unsafe('CREATE TABLE job_batches (id TEXT PRIMARY KEY, name TEXT, total_jobs INTEGER, pending_jobs INTEGER, failed_jobs INTEGER, failed_job_ids TEXT, options TEXT, cancelled_at TEXT, created_at TEXT, finished_at TEXT, then_handler TEXT, catch_handler TEXT, finally_handler TEXT)').execute()
await db.unsafe('CREATE TABLE job_quarantine (id INTEGER PRIMARY KEY AUTOINCREMENT, job_name TEXT, payload_hash TEXT, failure_count INTEGER, window_start TEXT, quarantined_at TEXT, UNIQUE (job_name, payload_hash))').execute()
await db.unsafe('CREATE TABLE dead_letter_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, connection TEXT, queue TEXT, payload TEXT, exception TEXT, reason TEXT, total_failures INTEGER, first_failed_at TEXT, last_failed_at TEXT, dead_lettered_at TEXT)').execute()

const { Batch, Bus, Job, job } = await import('../../src/index')
const { advanceJobChain } = await import('../../src/chain')
const { decryptEnvelopePayload } = await import('../../src/envelope')
const { retryFailedJob, startProcessor, stopProcessor } = await import('../../src/worker')
const all = async (table: string): Promise<any[]> => await db.selectFrom(table as 'jobs').selectAll().execute()
const ran: Array<[string, unknown]> = []
Object.assign(globalThis, { recordStep: (name: string, payload: unknown) => { ran.push([name, payload]) } })

try {
  // Steps given by name take their job file's queue and encryption, and a later
  // step's payload is not readable while the first one waits.
  await Bus.chain([
    { job: 'PlainStep' as never, payload: { n: 1 } as never },
    { job: 'SecretStep' as never, payload: { ssn: '123-45-6789' } as never },
  ]).dispatch()
  const [first] = await all('jobs')
  assert.equal(first.queue, 'plain')
  assert.ok(!first.payload.includes('123-45-6789'), 'a later encrypted step was stored in clear text')

  await advanceJobChain(await decryptEnvelopePayload(JSON.parse(first.payload)))
  const second = (await all('jobs'))[1]
  assert.equal(second.queue, 'secret')
  assert.equal(JSON.parse(second.payload).encrypted, true)
  assert.ok(!second.payload.includes('123-45-6789'))

  // The queue is unreachable when the next step is due: it is kept in
  // failed_jobs, and retrying it carries the chain on.
  await db.unsafe('DROP TABLE jobs').execute()
  await advanceJobChain(await decryptEnvelopePayload(JSON.parse(first.payload)))
  const [lost] = await all('failed_jobs')
  assert.equal(JSON.parse(lost.payload).jobName, 'SecretStep')
  assert.ok(!lost.payload.includes('123-45-6789'))
  await createJobs()
  await retryFailedJob(lost.id)
  const worker = startProcessor('secret', { pollIntervalMs: 20 })
  for (let i = 0; i < 200 && ran.length === 0; i++) await Bun.sleep(20)
  await stopProcessor({ graceMs: 1_000 })
  await worker
  assert.deepEqual(ran, [['SecretStep', { ssn: '123-45-6789' }]])

  // A batch whose second member cannot be queued does not leave the first one
  // running in a batch that can never finish.
  const good = new Job({ name: 'Good', queue: 'batch' })
  const bad = new Job({ name: 'Bad', queue: 'batch' })
  bad.dispatch = async () => { throw new Error('refused') }
  await assert.rejects(Batch.create([good, bad]).dispatch(), /refused/)
  const [partial] = await all('job_batches')
  assert.ok(partial.cancelled_at, 'a partly dispatched batch is cancelled')

  const batch = await Batch.create([good]).dispatch()
  await assert.rejects(batch.add([good, bad, good]), /refused/)
  assert.equal(await batch.pendingJobs(), 2, 'only the members that were queued are pending')
  assert.equal(await batch.failedJobs(), 2)

  // A record that is gone says nothing about whether it was cancelled.
  await db.deleteFrom('job_batches').execute()
  assert.equal(await batch.cancelled(), false)
  assert.equal(await batch.finished(), false)

  // A quarantined encrypted job is dead-lettered encrypted.
  const { quarantineJob } = await import('../../src/poison')
  await quarantineJob('SecretStep', { ssn: '987-65-4321' })
  const before = (await all('jobs')).length
  await job('SecretStep' as never, { ssn: '987-65-4321' } as never).dispatch()
  assert.equal((await all('jobs')).length, before)
  const [dead] = await all('dead_letter_jobs')
  assert.equal(dead.connection, 'database')
  assert.ok(!dead.payload.includes('987-65-4321'), 'a quarantined payload was stored in clear text')

  console.log('chain batch delivery OK')
}
finally {
  resetDatabaseConnection()
}
