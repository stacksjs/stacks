import assert from 'node:assert/strict'
import { startMemoryRedis } from './memory-redis'

// Batches kept in Redis, with the database standing in while Redis is away,
// and batches dispatched inside a transaction.
const redis = startMemoryRedis()
const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
const queue = config.queue as any
queue.batching = { driver: 'redis', prefix: 'fixture' }
queue.connections = { ...queue.connections, redis: { redis: { url: redis.url } } }

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH } }, queryLogging: { enabled: false } } })
const { Batch, Job } = await import('../../src/index')
const { isBatchCancelled, recordBatchJobCompletion, recordBatchJobFailure } = await import('../../src/batch')
const hashOf = (id: string) => redis.hashes.get(`fixture:batch:${id}`)
const member = (): InstanceType<typeof Job> => new Job({ name: 'Member', queue: 'batch' })

try {
  // Only Redis, no job_batches table: a pruned batch is absent, not an error.
  await db.unsafe('CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT, payload TEXT, attempts INTEGER, reserved_at BIGINT, available_at BIGINT, created_at TEXT)').execute()
  assert.equal(await Batch.find('gone'), null)
  await recordBatchJobCompletion('gone')
  assert.equal(hashOf('gone'), undefined, 'counting down a batch that is not there must not create one')
  redis.down = true
  await assert.rejects(Batch.create([member()]).dispatch(), /LOADING/, 'the Redis error is reported, not the missing stand-in table')
  redis.down = false

  await db.unsafe('CREATE TABLE job_batches (id TEXT PRIMARY KEY, name TEXT, total_jobs INTEGER, pending_jobs INTEGER, failed_jobs INTEGER, failed_job_ids TEXT, options TEXT, cancelled_at TEXT, created_at TEXT, finished_at TEXT, then_handler TEXT, catch_handler TEXT, finally_handler TEXT)').execute()

  // Redis is away while the batch is dispatched, and back for its jobs.
  const ran: string[] = []
  redis.down = true
  const stoodIn = await Batch.create([member(), member()])
    .then(() => { ran.push('then') })
    .finally(() => { ran.push('finally') })
    .dispatch()
  redis.down = false
  assert.equal(await stoodIn.pendingJobs(), 2, 'the batch is found where it was stored')
  assert.deepEqual((await Batch.all()).map(batch => batch.id), [stoodIn.id])
  await recordBatchJobCompletion(stoodIn.id)
  assert.deepEqual(ran, [], 'one of two jobs is not a finished batch')
  await stoodIn.add([member()])
  assert.equal(await stoodIn.pendingJobs(), 2)
  await recordBatchJobCompletion(stoodIn.id)
  await recordBatchJobCompletion(stoodIn.id)
  assert.deepEqual(ran, ['then', 'finally'])
  assert.equal(hashOf(stoodIn.id), undefined, 'nothing half-built was left in Redis')

  // A batch in Redis stays there: a blip is an error, not a lost update.
  const stored = await Batch.create([member(), member()]).allowFailures().dispatch()
  assert.ok(hashOf(stored.id))
  redis.down = true
  await assert.rejects(stored.cancel(), /LOADING/)
  await assert.rejects(stored.delete(), /LOADING/)
  await assert.rejects(recordBatchJobFailure(stored.id, 'x', new Error('x')), /LOADING/)
  assert.equal(await isBatchCancelled(stored.id), false, 'a job is not dropped because its batch cannot be read')
  redis.down = false
  await stored.cancel()
  assert.equal(await isBatchCancelled(stored.id), true)

  // Rolled back: no member was dispatched, so no record may wait for them.
  await db.unsafe('DELETE FROM jobs').execute()
  let rolledBack = ''
  await assert.rejects(db.transaction(async () => {
    rolledBack = (await Batch.create([member()]).dispatch()).id
    assert.ok(hashOf(rolledBack))
    throw new Error('rolled back')
  }), /rolled back/)
  await Bun.sleep(20)
  assert.equal(hashOf(rolledBack), undefined)
  assert.equal((await db.unsafe('SELECT id FROM jobs').execute()).length, 0)

  let committed = ''
  await db.transaction(async () => { committed = (await Batch.create([member()]).dispatch()).id })
  await Bun.sleep(20)
  assert.ok(hashOf(committed))
  assert.equal((await db.unsafe('SELECT id FROM jobs').execute()).length, 1)

  // The queue refuses the members after the commit: the batch still ends.
  let failed: Awaited<ReturnType<typeof stored.fresh>> = null
  const ended: string[] = []
  await db.transaction(async () => {
    const batch = await Batch.create([member(), member()]).allowFailures().finally(() => { ended.push('finally') }).dispatch()
    committed = batch.id
    await db.unsafe('DROP TABLE jobs').execute()
  })
  for (let i = 0; i < 100 && ended.length === 0; i++) await Bun.sleep(20)
  failed = await (await Batch.find(committed))!.fresh()
  assert.equal(failed!.pending_jobs, 0)
  assert.equal(failed!.failed_jobs, 2)
  assert.deepEqual(JSON.parse(failed!.failed_job_ids), [`${committed}:0`, `${committed}:1`])
  assert.deepEqual(ended, ['finally'])

  console.log('batch store OK')
}
finally {
  resetDatabaseConnection()
  redis.stop()
}
process.exit(0)
