import assert from 'node:assert/strict'
import process from 'node:process'

const dialect = process.env.DB_CONNECTION ?? 'sqlite'
const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, ensureDatabaseConfigLoaded, initializeDbConfig, sqliteWriteOptions } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: {
  default: dialect,
  connections: {
    [dialect]: dialect === 'sqlite'
      ? { database: process.env.DB_DATABASE_PATH }
      : { name: process.env.DB_DATABASE, host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_USERNAME, password: process.env.DB_PASSWORD, ssl: process.env.DB_SSL === 'true' },
  },
  queryLogging: { enabled: false },
} } as never)
const id = { sqlite: 'INTEGER PRIMARY KEY AUTOINCREMENT', postgres: 'BIGSERIAL PRIMARY KEY', mysql: 'BIGINT AUTO_INCREMENT PRIMARY KEY' }[dialect]
await db.unsafe(`CREATE TABLE jobs (id ${id}, queue VARCHAR(50), payload TEXT, attempts INTEGER, reserved_at BIGINT, available_at BIGINT)`).execute()
const { claimPendingJobs } = await import('../../src/claim')

async function fill(count: number): Promise<void> {
  await db.unsafe('DELETE FROM jobs').execute()
  for (let i = 0; i < count; i++)
    await db.unsafe(`INSERT INTO jobs (queue, payload, attempts, available_at) VALUES ('default', '{"n":${i}}', 0, 0)`).execute()
}
const claim = (limit: number, stampPayload = async (payload: string) => payload) => claimPendingJobs({
  queue: 'default',
  limit,
  stampPayload,
  write: fn => (dialect === 'sqlite' ? db.transaction(async tx => fn(tx), sqliteWriteOptions()) : fn(db)) as never,
  isRunning: () => true,
})

const WORKERS = 12
await fill(WORKERS)
const each = await Promise.all(Array.from({ length: WORKERS }, () => claim(1)))
assert.deepEqual(each.map(jobs => jobs.length), Array.from({ length: WORKERS }, () => 1), 'every worker got a job')
assert.equal(new Set(each.flat().map(job => String(job.id))).size, WORKERS, 'and none got the same one')
assert.deepEqual(await claim(5), [], 'nothing is left')

// One worker alone takes the oldest, in order, and leaves the rest.
await fill(8)
assert.deepEqual((await claim(3)).map(job => JSON.parse(job.payload).n), [0, 1, 2])

// A job that can never be taken does not hold up, or trap, the worker.
await fill(3)
const taken = await claim(2, async (payload) => {
  if (payload.includes('"n":0')) await db.unsafe(`UPDATE jobs SET payload = '{"n":0,"moved":true}' WHERE payload = '{"n":0}'`).execute()
  return payload
})
assert.deepEqual(taken.map(job => JSON.parse(job.payload).n), [1, 2])

console.log('claim contention OK')
process.exit(0)
