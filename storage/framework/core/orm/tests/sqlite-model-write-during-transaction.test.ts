/**
 * Regression tests for stacksjs/stacks#3757:
 * On SQLite, a model write (or direct db write) issued from another async
 * context while a `db.transaction()` is open across an `await` must queue
 * asynchronously behind the open transaction instead of:
 *   1. Blocking the JS thread for the full `busy_timeout` (5 s) and failing
 *      with `SQLITE_BUSY` when hitting a second SQLite handle;
 *   2. Causing `SQLITE_BUSY_SNAPSHOT` (517) on the open deferred transaction;
 *   3. Silently joining the open transaction on the shared handle and rolling
 *      back when the unrelated transaction throws.
 *
 * Also pins single-handle sharing between `createQueryBuilder()` and the model
 * executor for file-backed SQLite databases, and preserves synchronous return
 * values when no competing transaction is open.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const dir = mkdtempSync(join(tmpdir(), 'stacks-3757-'))
const file = join(dir, 'test.sqlite')
const origConnection = process.env.DB_CONNECTION
const origDbPath = process.env.DB_DATABASE_PATH
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = file

const {
  acquireDbConfigLock,
  closeDatabaseConnection,
  db,
  ensureDatabaseConfigLoaded,
  initializeDbConfig,
} = await import('@stacksjs/database')
const { defineModel } = await import('../src/define-model')
const { executeOrmWrite } = await import('../src/relations-runtime')
const { createQueryBuilder, getDatabase, releaseOrm, resetConnection } = await import('@stacksjs/query-builder')
const { configureOrm: rawConfigureOrm } = await import('bun-query-builder')

const isPromise = (value: unknown): boolean =>
  Boolean(value) && typeof (value as { then?: unknown }).then === 'function'

let unlock: () => void
// eslint-disable-next-line ts/no-explicit-any -- synthetic test models scoped to this file
let Team: any
// eslint-disable-next-line ts/no-explicit-any -- synthetic test models scoped to this file
let AuditedTeam: any

beforeAll(async () => {
  unlock = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
  resetConnection()
  initializeDbConfig({
    database: {
      default: 'sqlite',
      connections: { sqlite: { database: file }, mysql: {}, postgres: {} },
    },
  })

  await db.unsafe(`
    CREATE TABLE teams_3757 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      created_at TEXT,
      updated_at TEXT
    )
  `).execute()
  await db.unsafe(`
    CREATE TABLE team_notes_3757 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_name TEXT NOT NULL,
      created_at TEXT,
      updated_at TEXT
    )
  `).execute()

  Team = defineModel({
    name: 'Team3757',
    table: 'teams_3757',
    primaryKey: 'id',
    autoIncrement: true,
    traits: { useTimestamps: true },
    attributes: {
      name: { type: 'string', fillable: true },
    },
  } as const)

  const Note = defineModel({
    name: 'TeamNote3757',
    table: 'team_notes_3757',
    primaryKey: 'id',
    autoIncrement: true,
    traits: { useTimestamps: true },
    attributes: {
      team_name: { type: 'string', fillable: true },
    },
  } as const)

  AuditedTeam = defineModel({
    name: 'AuditedTeam3757',
    table: 'teams_3757',
    primaryKey: 'id',
    autoIncrement: true,
    traits: { useTimestamps: true },
    hooks: {
      afterCreate: async (model: any) => {
        await db.transaction(async () => {
          await Note.create({ team_name: String(model._attributes?.name ?? model.name) })
        })
      },
    },
    attributes: {
      name: { type: 'string', fillable: true },
    },
  } as const)
})

beforeEach(async () => {
  await db.unsafe('DELETE FROM team_notes_3757').execute()
  await db.unsafe('DELETE FROM teams_3757').execute()
  await db.unsafe("DELETE FROM sqlite_sequence WHERE name IN ('teams_3757', 'team_notes_3757')").execute()
})

afterAll(async () => {
  releaseOrm()
  await closeDatabaseConnection()
  if (origConnection === undefined) delete process.env.DB_CONNECTION
  else process.env.DB_CONNECTION = origConnection
  if (origDbPath === undefined) delete process.env.DB_DATABASE_PATH
  else process.env.DB_DATABASE_PATH = origDbPath
  unlock?.()
  rmSync(dir, { recursive: true, force: true })
})

async function teamNames(): Promise<string[]> {
  const rows = await db.unsafe<{ name: string }>('SELECT name FROM teams_3757 ORDER BY id').execute()
  return rows.map(row => row.name)
}

describe('SQLite model writes during another request db.transaction() (stacksjs/stacks#3757)', () => {
  it('shares a single file-backed SQLite Database handle between db and the model executor', () => {
    const qb = createQueryBuilder() as unknown as { sql?: { _wrapper?: { database?: unknown } } }
    const qbRawDb = qb.sql?._wrapper?.database
    expect(qbRawDb).toBeDefined()
    expect(getDatabase()).toBe(qbRawDb)
  })

  it('queues Model.create() behind a deferred SELECT -> sleep -> UPDATE transaction without SQLITE_BUSY or SQLITE_BUSY_SNAPSHOT', async () => {
    await Team.create({ name: 'Alpha Co' })

    const startedAt = performance.now()
    let heartbeatTicks = 0
    const heartbeat = setInterval(() => { heartbeatTicks++ }, 10)

    try {
      const tx = db.transaction(async (t: any) => {
        await t.selectFrom('teams_3757').select(['id']).execute()
        await Bun.sleep(60)
        await t.updateTable('teams_3757').set({ name: 'Bravo Co' }).where('id', '=', 1).execute()
      })
      await Bun.sleep(20)
      const elsewhere = (async () => Team.create({ name: 'Elsewhere Co' }))()

      const results = await Promise.allSettled([tx, elsewhere])
      const elapsedMs = performance.now() - startedAt

      expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled'])
      expect(elapsedMs).toBeLessThan(2000)
      expect(heartbeatTicks).toBeGreaterThanOrEqual(2)
      expect(await teamNames()).toEqual(['Bravo Co', 'Elsewhere Co'])
    }
    finally {
      clearInterval(heartbeat)
    }
  })

  it('queues Model.create(), update, instance save, delete, and executeOrmWrite behind a write-locked transaction', async () => {
    const alpha = await Team.create({ name: 'Alpha Co' })
    const toUpdate = await Team.create({ name: 'Mutable Co' })
    const toDelete = await Team.create({ name: 'Disposable Co' })

    const startedAt = performance.now()
    const tx = db.transaction(async (t: any) => {
      await t.updateTable('teams_3757').set({ name: 'Locked Co' }).where('id', '=', alpha.id).execute()
      await Bun.sleep(60)
    }, { sqliteMode: 'immediate' })

    await Bun.sleep(15)
    const createCall = (async () => Team.create({ name: 'Created Outside' }))()
    const updateCall = (async () => Team.update(toUpdate.id, { name: 'Updated Outside' }))()
    const deleteCall = (async () => Team.delete(toDelete.id))()
    const rawOrmCall = executeOrmWrite('INSERT INTO teams_3757 (name) VALUES (?)', ['Raw ORM Outside'])

    const results = await Promise.allSettled([tx, createCall, updateCall, deleteCall, rawOrmCall])
    const elapsedMs = performance.now() - startedAt

    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'])
    expect(elapsedMs).toBeLessThan(2000)
    expect(await teamNames()).toEqual(['Locked Co', 'Updated Outside', 'Created Outside', 'Raw ORM Outside'])
  })

  it('does not let a rolling-back transaction undo concurrent external model or db writes', async () => {
    const alpha = await Team.create({ name: 'Alpha Co' })
    const savedOutside = Team.make({ name: 'Saved Outside' })

    const tx = db.transaction(async (t: any) => {
      await t.updateTable('teams_3757').set({ name: 'Should Rollback' }).where('id', '=', alpha.id).execute()
      await Team.create({ name: 'Inside Ghost' })
      await Bun.sleep(50)
      throw new Error('intentional rollback')
    })

    await Bun.sleep(15)
    const extModelCreate = (async () => Team.create({ name: 'External Model Create' }))()
    const extInstanceSave = (async () => savedOutside.save())()
    const extDbInsert = db.insertInto('teams_3757').values({ name: 'External Db Insert' }).execute()
    const extDbUnsafe = db.unsafe('INSERT INTO teams_3757 (name) VALUES (?)', ['External Db Unsafe']).execute()

    const results = await Promise.allSettled([tx, extModelCreate, extInstanceSave, extDbInsert, extDbUnsafe])
    expect(results.map(r => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'])

    const names = await teamNames()
    expect(names).toContain('Alpha Co')
    expect(names).not.toContain('Should Rollback')
    expect(names).not.toContain('Inside Ghost')
    expect(names).toContain('External Model Create')
    expect(names).toContain('Saved Outside')
    expect(names).toContain('External Db Insert')
    expect(names).toContain('External Db Unsafe')
  })

  it('preserves FIFO order between tx1 -> external model write -> tx2 without deadlock', async () => {
    const order: string[] = []
    const tx1 = db.transaction(async (t: any) => {
      await t.insertInto('teams_3757').values({ name: 'Tx1' }).execute()
      await Bun.sleep(40)
      order.push('tx1')
    })
    await Bun.sleep(10)
    const ext = Promise.resolve().then(async () => {
      await Team.create({ name: 'Middle' })
      order.push('middle')
    })
    await Bun.sleep(5)
    const tx2 = db.transaction(async (t: any) => {
      await t.insertInto('teams_3757').values({ name: 'Tx2' }).execute()
      order.push('tx2')
    })

    const results = await Promise.allSettled([tx1, ext, tx2])
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled'])
    expect(order).toEqual(['tx1', 'middle', 'tx2'])
    expect(await teamNames()).toEqual(['Tx1', 'Middle', 'Tx2'])
  })

  it('does not deadlock when a queued model write runs an afterCreate hook that opens db.transaction()', async () => {
    const tx = db.transaction(async (t: any) => {
      await t.insertInto('teams_3757').values({ name: 'Holding Tx' }).execute()
      await Bun.sleep(40)
    })
    await Bun.sleep(10)
    const queued = (async () => AuditedTeam.create({ name: 'Hooked Team' }))()

    const results = await Promise.allSettled([tx, queued])
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(await teamNames()).toEqual(['Holding Tx', 'Hooked Team'])

    const notes = await db.unsafe<{ team_name: string }>('SELECT team_name FROM team_notes_3757 ORDER BY id').execute()
    expect(notes.map(n => n.team_name)).toEqual(['Hooked Team'])
  })

  it('still queues without SQLITE_BUSY even if a separate model handle was forced via raw configureOrm()', async () => {
    const alpha = await Team.create({ name: 'Alpha Co' })
    rawConfigureOrm({ database: file })

    try {
      const startedAt = performance.now()
      const tx = db.transaction(async (t: any) => {
        await t.updateTable('teams_3757').set({ name: 'Updated Under Lock' }).where('id', '=', alpha.id).execute()
        await Bun.sleep(60)
      })
      await Bun.sleep(15)
      const elsewhere = (async () => Team.create({ name: 'Two-Handle Queued' }))()

      const results = await Promise.allSettled([tx, elsewhere])
      const elapsedMs = performance.now() - startedAt

      expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled'])
      expect(elapsedMs).toBeLessThan(2000)
      expect(await teamNames()).toEqual(['Updated Under Lock', 'Two-Handle Queued'])
    }
    finally {
      // Restore the shared binding for any subsequent tests.
      releaseOrm()
      createQueryBuilder()
    }
  })

  it('keeps synchronous model and db writes promise-free when no competing transaction is open', () => {
    const created = Team.create({ name: 'Sync Team' })
    expect(isPromise(created)).toBe(false)
    expect(created.name).toBe('Sync Team')

    const inserted = db.insertInto('teams_3757').values({ name: 'Sync Db' }).execute()
    expect(isPromise(inserted)).toBe(false)
  })
})
