import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireDbConfigLock, db, getAppliedMigrations, initializeDbConfig, recordMigrationBatch, refreshMigrations, resetDatabaseConnection, rollbackMigrations } from '../src'

describe('rolling back migrations without a down section', () => {
  let releaseLock: () => void
  let root: string
  let dir: string

  beforeAll(async () => {
    releaseLock = await acquireDbConfigLock()
    root = mkdtempSync(join(tmpdir(), 'stacks-rollback-'))
  })
  beforeEach(() => {
    dir = mkdtempSync(join(root, 'case-'))
    mkdirSync(join(dir, 'migrations'))
    initializeDbConfig({
      app: { env: 'testing' },
      database: { default: 'sqlite', connections: { sqlite: { database: join(dir, 'test.sqlite') } }, queryLogging: { enabled: false } },
    } as never)
    resetDatabaseConnection()
  })
  afterEach(() => resetDatabaseConnection())
  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
    releaseLock()
  })

  const migrationsDir = (): string => join(dir, 'migrations')

  async function apply(batch: number, files: Record<string, string>): Promise<void> {
    for (const [name, sql] of Object.entries(files)) {
      writeFileSync(join(migrationsDir(), name), sql)
      for (const statement of sql.split(';').map(part => part.trim()).filter(Boolean))
        await db.unsafe(statement).execute()
    }
    await recordMigrationBatch(Object.keys(files), batch)
  }
  const applied = async (): Promise<string[]> => (await getAppliedMigrations()).map(row => row.migration).sort()
  const names = async (type: string): Promise<string[]> =>
    (await db.unsafe(`SELECT name FROM sqlite_master WHERE type = '${type}' AND name NOT LIKE 'sqlite_%' ORDER BY name`).execute() as Array<{ name: string }>).map(row => row.name)

  test('refuses an added column on a surviving table, and changes nothing', async () => {
    await apply(1, { '001_users.sql': 'CREATE TABLE users (id INTEGER PRIMARY KEY);' })
    await apply(2, { '002_bio.sql': 'ALTER TABLE users ADD COLUMN bio TEXT;', '003_posts.sql': 'CREATE TABLE posts (id INTEGER PRIMARY KEY);' })

    await expect(rollbackMigrations({ migrationsDir: migrationsDir() })).rejects.toThrow(/cannot be undone automatically: 002_bio\.sql/)
    expect(await applied()).toEqual(['001_users.sql', '002_bio.sql', '003_posts.sql'])
    expect(await names('table')).toContain('posts')
  })

  test('previews what cannot be undone, and allowIrreversible reports what it left', async () => {
    await apply(1, { '001_users.sql': 'CREATE TABLE users (id INTEGER PRIMARY KEY);' })
    await apply(2, { '002_bio.sql': 'ALTER TABLE users ADD COLUMN bio TEXT;' })
    const left = [{ migration: '002_bio.sql', sql: 'ALTER TABLE users ADD COLUMN bio TEXT', table: 'users' }]

    expect((await rollbackMigrations({ migrationsDir: migrationsDir(), pretend: true })).irreversible).toEqual(left)
    expect(await applied()).toHaveLength(2)

    expect((await rollbackMigrations({ migrationsDir: migrationsDir(), allowIrreversible: true })).irreversible).toEqual(left)
    expect(await applied()).toEqual(['001_users.sql'])
  })

  test('drops an index added to a surviving table', async () => {
    await apply(1, { '001_users.sql': 'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT);' })
    await apply(2, { '002_index.sql': 'DROP INDEX IF EXISTS "users_email";\nCREATE UNIQUE INDEX "users_email" ON "users" ("email");' })

    await rollbackMigrations({ migrationsDir: migrationsDir() })
    expect(await names('index')).toEqual([])
    expect(await applied()).toEqual(['001_users.sql'])
  })

  test('a refresh undoes later changes by dropping the table they were made to', async () => {
    await apply(1, { '001_users.sql': 'CREATE TABLE users (id INTEGER PRIMARY KEY);' })
    await apply(2, { '002_bio.sql': 'ALTER TABLE users ADD COLUMN bio TEXT;\nCREATE INDEX users_bio ON users (bio);' })

    const result = await refreshMigrations({ migrationsDir: migrationsDir() })
    expect(result.migrated).toEqual(['001_users.sql', '002_bio.sql'])
    expect(await names('index')).toEqual(['users_bio'])
  })

  test('a rebuild that replaces a surviving table is not mistaken for a new table', async () => {
    await apply(1, { '001_orders.sql': 'CREATE TABLE orders (id INTEGER PRIMARY KEY);' })
    await apply(2, { '002_rebuild.sql': 'CREATE TABLE orders_new (id INTEGER PRIMARY KEY, total INTEGER);\nINSERT INTO orders_new (id) SELECT id FROM orders;\nDROP TABLE orders;\nALTER TABLE orders_new RENAME TO orders;' })

    await expect(rollbackMigrations({ migrationsDir: migrationsDir() })).rejects.toThrow(/002_rebuild\.sql/)
    expect(await names('table')).toContain('orders')
  })
})
