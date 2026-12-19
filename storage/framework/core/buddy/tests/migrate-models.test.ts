import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

const framework = resolve(import.meta.dir, '../../../../..')
let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'buddy-migration-models-'))
  for (const directory of ['config', 'app/Models', 'database/migrations'])
    await mkdir(join(root, directory), { recursive: true })
  await symlink(join(framework, 'node_modules'), join(root, 'node_modules'), 'junction')
  await writeFile(join(root, 'bunfig.toml'), 'preload = []\n')
  await writeFile(join(root, 'package.json'), '{"name":"migration-models-fixture"}')
  await writeFile(join(root, 'config/database.ts'), `export default {
    default: 'sqlite', connections: { sqlite: { database: 'database/app.sqlite', prefix: '' } },
    models: { include: ['Report'] },
  }`)
  await writeFile(join(root, 'app/Models/Report.ts'), `export default { name: 'Report', table: 'published_reports', attributes: {} }`)
  await writeFile(join(root, 'app/Models/Excluded.ts'), `export default { name: 'Excluded', table: 'excluded', attributes: {} }`)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function buddy(...args: string[]): Promise<{ code: number, output: string }> {
  const env: Record<string, string | undefined> = { ...process.env, APP_ENV: 'local', DB_CONNECTION: 'sqlite', STACKS_HOME: join(root, 'state') }
  for (const key of ['DB_DATABASE_PATH', 'DB_MIGRATIONS_PATH', 'DB_SNAPSHOT_PATH', 'DB_MIGRATIONS_FORMAT', 'STACKS_MIGRATE_STRICT'])
    delete env[key]
  const child = Bun.spawn([process.execPath, '--no-env-file', `--config=${join(root, 'bunfig.toml')}`, join(framework, 'storage/framework/core/buddy/src/cli.ts'), ...args], { cwd: root, env, stdout: 'pipe', stderr: 'pipe' })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { code, output: `${stdout}\n${stderr}` }
}

test('migrate:verify-models checks only active model tables and reports missing coverage', async () => {
  const help = await buddy('migrate:verify-models', '--help')
  expect(help.code, help.output).toBe(0)
  expect(help.output).toContain('migrate:verify-models')
  const file = join(root, 'database/migrations/0000000001-create-reports.sql')
  await writeFile(file, '-- qb:generated\nCREATE TABLE published_reports(id INTEGER);')
  const clean = await buddy('migrate:verify-models')
  expect(clean.code, clean.output).toBe(0)
  await writeFile(file, '-- qb:generated\nCREATE TABLE excluded(id INTEGER);')
  const missing = await buddy('migrate:verify-models')
  expect(missing.code, missing.output).toBe(1)
  expect(missing.output).toContain('published_reports')
}, 60_000)

test('SQL regeneration reserves ordinals used by unrelated TypeScript migrations', async () => {
  const dir = join(root, 'database/migrations')
  const first = '0000000001-custom.ts'
  await writeFile(join(dir, first), 'export default async function up() {}')
  const regeneration = await buddy('migrate:regenerate', 'sqlite', '--force')
  expect(regeneration.code, regeneration.output).toBe(0)
  const files = (await readdir(dir)).sort()
  expect(files).toContain(first)
  expect(files.length).toBeGreaterThan(1)
  expect(new Set(files.map(file => file.slice(0, 10))).size).toBe(files.length)
}, 60_000)

test('fresh SQLite replay checks SQL column changes after earlier TypeScript migrations run', async () => {
  const dir = join(root, 'database/migrations')
  await writeFile(join(dir, '0000000001-create-reports-table.ts'), `
    export default async function up({ schema }) {
      await schema.create('reports', table => {
        table.id()
        table.text('legacy')
        table.text('title')
      })
    }
  `)
  const drop = join(dir, '0000000002-drop-legacy.sql')
  const sql = 'ALTER TABLE reports DROP COLUMN legacy;'
  await writeFile(drop, sql)
  await writeFile(join(dir, '0000000003-add-title.sql'), 'ALTER TABLE reports ADD COLUMN title TEXT;')
  await writeFile(join(dir, '0000000004-drop-absent.sql'), 'ALTER TABLE reports DROP COLUMN absent;')
  const migrated = await buddy('migrate', '--no-generate')
  expect(migrated.code, migrated.output).toBe(0)
  using db = new Database(join(root, 'database/app.sqlite'))
  expect(db.query('SELECT name FROM pragma_table_info("reports") ORDER BY cid').values().flat()).toEqual(['id', 'title'])
  expect(await readFile(drop, 'utf8')).toBe(sql)
}, 60_000)

