import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let root: string
let migrations: string
let databasePath: string

const SCHEMA_FILE = '0000000000-squashed-schema.sql'

async function step(name: string, env: Record<string, string> = {}): Promise<Record<string, any>> {
  const child = Bun.spawn([
    process.execPath,
    `--config=${join(root, 'bunfig.toml')}`,
    '--no-env-file',
    `${import.meta.dir}/fixtures/migrate-squash.ts`,
  ], {
    cwd: join(import.meta.dir, '../../../../..'),
    env: {
      ...process.env,
      APP_ENV: 'test',
      FIXTURE_STEP: name,
      DB_CONNECTION: 'sqlite',
      DB_DATABASE_PATH: databasePath,
      DB_MIGRATIONS_PATH: migrations,
      DB_SNAPSHOT_PATH: root,
      STACKS_CANONICAL_FEATURES: '1',
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  const line = stdout.trim().split('\n').reverse().find(candidate => candidate.startsWith('{'))
  if (code !== 0 || !line)
    throw new Error(`fixture step ${name} exited ${code}\n${stdout}\n${stderr}`)
  return JSON.parse(line)
}

function query<T = Record<string, any>>(path: string, sql: string): T[] {
  const db = new Database(path)
  try {
    return db.query(sql).all() as T[]
  }
  finally {
    db.close()
  }
}

const schemaOf = (path: string): string[] =>
  query<{ sql: string }>(path, `SELECT sql FROM sqlite_master WHERE tbl_name IN ('teams', 'projects') AND sql IS NOT NULL ORDER BY name`).map(row => row.sql)

const ledgerOf = (path: string): string[] =>
  query<{ migration: string }>(path, 'SELECT migration FROM migrations ORDER BY migration').map(row => row.migration)

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stacks-migrate-squash-'))
  migrations = join(root, 'migrations')
  databasePath = join(root, 'app.sqlite')
  await mkdir(migrations, { recursive: true })
  await writeFile(join(root, 'bunfig.toml'), '# no preload\n')
  await writeFile(
    join(migrations, '0000000001-create-teams-table.sql'),
    'CREATE TABLE "teams" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" TEXT);\n',
  )
  await writeFile(
    join(migrations, '0000000002-create-projects-table.sql'),
    'CREATE TABLE "projects" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "team_id" INTEGER, "name" TEXT, "archived" INTEGER);\n'
    + 'CREATE INDEX "projects_team_id_index" ON "projects" ("team_id");\n',
  )
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('buddy migrate:squash', () => {
  it('writes the applied schema into one generated file, without the tables created in code', async () => {
    expect((await step('migrate')).ok).toBe(true)

    const result = await step('squash')
    expect(result.squashed).toEqual(['0000000001-create-teams-table.sql', '0000000002-create-projects-table.sql'])
    expect(result.pruned).toEqual([])

    const sql = readFileSync(join(migrations, SCHEMA_FILE), 'utf8')
    expect(sql.startsWith('-- qb:generated\n')).toBe(true)
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "teams"')
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "projects"')
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS "projects_team_id_index"')
    expect(sql).toContain(`INSERT OR IGNORE INTO migrations (migration) VALUES ('0000000002-create-projects-table.sql');`)

    // `buddy migrate` creates these in code, and creates them again on a fresh database.
    expect(query(databasePath, `SELECT name FROM sqlite_master WHERE name = 'notifications'`)).toHaveLength(1)
    expect(sql).not.toContain('notifications')
    expect(sql).not.toMatch(/CREATE TABLE IF NOT EXISTS "?migrations/)

    expect(existsSync(join(migrations, '0000000001-create-teams-table.sql'))).toBe(true)
  }, 60_000)

  it('deletes the migrations the schema file replaces with --prune', async () => {
    await step('migrate')

    const result = await step('squash', { FIXTURE_PRUNE: '1' })

    expect(result.pruned).toEqual(['0000000001-create-teams-table.sql', '0000000002-create-projects-table.sql'])
    expect(await readdir(migrations)).toEqual([SCHEMA_FILE])
  }, 60_000)

  it('keeps the whole schema when squashed again before the next migrate', async () => {
    await step('migrate')
    await step('squash', { FIXTURE_PRUNE: '1' })
    const first = readFileSync(join(migrations, SCHEMA_FILE), 'utf8')

    expect((await step('squash')).squashed).toEqual(['0000000001-create-teams-table.sql', '0000000002-create-projects-table.sql'])
    expect(readFileSync(join(migrations, SCHEMA_FILE), 'utf8')).toBe(first)
  }, 60_000)

  it('loads the schema file first on a fresh database, then runs newer migrations against it', async () => {
    await step('migrate')
    await step('squash', { FIXTURE_PRUNE: '1' })
    await writeFile(join(migrations, '0000000003-alter-projects-columns.sql'), 'ALTER TABLE "projects" DROP COLUMN "archived";\n')

    const fresh = join(root, 'fresh.sqlite')
    expect((await step('pending', { DB_DATABASE_PATH: fresh })).pending).toEqual([SCHEMA_FILE, '0000000003-alter-projects-columns.sql'])
    expect(await step('migrate', { DB_DATABASE_PATH: fresh })).toEqual({ ok: true, message: 'Applied 1 migration.' })
    expect(await step('migrate')).toEqual({ ok: true, message: 'Applied 1 migration.' })

    expect(schemaOf(fresh).join('\n')).not.toContain('archived')
    expect(schemaOf(fresh)).toEqual(schemaOf(databasePath))
    expect(ledgerOf(fresh)).toEqual(ledgerOf(databasePath))
  }, 60_000)

  it('skips the migrations the schema file replaces on a fresh database', async () => {
    await step('migrate')
    await step('squash')
    await appendFile(join(migrations, '0000000001-create-teams-table.sql'), 'CREATE TABLE "replaced_migration_ran" ("id" INTEGER);\n')

    const fresh = join(root, 'fresh.sqlite')
    expect((await step('pending', { DB_DATABASE_PATH: fresh })).pending).toEqual([SCHEMA_FILE])
    expect((await step('migrate', { DB_DATABASE_PATH: fresh })).ok).toBe(true)

    expect(query(fresh, `SELECT name FROM sqlite_master WHERE name = 'replaced_migration_ran'`)).toEqual([])
    expect(ledgerOf(fresh)).toEqual([SCHEMA_FILE, '0000000001-create-teams-table.sql', '0000000002-create-projects-table.sql'])
  }, 60_000)

  it('records the schema file on an existing database without running it', async () => {
    await step('migrate')
    await step('squash', { FIXTURE_PRUNE: '1' })
    await appendFile(join(migrations, SCHEMA_FILE), 'CREATE TABLE "schema_file_ran" ("id" INTEGER);\n')

    expect((await step('pending')).pending).toEqual([])
    expect(await step('migrate')).toEqual({ ok: true, message: 'Nothing to migrate.' })

    expect(ledgerOf(databasePath)).toContain(SCHEMA_FILE)
    expect(query(databasePath, `SELECT name FROM sqlite_master WHERE name = 'schema_file_ran'`)).toEqual([])
  }, 60_000)

  it('refuses to squash while migrations have not run', async () => {
    await step('migrate')
    await writeFile(join(migrations, '0000000003-create-tasks-table.sql'), 'CREATE TABLE "tasks" ("id" INTEGER PRIMARY KEY AUTOINCREMENT);\n')

    const result = await step('squash')

    expect(result.ok).toBe(false)
    expect(result.message).toContain('0000000003-create-tasks-table.sql')
    expect(result.message).toContain('./buddy migrate')
    expect(existsSync(join(migrations, SCHEMA_FILE))).toBe(false)
  }, 60_000)

  it('refuses a database other than SQLite, naming it', async () => {
    const result = await step('squash', { DB_CONNECTION: 'postgres' })

    expect(result.ok).toBe(false)
    expect(result.message).toContain('postgres')
    expect(existsSync(join(migrations, SCHEMA_FILE))).toBe(false)
  }, 60_000)
})
