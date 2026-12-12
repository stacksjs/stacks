import type { MigrationPlan } from '@stacksjs/query-builder'
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { migrationAuditPlan } from '../src/migrations'

const snapshot: MigrationPlan = {
  dialect: 'sqlite',
  tables: ['businesses', 'forms', 'form_fields', 'form_submissions', 'orders'].map(table => ({
    table,
    columns: [],
    indexes: [],
  })),
}

test('the strict audit excludes exactly the tables skipped by the feature gate', () => {
  const gated = [
    { table: 'FORMS' },
    { table: 'form_fields' },
    { table: 'form_submissions' },
    { table: null },
  ]
  expect(migrationAuditPlan(snapshot, gated).tables.map(table => table.table)).toEqual(['businesses', 'orders'])
  expect(snapshot.tables).toHaveLength(5)
})

test('enabled feature tables and application-owned forms remain in the strict audit', () => {
  expect(migrationAuditPlan(snapshot, [{ table: 'form_fields' }]).tables.map(table => table.table)).toContain('forms')
  expect(migrationAuditPlan(snapshot, []).tables).toEqual(snapshot.tables)
})

test('strict SQLite migration tolerates disabled forms and still detects missing active tables', async () => {
  const project = await mkdtemp(join(tmpdir(), 'stacks-feature-audit-'))
  try {
    await mkdir(join(project, 'config'))
    await mkdir(join(project, 'database/migrations'), { recursive: true })
    await mkdir(join(project, 'snapshot'))
    await writeFile(join(project, 'bunfig.toml'), '# no preload\n')
    await writeFile(join(project, 'config/database.ts'), "export default { default: 'sqlite', connections: { sqlite: { database: 'database/custom.sqlite' } } }\n")
    await writeFile(join(project, 'config/forms.ts'), 'export default { enabled: false }\n')
    await writeFile(join(project, 'database/migrations/0000000001-create-teams-table.sql'), '-- qb:generated\nCREATE TABLE teams (id INTEGER PRIMARY KEY);\n')
    await writeFile(join(project, 'database/migrations/0000000002-create-forms-table.sql'), '-- qb:generated\nCREATE TABLE forms (id INTEGER PRIMARY KEY);\n')
    const path = join(project, 'snapshot/model-snapshot.sqlite.json')
    const makePlan = (tables: string[]) => ({
      plan: { dialect: 'sqlite', tables: tables.map(table => ({ table, columns: [], indexes: [] })) },
    })
    await writeFile(path, JSON.stringify(makePlan(['teams', 'forms'])))
    const env = {
      ...process.env,
      APP_ENV: 'local',
      DB_CONNECTION: 'sqlite',
      DB_SNAPSHOT_PATH: join(project, 'snapshot'),
      DB_MIGRATIONS_PATH: join(project, 'database/migrations'),
      DB_DATABASE_PATH: join(project, 'database/custom.sqlite'),
      STACKS_MIGRATE_STRICT: '1',
    }

    async function migrate() {
      const child = Bun.spawn([
        process.execPath,
        `--config=${join(project, 'bunfig.toml')}`,
        '--no-env-file',
        `${import.meta.dir}/fixtures/migrate-configured-database.ts`,
      ], { cwd: project, env, stdout: 'pipe', stderr: 'pipe' })
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      const line = stdout.trim().split('\n').reverse().find(candidate => candidate.startsWith('{'))
      if (code !== 0 || !line)
        throw new Error(`Migration fixture exited ${code}\n${stdout}\n${stderr}`)
      return JSON.parse(line)
    }

    const clean = await migrate()
    expect(clean.ok).toBe(true)
    expect(clean.ledger).toContain('0000000001-create-teams-table.sql')
    expect(clean.ledger).not.toContain('0000000002-create-forms-table.sql')
    await writeFile(path, JSON.stringify(makePlan(['teams', 'forms', 'unprovisioned_team_records'])))
    await writeFile(join(project, 'database/migrations/0000000003-team-index.sql'), '-- qb:generated\nCREATE INDEX teams_id ON teams (id);\n')
    const drift = await migrate()
    expect(drift.ok).toBe(false)
    expect(drift.message).toContain('unprovisioned_team_records')
    expect(drift.message).not.toContain('forms')
  }
  finally {
    await rm(project, { recursive: true, force: true })
  }
}, 60_000)