test('generate:migrations emits a runnable TS create and keeps unsupported changes in SQL', async () => {
  const dir = join(root, 'database/migrations')
  await writeFile(join(root, 'config/database.ts'), `export default {
    default: 'sqlite', connections: { sqlite: { database: 'database/app.sqlite', prefix: '' } },
    migrationsFormat: 'ts',
  }`)
  await mkdir(join(root, 'storage/framework'), { recursive: true })
  await symlink(join(framework, 'storage/framework/core'), join(root, 'storage/framework/core'), 'junction')
  await writeFile(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
    paths: { '@stacksjs/database': [join(framework, 'storage/framework/core/database/src/index.ts')] },
  } }))
  const validation = join(framework, 'storage/framework/core/validation/src/schema.ts')
  const orm = join(framework, 'storage/framework/core/orm/src/index.ts')
  const model = (extra = '') => writeFile(join(root, 'app/Models/Report.ts'), `
    import { defineModel } from ${JSON.stringify(orm)}
    import { schema } from ${JSON.stringify(validation)}
    export default defineModel({
      name: 'Report', table: 'reports',
      traits: { useTimestamps: true },
      attributes: {
        title: { validation: { rule: schema.string().required().max(100) } },
        ${extra}
      },
    })
  `)
  await model()
  await rm(join(root, 'app/Models/Excluded.ts'))
  await writeFile(join(dir, '0000000007-start.sql'), '-- qb:generated\nCREATE TABLE start(id INTEGER);')
  const run = async (...args: string[]) => {
    const result = await buddy(...args)
    expect(result.code, result.output).toBe(0)
  }
  await run('generate:migrations')
  const create = '0000000008-create-reports-table.ts'
  const files = (await readdir(dir)).sort()
  expect(await readFile(join(dir, create), 'utf8')).toContain('Schema.createIfNotExists("reports"')
  expect(files).toEqual(['0000000007-start.sql', create])
  await run('generate:migrations')
  expect((await readdir(dir)).sort()).toEqual(files)
  const regeneration = await buddy('migrate:regenerate', 'sqlite', '--force')
  expect(regeneration.code, regeneration.output).toBe(1)
  expect(regeneration.output).toContain(create)
  expect((await readdir(dir)).sort()).toEqual(files)
  await run('migrate:verify-models')
  await run('migrate', '--no-generate')
  await model("subtitle: { validation: { rule: schema.string() } },")
  await writeFile(join(root, 'app/Models/Status.ts'), `
    import { defineModel } from ${JSON.stringify(orm)}
    import { schema } from ${JSON.stringify(validation)}
    export default defineModel({
      name: 'Status', table: 'statuses',
      attributes: { code: { unique: true, validation: { rule: schema.enum(['open', 'closed']) } } },
    })
  `)
  await run('generate:migrations')
  const additional = (await readdir(dir)).sort().slice(files.length)
  expect(additional.map(file => file.slice(0, 10))).toEqual(['0000000009', '0000000010'])
  expect(additional.map(file => file.slice(11)).sort()).toEqual(['alter-reports-columns.sql', 'create-statuses-table.sql'])
  await run('generate:migrations')
  expect((await readdir(dir)).sort()).toEqual([...files, ...additional])
  await run('migrate', '--no-generate')
  using db = new Database(join(root, 'database/app.sqlite'))
  db.exec("INSERT INTO reports(title, subtitle) VALUES ('annual', 'results')")
  expect(db.query('SELECT id, title, subtitle, datetime(created_at) IS NOT NULL AS valid FROM reports').get())
    .toEqual({ id: 1, title: 'annual', subtitle: 'results', valid: 1 })
  db.exec("INSERT INTO statuses(code) VALUES ('open')")
  expect(() => db.exec("INSERT INTO statuses(code) VALUES ('invalid')")).toThrow(/CHECK/)
  expect(() => db.exec("INSERT INTO statuses(code) VALUES ('open')")).toThrow(/UNIQUE/)
  expect(db.query('SELECT migration FROM migrations ORDER BY migration').values().flat()).toEqual([...files, ...additional])
}, 60_000)
