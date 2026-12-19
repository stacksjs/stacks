import { config, queue as queueConfig } from '@stacksjs/config'
import { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } from '@stacksjs/database'
import { Database } from 'bun:sqlite'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Job } from '../src/action'
import { Batch, DispatchedBatch } from '../src/batch'
import { getMemoryQueue } from '../src/drivers/memory'
import { onQueueEvent } from '../src/events'
import { clearInlineJobs } from '../src/inline-registry'
import { restore } from '../src/testing'
import { drainMemoryQueue } from '../src/worker'

const schema = 'CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT, payload TEXT, attempts INTEGER, reserved_at INTEGER, available_at INTEGER, created_at TEXT)'
let unlock: (() => void) | undefined
let previousDriver: string | undefined

function useDatabase(database = ':memory:'): void {
  resetDatabaseConnection()
  initializeDbConfig({ app: { env: 'production' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })
}

beforeAll(async () => {
  unlock = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
})

beforeEach(async () => {
  previousDriver = process.env.QUEUE_DRIVER
  process.env.QUEUE_DRIVER = 'database'
  restore()
  useDatabase()
  await db.unsafe(schema).execute()
})

afterEach(() => {
  restore()
  if (previousDriver === undefined) delete process.env.QUEUE_DRIVER
  else process.env.QUEUE_DRIVER = previousDriver
})

afterAll(() => {
  try {
    resetDatabaseConnection()
    initializeDbConfig(config)
  }
  finally {
    unlock?.()
  }
})

test('warm ordinary and delayed enqueues retain their payload and option timing', async () => {
  const job = new Job({ name: 'DatabaseTiming', queue: 'before', tries: 3, timeout: 20, backoff: [5, 10] })
  await job.dispatch({ value: 0 })
  const ordinaryPayload = { value: 1 }
  const ordinary = job.dispatch(ordinaryPayload)
  ordinaryPayload.value = 2
  job.queue = 'ordinary'
  await ordinary

  job.queue = 'delayed-envelope'
  const delayedPayload = { value: 3 }
  const earliest = Math.floor(Date.now() / 1000)
  const delayed = job.dispatchAfter(60, delayedPayload)
  delayedPayload.value = 4
  job.queue = 'delayed-row'
  job.timeout = 40
  await delayed
  const latest = Math.floor(Date.now() / 1000)
  const rows = await db.selectFrom('jobs').orderBy('id', 'asc').selectAll().execute()
  expect(rows).toHaveLength(3)
  expect(JSON.parse(rows[1]!.payload)).toMatchObject({ payload: { value: 2 }, options: { queue: 'ordinary', tries: 3, timeout: 20, backoff: [5, 10] } })
  expect(rows[1]!.queue).toBe('ordinary')
  // Delayed dispatch serializes immediately, then awaits before reading the row queue.
  expect(JSON.parse(rows[2]!.payload)).toMatchObject({ payload: { value: 3 }, options: { queue: 'delayed-envelope', tries: 3, timeout: 20, backoff: [5, 10] } })
  expect(rows[2]!.queue).toBe('delayed-row')
  expect(rows[2]!.attempts).toBe(0)
  expect(rows[2]!.reserved_at).toBeNull()
  expect(Number(rows[2]!.available_at)).toBeGreaterThanOrEqual(earliest + 60)
  expect(Number(rows[2]!.available_at)).toBeLessThanOrEqual(latest + 60)
})

test('warm database dispatch propagates SQL and serialization errors and recovers', async () => {
  const job = new Job({ name: 'DatabaseErrors' })
  await job.dispatch({ value: 0 })
  await db.unsafe("CREATE TRIGGER block_jobs BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT, 'blocked enqueue'); END").execute()
  await expect(job.dispatch({ value: 1 })).rejects.toThrow('blocked enqueue')
  await expect(job.dispatchAfter(60, { value: 2 })).rejects.toThrow('blocked enqueue')
  await db.unsafe('DROP TRIGGER block_jobs').execute()
  await expect(job.dispatch({ value: 1n })).rejects.toThrow('BigInt')
  await expect(job.dispatchAfter(60, { value: 2n })).rejects.toThrow('BigInt')
  expect(await db.selectFrom('jobs').selectAll().execute()).toHaveLength(1)
  await job.dispatchAfter(60, { value: 3 })
  const rows = await db.selectFrom('jobs').orderBy('id', 'asc').selectAll().execute()
  expect(rows.map(row => JSON.parse(row.payload).payload.value)).toEqual([0, 3])
})

test('warm delayed dispatch defers SQL and both entrypoints observe database replacement', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'stacks-class-database-'))
  const firstPath = join(fixture, 'first.sqlite')
  const secondPath = join(fixture, 'second.sqlite')
  const first = new Database(firstPath)
  const second = new Database(secondPath)
  try {
    first.exec(schema)
    second.exec(schema)
    useDatabase(firstPath)
    const job = new Job({ name: 'DatabaseReplacement' })
    await job.dispatch({ value: 0 })
    const delayed = job.dispatchAfter(60, { value: 1 })
    expect(first.query('SELECT COUNT(*) AS n FROM jobs').get()).toEqual({ n: 1 })
    useDatabase(secondPath)
    await delayed
    expect(first.query('SELECT COUNT(*) AS n FROM jobs').get()).toEqual({ n: 1 })
    expect(second.query("SELECT json_extract(payload, '$.payload.value') AS value FROM jobs").all()).toEqual([{ value: 1 }])
    const ordinary = job.dispatch({ value: 2 })
    useDatabase(firstPath)
    await ordinary
    expect(first.query("SELECT json_extract(payload, '$.payload.value') AS value FROM jobs ORDER BY id").all()).toEqual([{ value: 0 }, { value: 2 }])
    expect(second.query('SELECT COUNT(*) AS n FROM jobs').get()).toEqual({ n: 1 })
  }
  finally {
    resetDatabaseConnection()
    first.close()
    second.close()
    rmSync(fixture, { recursive: true, force: true })
  }
})

