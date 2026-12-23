import { Database } from 'bun:sqlite'
import { afterEach, beforeAll, expect, it } from 'bun:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { squashStarterMigrations } from '../src/commands/create'
import { deleteDisabledFeatureMigrations, FEATURE_NAMES, migrationFeature } from '../src/commands/features'
import { buildDefaultsPackage } from './fixtures/built-defaults'

// `buddy new` leaves out the migrations of every feature the app has off, while
// the shared migrations still name those features' tables.

const root = join(import.meta.dir, '../../../../..')

beforeAll(buildDefaultsPackage)
const cli = join(root, 'storage/framework/core/buddy/src/cli.ts')
const projects: string[] = []

afterEach(() => {
  for (const dir of projects.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

async function app(leaveOut: boolean): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'feature-migrations-'))
  projects.push(dir)
  mkdirSync(join(dir, 'storage/framework'), { recursive: true })
  symlinkSync(join(root, 'storage/framework/defaults'), join(dir, 'storage/framework/defaults'), 'dir')
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir')
  mkdirSync(join(dir, 'config'))
  for (const feature of FEATURE_NAMES)
    writeFileSync(join(dir, `config/${feature}.ts`), 'export default {\n  enabled: false,\n}\n')
  writeFileSync(join(dir, 'package.json'), '{}\n')
  writeFileSync(join(dir, 'bunfig.toml'), 'preload = []\n')
  cpSync(join(root, 'database/migrations'), join(dir, 'database/migrations'), { recursive: true })
  if (leaveOut)
    await deleteDisabledFeatureMigrations(dir)
  return dir
}

async function buddy(dir: string, ...args: string[]): Promise<void> {
  const child = Bun.spawn([process.execPath, `--config=${join(dir, 'bunfig.toml')}`, '--no-env-file', cli, ...args], {
    cwd: dir,
    env: {
      ...process.env,
      APP_ENV: 'local',
      APP_KEY: 'base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      DB_CONNECTION: 'sqlite',
      DB_DATABASE_PATH: join(dir, 'db.sqlite'),
      CI: '1',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect(code, `${stdout}${stderr}`).toBe(0)
}

function schema(dir: string): string[] {
  const db = new Database(join(dir, 'db.sqlite'), { readonly: true })
  try {
    return (db.query(`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`).all() as Array<{ type: string, name: string, sql: string | null }>)
      .map(row => `${row.type} ${row.name}: ${row.sql}`)
  }
  finally {
    db.close()
  }
}

it('an app without the disabled features\' migrations gets the same schema', async () => {
  const [full, left] = await Promise.all([app(false), app(true)])
  expect(readdirSync(join(left, 'database/migrations')).filter(file => migrationFeature(file) !== null)).toEqual([])

  await Promise.all([buddy(full, 'migrate'), buddy(left, 'migrate')])

  expect(schema(left).length).toBeGreaterThan(0)
  expect(schema(left)).toEqual(schema(full))
}, 120_000)

it('installing a feature brings its migrations, and migrate creates its tables', async () => {
  const dir = await app(true)
  await buddy(dir, 'migrate')

  await buddy(dir, 'forms:install')
  await buddy(dir, 'migrate')

  const tables = schema(dir).filter(entry => entry.startsWith('table '))
  for (const table of ['forms', 'form_fields', 'form_submissions'])
    expect(tables.some(entry => entry.startsWith(`table ${table}:`))).toBe(true)
}, 120_000)

it('installing queue brings its durability support tables along with its core tables', async () => {
  const dir = await app(true)
  await buddy(dir, 'migrate')

  const before = schema(dir).filter(entry => entry.startsWith('table '))
  for (const table of ['jobs', 'job_batches', 'dead_letter_jobs', 'job_quarantine', 'queue_circuit_state', 'job_idempotency'])
    expect(before.some(entry => entry.startsWith(`table ${table}:`))).toBe(false)

  await buddy(dir, 'queue:install')
  await buddy(dir, 'migrate')

  const after = schema(dir).filter(entry => entry.startsWith('table '))
  for (const table of ['jobs', 'failed_jobs', 'queue_workers', 'job_batches', 'dead_letter_jobs', 'job_quarantine', 'queue_circuit_state', 'job_idempotency'])
    expect(after.some(entry => entry.startsWith(`table ${table}:`))).toBe(true)
}, 120_000)

it('squashes starter migrations into sqlite-schema.sql, migrates a fresh clone without database/migrations/, and installs commerce cleanly on top', async () => {
  const dir = await app(true)

  const squashed = await squashStarterMigrations(dir, [process.execPath, `--config=${join(dir, 'bunfig.toml')}`, '--no-env-file', cli])
  expect(squashed).not.toBeNull()
  expect(squashed!.squashed).toBeGreaterThan(50)
  expect(existsSync(join(dir, 'database/schema/sqlite-schema.sql'))).toBe(true)
  expect(readdirSync(join(dir, 'database/migrations')).filter(f => f.endsWith('.sql'))).toEqual([])

  // Simulate a fresh git clone where the now-empty database/migrations directory does not exist.
  rmSync(join(dir, 'database/migrations'), { recursive: true, force: true })
  await buddy(dir, 'migrate')
  const coreTables = schema(dir).filter(entry => entry.startsWith('table '))
  expect(coreTables.some(entry => entry.startsWith('table users:'))).toBe(true)
  expect(coreTables.some(entry => entry.startsWith('table carts:'))).toBe(false)

  // Installing commerce copies its migrations (including single-feature auto-misc rebuilds) and migrates cleanly.
  await buddy(dir, 'commerce:install')
  await buddy(dir, 'migrate')
  const withCommerce = schema(dir).filter(entry => entry.startsWith('table '))
  for (const table of ['products', 'carts', 'orders', 'categories'])
    expect(withCommerce.some(entry => entry.startsWith(`table ${table}:`))).toBe(true)
}, 120_000)
