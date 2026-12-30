import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { schemaDumpMigrations } from '../src/compiled-migrations'

let root: string
let migrations: string
let databasePath: string

const TEAMS = '0000000001-create-teams-table.sql'
const PROJECTS = '0000000002-create-projects-table.sql'

// The app root is the working directory, so `database/migrations` and `database/schema` resolve in it.
async function step(name: string, env: Record<string, string> = {}): Promise<Record<string, any>> {
  const child = Bun.spawn([
    process.execPath,
    `--config=${join(root, 'bunfig.toml')}`,
    '--no-env-file',
    `${import.meta.dir}/fixtures/schema-dump-migrate.ts`,
  ], {
    cwd: root,
    env: {
      ...process.env,
      APP_ENV: 'test',
      FIXTURE_STEP: name,
      DB_CONNECTION: 'sqlite',
      DB_DATABASE_PATH: databasePath,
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

const dumpFile = (): string => readFileSync(join(root, 'database/schema/sqlite-schema.sql'), 'utf8')

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stacks-schema-dump-'))
  migrations = join(root, 'database/migrations')
  databasePath = join(root, 'app.sqlite')
  await mkdir(migrations, { recursive: true })
  await writeFile(join(root, 'bunfig.toml'), '# no preload\n')
  await writeFile(join(migrations, TEAMS), 'CREATE TABLE "teams" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" TEXT);\n')
  await writeFile(
    join(migrations, PROJECTS),
    'CREATE TABLE "projects" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "team_id" INTEGER, "name" TEXT, "archived" INTEGER);\n'
    + 'CREATE INDEX "projects_team_id_index" ON "projects" ("team_id");\n',
  )
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('buddy migrate with a schema dump', () => {
  it('loads the dump into a fresh database, so the pruned migrations\' tables exist', async () => {
    expect((await step('migrate')).ok).toBe(true)
    expect((await step('dump', { FIXTURE_PRUNE: '1' })).prunedMigrations).toEqual([TEAMS, PROJECTS])
    expect(await readdir(migrations)).toEqual([])

    const fresh = join(root, 'fresh.sqlite')
    expect((await step('migrate', { DB_DATABASE_PATH: fresh })).ok).toBe(true)

    expect(schemaOf(fresh)).toHaveLength(3)
    expect(schemaOf(fresh)).toEqual(schemaOf(databasePath))
    expect(ledgerOf(fresh)).toEqual(ledgerOf(databasePath))
  }, 60_000)

  it('runs the migrations the dump does not record against it', async () => {
    await step('migrate')
    await step('dump', { FIXTURE_PRUNE: '1' })
    await writeFile(join(migrations, '0000000003-alter-projects-columns.sql'), 'ALTER TABLE "projects" DROP COLUMN "archived";\n')

    const fresh = join(root, 'fresh.sqlite')
    expect(await step('migrate', { DB_DATABASE_PATH: fresh })).toEqual({ ok: true, message: 'Applied 1 migration.' })
    expect(await step('migrate')).toEqual({ ok: true, message: 'Applied 1 migration.' })

    expect(schemaOf(fresh).join('\n')).not.toContain('archived')
    expect(schemaOf(fresh)).toEqual(schemaOf(databasePath))
    expect(ledgerOf(fresh)).toEqual(ledgerOf(databasePath))
  }, 60_000)

  it('skips the migrations an unpruned dump records on a fresh database', async () => {
    await step('migrate')
    await step('dump')
    await appendFile(join(migrations, TEAMS), 'CREATE TABLE "recorded_migration_ran" ("id" INTEGER);\n')

    const fresh = join(root, 'fresh.sqlite')
    expect((await step('status', { DB_DATABASE_PATH: fresh })).pending).toEqual([])
    expect(await step('migrate', { DB_DATABASE_PATH: fresh })).toEqual({ ok: true, message: 'Nothing to migrate.' })

    expect(query(fresh, `SELECT name FROM sqlite_master WHERE name = 'recorded_migration_ran'`)).toEqual([])
    expect(ledgerOf(fresh)).toEqual([TEAMS, PROJECTS])
  }, 60_000)

  it('gives a second database only its own migrations, never the first one\'s dump', async () => {
    await step('migrate')
    await step('dump')
    const desktop = join(root, 'database/desktop')
    await mkdir(desktop, { recursive: true })
    await writeFile(join(desktop, '0000000001-create-connections-table.sql'), 'CREATE TABLE "connections" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" TEXT);\n')

    const second = join(root, 'second.sqlite')
    const env = { DB_DATABASE_PATH: second, DB_MIGRATIONS_PATH: 'database/desktop', DB_SCHEMA_PATH: 'database/desktop/schema' }
    expect(await step('migrate', env)).toEqual({ ok: true, message: 'Applied 1 migration.' })

    expect(ledgerOf(second)).toEqual(['0000000001-create-connections-table.sql'])
    expect(schemaOf(second)).toEqual([])

    await step('dump', env)
    expect(existsSync(join(desktop, 'schema/sqlite-schema.sql'))).toBe(true)
    expect(dumpFile()).not.toContain('connections')
  }, 60_000)

  it('accepts the pruned rows on a database that already ran them', async () => {
    await step('migrate')
    await step('dump', { FIXTURE_PRUNE: '1' })

    const status = await step('status')
    expect(status.pending).toEqual([])
    expect(status.missing).toEqual([])
    expect(status.counts.reverted).toBe(0)
    expect(status.history).toEqual([TEAMS, PROJECTS])
    expect(status.drift).toBe(false)
    expect(await step('migrate')).toEqual({ ok: true, message: 'Nothing to migrate.' })
  }, 60_000)

  it('leaves out the tables buddy migrate creates in code, and creates the rest only when missing', async () => {
    await step('migrate')
    await step('dump')

    const sql = dumpFile()
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "teams"')
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS "projects_team_id_index"')
    // The ledger rows, as a desktop build reads them.
    expect(schemaDumpMigrations(sql)).toEqual([TEAMS, PROJECTS])
    // `buddy migrate` creates it in code, and creates it again on a fresh database.
    expect(query(databasePath, `SELECT name FROM sqlite_master WHERE name = 'notifications'`)).toHaveLength(1)
    expect(sql).not.toContain('notifications')
  }, 60_000)

  it('keeps the tables of a feature switched off after its migrations ran', async () => {
    await writeFile(join(migrations, '0000000003-create-forms-table.sql'), 'CREATE TABLE "forms" ("id" INTEGER PRIMARY KEY AUTOINCREMENT);\n')
    await step('migrate')
    await step('dump', { FIXTURE_DISABLE_FEATURE: 'forms' })

    expect(dumpFile()).toContain('CREATE TABLE IF NOT EXISTS "forms"')
  }, 60_000)

  it('keeps the whole schema when dumped again after a prune', async () => {
    await step('migrate')
    await step('dump', { FIXTURE_PRUNE: '1' })
    const first = dumpFile()

    await step('dump')

    expect(dumpFile()).toBe(first)
  }, 60_000)

  it('refuses --prune on another database, naming it', async () => {
    const result = await step('dump', { FIXTURE_PRUNE: '1', FIXTURE_DIALECT: 'postgres' })

    expect(result.ok).toBe(false)
    expect(result.message).toContain('postgres')
    expect((await readdir(migrations)).sort()).toEqual([TEAMS, PROJECTS])
  }, 60_000)

  it('refuses --prune with an output buddy migrate never loads, and changes nothing', async () => {
    await step('migrate')

    const result = await step('dump', { FIXTURE_PRUNE: '1', FIXTURE_OUTPUT: 'database/schema/elsewhere.sql' })

    expect(result.ok).toBe(false)
    expect(result.message).toContain('database/schema/elsewhere.sql')
    expect(existsSync(join(root, 'database/schema'))).toBe(false)
    expect((await readdir(migrations)).sort()).toEqual([TEAMS, PROJECTS])
    // The default path, spelled out, is the one it loads.
    expect((await step('dump', { FIXTURE_PRUNE: '1', FIXTURE_OUTPUT: 'database/schema/sqlite-schema.sql' })).prunedMigrations).toEqual([TEAMS, PROJECTS])
  }, 60_000)

  it('refuses --prune while a migration it would delete changes a table built in code, naming both', async () => {
    const readIndex = '0000000003-add-read-index.sql'
    await step('migrate')
    await writeFile(join(migrations, readIndex), 'CREATE INDEX "notifications_read_at_index" ON "notifications" ("read_at");\n')
    expect(await step('migrate')).toEqual({ ok: true, message: 'Applied 1 migration.' })

    const result = await step('dump', { FIXTURE_PRUNE: '1' })

    expect(result.ok).toBe(false)
    expect(result.message).toContain(readIndex)
    expect(result.message).toContain('notifications')
    expect(existsSync(join(root, 'database/schema'))).toBe(false)
    expect((await readdir(migrations)).sort()).toEqual([TEAMS, PROJECTS, readIndex])
  }, 60_000)
})
