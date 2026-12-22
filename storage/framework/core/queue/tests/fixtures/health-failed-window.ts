import assert from 'node:assert/strict'

// checkQueueHealth against a real SQLite `failed_jobs` table.
const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH } }, queryLogging: { enabled: false } } })
await db.unsafe('CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT, payload TEXT, attempts INTEGER, reserved_at BIGINT, available_at BIGINT, created_at TEXT)').execute()
await db.unsafe('CREATE TABLE failed_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, connection TEXT, queue TEXT, payload TEXT, exception TEXT, attempts INTEGER, max_attempts INTEGER, duration_ms BIGINT, failed_at TEXT, created_at TEXT, updated_at TEXT)').execute()

const { checkQueueHealth, failedJobCutoff } = await import('../../src/health')

let written = 0
async function fail(count: number, hoursAgo: number, queue = 'default'): Promise<void> {
  const failedAt = failedJobCutoff(hoursAgo)
  for (let i = 0; i < count; i++)
    await db.insertInto('failed_jobs').values({ uuid: `f${++written}`, connection: 'database', queue, payload: '{}', exception: 'boom', attempts: 1, max_attempts: 1, duration_ms: 1, failed_at: failedAt } as never).execute()
}

try {
  // Hundreds of failures from last month, none since: nothing is wrong now.
  await fail(150, 24 * 30)
  let health = await checkQueueHealth()
  assert.equal(health.status, 'healthy')
  assert.equal(health.metrics.totalFailed, 0)
  assert.deepEqual(health.alerts, [])

  // The history is still there for a caller that asks for all of it.
  health = await checkQueueHealth({ failedWindowHours: 0 })
  assert.equal(health.status, 'unhealthy')
  assert.equal(health.metrics.totalFailed, 150)

  // One failure on an idle queue is not a 100% error rate worth paging about.
  await fail(1, 1)
  health = await checkQueueHealth()
  assert.equal(health.status, 'healthy')
  assert.equal(health.metrics.totalFailed, 1)
  assert.equal(health.metrics.errorRate, 1)

  // Failures happening now still count, per queue and by rate.
  await fail(11, 2, 'mail')
  health = await checkQueueHealth({ maxErrorRateWarning: 2, maxErrorRateCritical: 2 })
  assert.equal(health.status, 'degraded')
  assert.equal(health.queues.find(queue => queue.name === 'mail')?.status, 'degraded')
  assert.equal((await checkQueueHealth()).status, 'unhealthy')

  console.log('health failed window OK')
}
finally {
  await resetDatabaseConnection?.()
}
