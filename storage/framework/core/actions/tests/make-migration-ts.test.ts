import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMigration, inferMigrationIntent } from '../src/make'

const tempDirs: string[] = []
const originalCwd = process.cwd()
const originalFormatEnv = process.env.DB_MIGRATIONS_FORMAT

function makeTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-make-mig-ts-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  process.chdir(originalCwd)
  if (originalFormatEnv === undefined)
    delete process.env.DB_MIGRATIONS_FORMAT
  else
    process.env.DB_MIGRATIONS_FORMAT = originalFormatEnv
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('inferMigrationIntent', () => {
  it('infers create mode from create_<table>_table names', () => {
    expect(inferMigrationIntent('create_invoices_table')).toEqual({ mode: 'create', table: 'invoices' })
    expect(inferMigrationIntent('create-api-tokens-table')).toEqual({ mode: 'create', table: 'api_tokens' })
  })

  it('infers alter (table) mode from add/drop/update/rename names', () => {
    expect(inferMigrationIntent('add_status_to_invoices_table')).toEqual({ mode: 'table', table: 'invoices' })
    expect(inferMigrationIntent('drop_legacy_col_from_users_table')).toEqual({ mode: 'table', table: 'users' })
    expect(inferMigrationIntent('update_orders_table')).toEqual({ mode: 'table', table: 'orders' })
  })

  it('honors explicit --create and --table flags over filename inference', () => {
    expect(inferMigrationIntent('my_custom_change', { create: 'billing_plans' })).toEqual({ mode: 'create', table: 'billing_plans' })
    expect(inferMigrationIntent('my_custom_change', { table: 'subscriptions' })).toEqual({ mode: 'table', table: 'subscriptions' })
  })
})

describe('createMigration --ts / --schema / --sql / DB_MIGRATIONS_FORMAT', () => {
  it('scaffolds a zero-wrapper Laravel-style Schema.create TypeScript migration (no up() or down())', async () => {
    const root = makeTempProject()
    process.chdir(root)

    await createMigration({ name: 'create_invoices_table', ts: true })

    const migDir = join(root, 'database', 'migrations')
    const files = readdirSync(migDir)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/^\d+-create-invoices-table\.ts$/)

    const content = readFileSync(join(migDir, files[0]!), 'utf8')
    expect(content).toContain(`import { Schema } from '@stacksjs/database'`)
    expect(content).toContain('export default async () => {')
    expect(content).toContain(`await Schema.create('invoices', (table) => {`)
    expect(content).toContain('table.id()')
    expect(content).toContain('table.timestamps()')
    expect(content).not.toContain('up(')
    expect(content).not.toContain('down(')
  })

  it('scaffolds a zero-wrapper Schema.table TypeScript migration when altering a table', async () => {
    const root = makeTempProject()
    process.chdir(root)

    await createMigration({ name: 'add_status_to_invoices_table', schema: true })

    const migDir = join(root, 'database', 'migrations')
    const files = readdirSync(migDir)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/^\d+-add-status-to-invoices-table\.ts$/)

    const content = readFileSync(join(migDir, files[0]!), 'utf8')
    expect(content).toContain('export default async () => {')
    expect(content).toContain(`await Schema.table('invoices', (table) => {`)
    expect(content).not.toContain('up(')
    expect(content).not.toContain('down(')
  })

  it('respects DB_MIGRATIONS_FORMAT=ts and lets --sql override it', async () => {
    const root = makeTempProject()
    process.chdir(root)
    process.env.DB_MIGRATIONS_FORMAT = 'ts'

    await createMigration({ name: 'create_webhooks_table' })
    await createMigration({ name: 'create_raw_audit_table', sql: true })

    const files = readdirSync(join(root, 'database', 'migrations')).sort()
    expect(files.some(f => f.endsWith('-create-webhooks-table.ts'))).toBe(true)
    expect(files.some(f => f.endsWith('-create-raw-audit-table.sql'))).toBe(true)
  })
})