test('each transactional class dispatch snapshots payload and options before returning', async () => {
  const backoff = [5]
  const job = new Job({ name: 'Snapshot', queue: 'first', backoff })
  const payload = { nested: { id: 1 } }
  await db.transaction(async () => {
    const first = job.dispatch(payload)
    payload.nested.id++
    job.queue = 'second'
    backoff[0] = 10
    await first
    const second = job.dispatchAfter(60, payload)
    payload.nested.id++
    job.queue = 'third'
    backoff[0] = 15
    await second
    payload.nested.id++
    job.queue = 'fourth'
    expect(await db.selectFrom('jobs').selectAll().execute()).toHaveLength(0)
  })
  const rows = await db.selectFrom('jobs').orderBy('id', 'asc').selectAll().execute()
  expect(rows.map(row => row.queue)).toEqual(['first', 'second'])
  expect(JSON.parse(rows[0]!.payload)).toMatchObject({ payload: { nested: { id: 1 } }, options: { queue: 'first', backoff: [5] } })
  expect(JSON.parse(rows[1]!.payload)).toMatchObject({ payload: { nested: { id: 2 } }, options: { queue: 'second', backoff: [10] } })
})

test('delayed dispatch enqueues and emits once after commit and never on rollback or failure', async () => {
  process.env.QUEUE_DRIVER = 'memory'
  const queue = getMemoryQueue('delayed-transaction')
  const job = new Job({ name: 'DelayedTransaction', queue: 'delayed-transaction', afterCommit: true })
  const added: unknown[] = []
  const unsubscribe = onQueueEvent('job:added', (event) => { added.push(event.data) })
  try {
    await expect(db.transaction(async () => {
      await job.dispatchAfter(0, 'rolled back')
      throw new Error('rollback')
    })).rejects.toThrow('rollback')
    expect(queue.size()).toBe(0)
    expect(added).toEqual([])
    await expect(job.dispatchAfter(1, 1n)).rejects.toThrow('BigInt')
    await db.transaction(async () => {
      await job.dispatchAfter(60, 'committed')
      expect(queue.size()).toBe(0)
      expect(added).toEqual([])
    })
    expect(queue.size()).toBe(1)
    expect(queue.readySize()).toBe(0)
    expect(added).toEqual(['committed'])
  }
  finally {
    unsubscribe()
    queue.clear('delayed-transaction')
  }
})

