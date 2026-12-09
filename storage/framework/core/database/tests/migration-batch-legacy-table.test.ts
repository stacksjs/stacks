import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setConfig } from '@stacksjs/query-builder'
import { recordMigrationBatch } from '../src/rollback'
import { db, resetDatabaseConnection } from '../src/utils'

// A `migrations` table created by a release before batches were tracked has no
// unique constraint on the name. Recording a batch used to be an upsert
// (ON CONFLICT on PostgreSQL and SQLite, ON DUPLICATE KEY on MySQL), which needs
// one: PostgreSQL refused it, so LogHQ's first deploy on 0.75.805 stopped after
// its migrations had run. SQLite refuses it the same way, which is what lets
// this file reproduce it.

const dirs: string[] = []

function legacyDatabase(): void {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-db-legacy-batch-'))
  dirs.push(dir)
  const dbPath = join(dir, 'test.sqlite')
  process.env.DB_CONNECTION = 'sqlite'
  process.env.DB_DATABASE = dbPath
  process.env.DB_DATABASE_PATH = dbPath
  setConfig({ dialect: 'sqlite', database: { database: dbPath } })
  resetDatabaseConnection()
}

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

async function rows(): Promise<{ migration: string, batch: number }[]> {
  const result = await db.unsafe('SELECT migration, batch FROM migrations ORDER BY migration').execute() as { migration: string, batch: number }[]
  return result.map(row => ({ migration: String(row.migration), batch: Number(row.batch) }))
}

describe('recording a batch in a migrations table with no unique name', () => {
  test('an applied migration is restamped, not duplicated', async () => {
    legacyDatabase()
    await db.unsafe('CREATE TABLE migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, migration TEXT NOT NULL, batch INTEGER)').execute()
    await db.unsafe('INSERT INTO migrations (migration, batch) VALUES (?, ?)', ['001_old.sql', 1]).execute()

    await recordMigrationBatch(['001_old.sql'], 2)

    expect(await rows()).toEqual([{ migration: '001_old.sql', batch: 2 }])
  })

  test('a new migration is added under the batch', async () => {
    legacyDatabase()
    await db.unsafe('CREATE TABLE migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, migration TEXT NOT NULL, batch INTEGER)').execute()
    await db.unsafe('INSERT INTO migrations (migration, batch) VALUES (?, ?)', ['001_old.sql', 1]).execute()

    const batch = await recordMigrationBatch(['002_new.sql', '003_newer.sql'])

    expect(batch).toBe(2)
    expect(await rows()).toEqual([
      { migration: '001_old.sql', batch: 1 },
      { migration: '002_new.sql', batch: 2 },
      { migration: '003_newer.sql', batch: 2 },
    ])
  })
})