test('a disabled feature without migration files is still left out of the shared ones', async () => {
  const project = await mkdtemp(join(tmpdir(), 'stacks-feature-audit-'))
  try {
    await mkdir(join(project, 'config'))
    await mkdir(join(project, 'database/migrations'), { recursive: true })
    await mkdir(join(project, 'snapshot'))
    await writeFile(join(project, 'bunfig.toml'), '# no preload\n')
    await writeFile(join(project, 'config/database.ts'), "export default { default: 'sqlite', connections: { sqlite: { database: 'database/custom.sqlite' } } }\n")
    await writeFile(join(project, 'config/forms.ts'), 'export default { enabled: false }\n')
    await writeFile(join(project, 'database/migrations/0000000001-create-teams-table.sql'), '-- qb:generated\nCREATE TABLE teams (id INTEGER PRIMARY KEY);\n')
    await writeFile(join(project, 'database/migrations/0000000002-auto-misc.sql'), '-- qb:generated\nCREATE INDEX form_fields_id ON form_fields (id);\nALTER TABLE forms ADD COLUMN team_id INTEGER;\nCREATE INDEX teams_id ON teams (id);\n')
    await writeFile(join(project, 'snapshot/model-snapshot.sqlite.json'), JSON.stringify({
      plan: { dialect: 'sqlite', tables: ['teams', 'forms', 'form_fields'].map(table => ({ table, columns: [], indexes: [] })) },
    }))

    const child = Bun.spawn([
      process.execPath,
      `--config=${join(project, 'bunfig.toml')}`,
      '--no-env-file',
      `${import.meta.dir}/fixtures/migrate-configured-database.ts`,
    ], {
      cwd: project,
      env: {
        ...process.env,
        APP_ENV: 'local',
        DB_CONNECTION: 'sqlite',
        DB_SNAPSHOT_PATH: join(project, 'snapshot'),
        DB_MIGRATIONS_PATH: join(project, 'database/migrations'),
        DB_DATABASE_PATH: join(project, 'database/custom.sqlite'),
        STACKS_MIGRATE_STRICT: '1',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    const line = stdout.trim().split('\n').reverse().find(candidate => candidate.startsWith('{'))
    if (code !== 0 || !line)
      throw new Error(`Migration fixture exited ${code}\n${stdout}\n${stderr}`)
    const result = JSON.parse(line)

    expect(result.ok, result.message).toBe(true)
    expect(result.ledger).toContain('0000000002-auto-misc.sql')
    expect(result.missing).toEqual([])
    const db = new Database(join(project, 'database/custom.sqlite'))
    try {
      const tables = (db.query(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map(row => row.name)
      expect(tables).toContain('teams')
      expect(tables).not.toContain('forms')
      expect(tables).not.toContain('form_fields')
    }
    finally {
      db.close()
    }
  }
  finally {
    await rm(project, { recursive: true, force: true })
  }
}, 60_000)

test('a table the app creates itself still migrates when a disabled feature lists its name', async () => {
  const project = await mkdtemp(join(tmpdir(), 'stacks-feature-audit-'))
  try {
    await mkdir(join(project, 'config'))
    await mkdir(join(project, 'database/migrations'), { recursive: true })
    await mkdir(join(project, 'snapshot'))
    await writeFile(join(project, 'bunfig.toml'), '# no preload\n')
    await writeFile(join(project, 'config/database.ts'), "export default { default: 'sqlite', connections: { sqlite: { database: 'database/custom.sqlite' } } }\n")
    await writeFile(join(project, 'config/forms.ts'), 'export default { enabled: false }\n')
    await writeFile(join(project, 'database/migrations/0000000001-create-forms.sql'), '-- qb:generated\nCREATE TABLE forms (id INTEGER PRIMARY KEY, custom_column TEXT);\n')
    await writeFile(join(project, 'database/migrations/0000000002-auto-misc.sql'), '-- qb:generated\nCREATE INDEX forms_custom_column ON forms (custom_column);\n')
    await writeFile(join(project, 'snapshot/model-snapshot.sqlite.json'), JSON.stringify({
      plan: { dialect: 'sqlite', tables: [{ table: 'forms', columns: [], indexes: [] }] },
    }))

    const child = Bun.spawn([
      process.execPath,
      `--config=${join(project, 'bunfig.toml')}`,
      '--no-env-file',
      `${import.meta.dir}/fixtures/migrate-configured-database.ts`,
    ], {
      cwd: project,
      env: {
        ...process.env,
        APP_ENV: 'local',
        DB_CONNECTION: 'sqlite',
        DB_SNAPSHOT_PATH: join(project, 'snapshot'),
        DB_MIGRATIONS_PATH: join(project, 'database/migrations'),
        DB_DATABASE_PATH: join(project, 'database/custom.sqlite'),
        STACKS_MIGRATE_STRICT: '1',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    const line = stdout.trim().split('\n').reverse().find(candidate => candidate.startsWith('{'))
    if (code !== 0 || !line)
      throw new Error(`Migration fixture exited ${code}\n${stdout}\n${stderr}`)
    const result = JSON.parse(line)

    expect(result.ok, result.message).toBe(true)
    expect(result.missing).toEqual([])
    const db = new Database(join(project, 'database/custom.sqlite'))
    try {
      expect(db.query(`SELECT name FROM pragma_table_info('forms')`).all()).toContainEqual({ name: 'custom_column' })
      expect(db.query(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'forms'`).all()).toContainEqual({ name: 'forms_custom_column' })
    }
    finally {
      db.close()
    }
  }
  finally {
    await rm(project, { recursive: true, force: true })
  }
}, 60_000)