describe('memory worker with SQLite batch storage', () => {
  const queue = 'batch-members'
  let settings: { batching?: unknown }
  let previousBatching: unknown

  beforeEach(async () => {
    process.env.QUEUE_DRIVER = 'memory'
    settings = queueConfig as typeof settings
    previousBatching = settings.batching
    settings.batching = { driver: 'database' }
    await db.unsafe(`CREATE TABLE job_batches (
      id TEXT PRIMARY KEY, name TEXT, total_jobs INTEGER, pending_jobs INTEGER, failed_jobs INTEGER,
      failed_job_ids TEXT, options TEXT, cancelled_at TEXT, created_at TEXT, finished_at TEXT,
      then_handler TEXT, catch_handler TEXT, finally_handler TEXT
    )`).execute()
  })

  afterEach(() => {
    settings.batching = previousBatching
    getMemoryQueue(queue).clear(queue)
    clearInlineJobs()
  })

  test('acknowledges cancelled members without executing the handler', async () => {
    let calls = 0
    const member = new Job({ name: 'CancelledMember', queue, handle() { calls++ } })
    const batch = await Batch.create([member]).dispatch()
    await batch.cancel()
    expect(await drainMemoryQueue(queue)).toBe(1)
    expect(calls).toBe(0)
    expect(getMemoryQueue(queue).size()).toBe(0)
    expect(getMemoryQueue(queue).failedJobs(queue)).toHaveLength(0)
  })

  test('counts progress once per success and completes only after a retry succeeds', async () => {
    const events: (string | number)[] = []
    let attempts = 0
    const first = new Job({ name: 'FirstMember', queue, handle() {} })
    const retry = new Job({
      name: 'RetryMember',
      queue,
      tries: 2,
      handle() {
        if (++attempts === 1) throw new Error('transient')
      },
    })
    const batch = await Batch.create([first, retry])
      .progress(async (current) => {
        if (current instanceof DispatchedBatch)
          events.push(await current.progress())
      })
      .then(() => { events.push('then') })
      .catch(() => { events.push('catch') })
      .finally(() => { events.push('finally') })
      .dispatch()

    expect(await drainMemoryQueue(queue, 2)).toBe(2)
    expect(events).toEqual([50])
    expect(await batch.pendingJobs()).toBe(1)
    expect(await batch.failedJobs()).toBe(0)
    expect(await drainMemoryQueue(queue)).toBe(1)
    expect(await batch.pendingJobs()).toBe(0)
    expect(await batch.finished()).toBe(true)
    expect(events).toEqual([50, 100, 'then', 'finally'])
  })

  test('records one failure after all retries are exhausted', async () => {
    const events: string[] = []
    const member = new Job({ name: 'FailedMember', queue, tries: 2, handle() { throw new Error('exhausted') } })
    const batch = await Batch.create([member])
      .then(() => { events.push('then') })
      .catch((current, error) => {
        if (current instanceof DispatchedBatch)
          events.push(error.message, current.id)
      })
      .finally(() => { events.push('finally') })
      .dispatch()
    expect(await drainMemoryQueue(queue)).toBe(2)
    expect(await batch.pendingJobs()).toBe(0)
    expect(await batch.failedJobs()).toBe(1)
    expect(await batch.failedJobIds()).toHaveLength(1)
    expect(await batch.cancelled()).toBe(true)
    expect(events).toEqual(['exhausted', batch.id, 'finally'])
  })
})
