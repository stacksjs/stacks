import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, it } from 'bun:test'

const DB_PATH = join(tmpdir(), `stacks-testing-lazy-refresh-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'testing'

for (const suffix of ['', '-wal', '-shm']) {
  if (existsSync(`${DB_PATH}${suffix}`))
    unlinkSync(`${DB_PATH}${suffix}`)
}

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')

const release = await acquireDbConfigLock()
try {
  await ensureDatabaseConfigLoaded()
  initializeDbConfig({
    app: { env: 'testing' },
    database: { default: 'sqlite', connections: { sqlite: { database: DB_PATH, prefix: '' } } },
  })
}
finally {
  release()
}

const {
  assertDatabaseCount,
  assertDatabaseHas,
  clearFactoryDefinitions,
  ensureLazyDatabaseRefreshed,
  Factory,
  factory,
  isLazyDatabasePending,
  lazilyRefreshDatabase,
  resetLazyRefreshDatabase,
} = await import('../src/database')

await db.unsafe(`
  CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title VARCHAR(255) NOT NULL
  )
`).execute()

afterAll(() => {
  resetLazyRefreshDatabase()
  clearFactoryDefinitions()
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${DB_PATH}${suffix}`))
      unlinkSync(`${DB_PATH}${suffix}`)
  }
})

describe('lazilyRefreshDatabase (per-test refresh mode)', () => {
  let refreshes = 0
  const ctrl = lazilyRefreshDatabase({
    refresh: async () => {
      refreshes++
      await db.unsafe('DELETE FROM items').execute()
    },
  })

  it('does not refresh when a pure unit test never touches the database', () => {
    expect(isLazyDatabasePending()).toBe(true)
    expect(1 + 1).toBe(2)
    expect(refreshes).toBe(0)
    expect(ctrl.refreshCount()).toBe(0)
  })

  it('still skips refresh on a second pure unit test', () => {
    expect(refreshes).toBe(0)
    expect(ctrl.isRefreshed()).toBe(false)
  })

  it('triggers refresh once when assertDatabase* touches the DB', async () => {
    // Seed a leftover row directly via SQLite (outside the ORM/db hook) to
    // simulate stale state from an earlier test without triggering lazy refresh.
    const raw = new Database(DB_PATH)
    try {
      raw.run('INSERT INTO items (title) VALUES (?)', ['stale-row'])
    }
    finally {
      raw.close()
    }
    expect(refreshes).toBe(0)

    // First DB assertion triggers the deferred refresh, clearing stale-row
    await assertDatabaseCount('items', 0)
    expect(refreshes).toBe(1)
    expect(ctrl.isRefreshed()).toBe(true)

    // Subsequent writes and assertions in the same test do NOT re-run refresh
    await db.insertInto('items').values({ title: 'fresh-row' }).execute()
    await assertDatabaseHas('items', { title: 'fresh-row' })
    expect(refreshes).toBe(1)
  })

  it('triggers refresh lazily when factory().create() writes to the DB', async () => {
    Factory.define('Item', i => ({ title: `item-${i}` }))
    expect(ctrl.isRefreshed()).toBe(false)

    await factory('Item').create({ title: 'created-lazily' })
    expect(refreshes).toBe(2)
    await assertDatabaseCount('items', 1)
    await assertDatabaseHas('items', { title: 'created-lazily' })
    expect(refreshes).toBe(2)
  })

  it('coalesces concurrent ensureLazyDatabaseRefreshed() calls into a single refresh', async () => {
    const before = refreshes
    await Promise.all([
      ensureLazyDatabaseRefreshed(),
      ensureLazyDatabaseRefreshed(),
      ensureLazyDatabaseRefreshed(),
    ])
    expect(refreshes).toBe(before + 1)
  })
})

describe('lazilyRefreshDatabase (transactional mode)', () => {
  let suiteRefreshes = 0
  const ctrl = lazilyRefreshDatabase({
    useTransaction: true,
    refresh: async () => {
      suiteRefreshes++
      await db.unsafe('DELETE FROM items').execute()
    },
  })

  it('skips DB setup for pure unit test', () => {
    expect(suiteRefreshes).toBe(0)
    expect('abc'.toUpperCase()).toBe('ABC')
    expect(suiteRefreshes).toBe(0)
  })

  it('runs refresh once on first DB touch and writes inside a savepoint', async () => {
    await ensureLazyDatabaseRefreshed()
    expect(suiteRefreshes).toBe(1)
    await db.insertInto('items').values({ title: 'rolled-back-later' }).execute()
    await assertDatabaseHas('items', { title: 'rolled-back-later' })
  })

  it('rolls back previous test rows without re-running full refresh', async () => {
    await assertDatabaseCount('items', 0)
    expect(suiteRefreshes).toBe(1)
    expect(ctrl.refreshCount()).toBe(1)
  })
})
