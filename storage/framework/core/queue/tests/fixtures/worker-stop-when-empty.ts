import assert from 'node:assert/strict'

// `queue:work --stop-when-empty` against a real SQLite queue and the memory driver.
const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH } }, queryLogging: { enabled: false } } })
await db.unsafe('CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT, payload TEXT, attempts INTEGER, reserved_at BIGINT, available_at BIGINT, created_at TEXT)').execute()
await db.unsafe('CREATE TABLE failed_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, connection TEXT, queue TEXT, payload TEXT, exception TEXT, attempts INTEGER, max_attempts INTEGER, duration_ms BIGINT, failed_at TEXT, created_at TEXT, updated_at TEXT)').execute()

const { startProcessor } = await import('../../src/worker')
const { storeJob } = await import('../../src/utils')
const { getMemoryQueue } = await import('../../src/drivers/memory')

const runs: string[] = []
Object.assign(globalThis, {
  recordRun: (name: string) => { runs.push(name) },
  queueFollowUp: () => storeJob('FollowUp', { queue: 'empty', maxTries: 1 }),
  startQueue: () => storeJob('Quick', { queue: 'brand-new', maxTries: 1 }),
})
const rows = async (): Promise<any[]> => await db.selectFrom('jobs').selectAll().execute()
const now = Math.floor(Date.now() / 1000)
const envelope = (jobName: string, queue: string): string => JSON.stringify({ jobName, payload: {}, options: { queue }, envelopeVersion: 1, dispatchedAt: new Date().toISOString() })
const insert = async (jobName: string, columns: Record<string, unknown>): Promise<void> => {
  await db.insertInto('jobs').values({ queue: 'empty', payload: envelope(jobName, 'empty'), attempts: 0, reserved_at: null, available_at: 0, created_at: '2026-01-01 00:00:00', ...columns } as never).execute()
}
/** Runs a worker to its end; a worker that does not stop by itself fails the test. */
async function work(options: Record<string, unknown> = {}, queue: string | undefined = 'empty'): Promise<void> {
  const ended = await Promise.race([
    startProcessor(queue, { stopWhenEmpty: true, pollIntervalMs: 20, concurrency: 2, ...options }).then(result => result.isErr ? String(result.error) : 'ended'),
    Bun.sleep(15_000).then(() => 'still running'),
  ])
  assert.equal(ended, 'ended')
}

try {
  await work()
  assert.deepEqual(runs, [], 'an empty queue ends the worker at once')

  // A slow job queues another as its last act, and one fails once: both are worked off.
  await storeJob('Parent', { queue: 'empty', maxTries: 1 })
  await storeJob('FailsOnce', { queue: 'empty', maxTries: 2, backoff: 1 })
  // Not this worker's to wait for: a job for next week, another worker's running job, another queue.
  await insert('Later', { available_at: now + 604_800 })
  await insert('Elsewhere', { reserved_at: now, attempts: 1 })
  await insert('OtherQueue', { queue: 'other' })
  await work()
  assert.deepEqual([...runs].sort(), ['FailsOnce', 'FailsOnce', 'FollowUp', 'Parent'])
  assert.deepEqual((await rows()).map(row => JSON.parse(row.payload).jobName).sort(), ['Elsewhere', 'Later', 'OtherQueue'])

  // A worker that follows every queue also sees the one its last job started.
  runs.length = 0
  await db.deleteFrom('jobs').where('queue', '=', 'other').execute()
  await storeJob('StartsQueue', { queue: 'empty', maxTries: 1 })
  await work({}, '')
  assert.deepEqual(runs, ['StartsQueue', 'Quick'])

  // The memory driver, the same way.
  runs.length = 0
  const memory = getMemoryQueue()
  memory.push(envelope('Quick', 'empty'), { queue: 'empty' })
  memory.push(envelope('Later', 'empty'), { queue: 'empty', delay: 3600 })
  await work({ connection: 'memory' })
  assert.deepEqual(runs, ['Quick'])
  assert.equal(memory.size('empty'), 1)

  console.log('stop when empty OK')
}
finally {
  resetDatabaseConnection()
}
process.exit(0)
