// stacksjs/stacks#3587. refreshDatabase()'s SQLite fast path copied the
// schema snapshot over the live file while connections were open on it. On
// macOS that gave the path a new vnode and the next statement on an open
// handle failed with SQLITE_IOERR_VNODE, so two test files that each called
// refreshDatabase() failed together and passed alone. The snapshot is now
// restored through SQLite on the open connection.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Database as SqliteDatabase } from 'bun:sqlite'
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { db, ensureDatabaseConfigLoaded, initializeDbConfig, resolvedDatabaseConfig } from '../../database/src/utils'
import { restoreSqliteSnapshot } from '../src/database'

const dir = mkdtempSync(join(tmpdir(), 'stacks-snapshot-restore-'))
const live = join(dir, 'app_test.sqlite')
const snapshot = `${live}.snapshot`

let previous: ReturnType<typeof resolvedDatabaseConfig>

async function rows<T>(statement: string): Promise<T[]> {
  return await db.unsafe(statement).execute() as unknown as T[]
}

beforeAll(async () => {
  await ensureDatabaseConfigLoaded()
  previous = resolvedDatabaseConfig()

  // The migrated, empty-but-seeded schema a first refreshDatabase() captures.
  const file = new SqliteDatabase(live, { create: true })
  file.run('PRAGMA journal_mode = WAL')
  file.run('CREATE TABLE teams (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)')
  file.run('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER REFERENCES teams(id), email TEXT NOT NULL)')
  file.run('CREATE UNIQUE INDEX users_email_unique ON users (email)')
  file.run('CREATE VIEW user_emails AS SELECT email FROM users')
  file.run('CREATE TABLE migrations (name TEXT)')
  file.run('INSERT INTO migrations (name) VALUES (\'0001-create-users\')')
  file.run('PRAGMA wal_checkpoint(TRUNCATE)')
  file.close()
  copyFileSync(live, snapshot)

  initializeDbConfig({ database: { default: 'sqlite', connections: { ...previous.connections, sqlite: { database: live } } } })
})

afterAll(() => {
  initializeDbConfig({ database: { default: previous.driver, connections: previous.connections } })
  rmSync(dir, { recursive: true, force: true })
})

describe('restoreSqliteSnapshot()', () => {
  test('two restores with live connections in between leave every handle usable', async () => {
    // A second handle on the same file, like the model executor's.
    const other = new SqliteDatabase(live)
    const inode = statSync(live).ino

    for (let round = 0; round < 2; round++) {
      await db.unsafe('INSERT INTO teams (name) VALUES (\'core\')').execute()
      await db.unsafe('INSERT INTO users (team_id, email) VALUES (1, \'a@example.com\')').execute()
      other.run('INSERT INTO users (team_id, email) VALUES (1, \'b@example.com\')')
      expect((other.query('SELECT count(*) AS c FROM users').get() as { c: number }).c).toBe(2)

      await restoreSqliteSnapshot(snapshot)

      // The facade's handle and the other handle both answer, on the reset rows.
      expect(await rows<{ c: number }>('SELECT count(*) AS c FROM users')).toEqual([{ c: 0 }])
      expect((other.query('SELECT count(*) AS c FROM users').get() as { c: number }).c).toBe(0)
      expect(await rows<{ name: string }>('SELECT name FROM migrations')).toEqual([{ name: '0001-create-users' }])
    }

    // Ids restart, and the index and view came back with the schema.
    await db.unsafe('INSERT INTO teams (name) VALUES (\'again\')').execute()
    expect(await rows<{ id: number }>('SELECT id FROM teams')).toEqual([{ id: 1 }])
    await db.unsafe('INSERT INTO users (team_id, email) VALUES (1, \'a@example.com\')').execute()
    expect(() => other.run('INSERT INTO users (team_id, email) VALUES (1, \'a@example.com\')')).toThrow(/UNIQUE/)
    expect((other.query('SELECT count(*) AS c FROM user_emails').get() as { c: number }).c).toBe(1)

    // Still the same file: nothing was copied over it.
    expect(statSync(live).ino).toBe(inode)
    other.close()
  })

  test('restores foreign key enforcement as it found it', async () => {
    await db.unsafe('PRAGMA foreign_keys = ON').execute()
    await restoreSqliteSnapshot(snapshot)
    expect(await rows<{ foreign_keys: number }>('PRAGMA foreign_keys')).toEqual([{ foreign_keys: 1 }])
    expect(await rows<{ name: string }>('PRAGMA database_list')).not.toContainEqual(expect.objectContaining({ name: 'stacks_snapshot' }))
  })

  test('leaves no sidecars behind for a file that no longer exists', () => {
    // The live file's own WAL may exist; the snapshot never gets one.
    expect(existsSync(`${snapshot}-wal`)).toBe(false)
    expect(existsSync(`${snapshot}-shm`)).toBe(false)
  })
})
