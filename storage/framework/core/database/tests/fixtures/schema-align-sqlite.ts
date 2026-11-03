import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { AlignResult } from '../../src/schema-align'

const root = realpathSync(process.env.STACKS_SQLITE_ALIGN_ROOT!)
const mode = process.argv[2]
assert.equal(realpathSync(process.cwd()), root)
const file = join(root, 'app.sqlite')
assert.equal(process.env.DB_DATABASE_PATH, file)
mkdirSync(join(root, 'app/Models'), { recursive: true })
mkdirSync(join(root, 'config'))
mkdirSync(join(root, 'database/migrations'), { recursive: true })
writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'sqlite-alignment-fixture', type: 'module', private: true }))
const orm = resolve(import.meta.dir, '../../../orm/src/index.ts')
const validation = resolve(import.meta.dir, '../../../validation/src/schema.ts')
const extraAttributes = mode === 'unsafe' || mode === 'unsafe-empty'
  ? `uniqueCode: { unique: true, required: false, validation: { rule: schema.string() } }, compositeCode: { required: false, validation: { rule: schema.string() } }, requiredCount: { required: true, validation: { rule: schema.number() } }, clock: { default: 'CURRENT_TIMESTAMP', required: false, validation: { rule: schema.timestamp() } },`
  : mode === 'enum-apply' || mode === 'rollback'
    ? `state: { default: '${mode === 'rollback' ? 'invalid' : 'good'}', required: false, validation: { rule: schema.enum(['good']) } },`
    : mode === 'fk-apply' || mode === 'fk-default'
      ? `parentId: { ${mode === 'fk-default' ? 'default: 1,' : ''} required: false, validation: { rule: schema.number() } },`
      : mode === 'constant-apply' ? `attempts: { default: 7, required: true, validation: { rule: schema.number() } },` : ''
const extraIndexes = mode === 'unsafe' || mode === 'unsafe-empty' ? `indexes: [{ name: 'fixture_composite_unique', columns: ['title', 'composite_code'], unique: true }],` : mode === 'partial-unique' ? `indexes: [{ name: 'fixture_partial_unique', columns: ['title'], unique: true, where: 'archived_at IS NULL' }],` : ''
writeFileSync(join(root, 'app/Models/Widget.ts'), `
import { defineModel } from ${JSON.stringify(orm)}
import { schema } from ${JSON.stringify(validation)}
export default defineModel({ name: 'Widget', table: 'widgets', ${extraIndexes} ${mode === 'fk-apply' || mode === 'fk-default' ? "belongsTo: ['Parent']," : ''} attributes: {
 title: { required: true, validation: { rule: schema.string() } },
 archivedAt: { required: false, validation: { rule: schema.timestamp() } },
 ${extraAttributes}
} } as const)
`)
const customTable = 'odd"table-name'
const customSql = `"${customTable.replace(/"/g, '""')}"`
if (mode === 'custom-apply') {
  writeFileSync(join(root, 'app/Models/CustomWidget.ts'), `import { defineModel } from ${JSON.stringify(orm)}; import { schema } from ${JSON.stringify(validation)}; export default defineModel({ name: 'CustomWidget', table: ${JSON.stringify(customTable)}, attributes: { label: { validation: { rule: schema.string() } }, note: { required: false, validation: { rule: schema.string() } } } } as const)`)
}
if (mode === 'fk-apply' || mode === 'fk-default')
  writeFileSync(join(root, 'app/Models/Parent.ts'), `import { defineModel } from ${JSON.stringify(orm)}; import { schema } from ${JSON.stringify(validation)}; export default defineModel({ name: 'Parent', table: 'parents', attributes: { label: { validation: { rule: schema.string() } } } } as const)`)
if (mode === 'primary')
  writeFileSync(join(root, 'app/Models/Keyless.ts'), `import { defineModel } from ${JSON.stringify(orm)}; import { schema } from ${JSON.stringify(validation)}; export default defineModel({ name: 'Keyless', table: 'keyless', attributes: { label: { validation: { rule: schema.string() } } } } as const)`)
if (mode === 'seed') {
  writeFileSync(join(root, 'app/Models/MailboxSubscriber.ts'), `import { defineModel } from ${JSON.stringify(orm)}; import { schema } from ${JSON.stringify(validation)}; export default defineModel({ name: 'MailboxSubscriber', table: 'mailbox_subscribers', traits: { useSeeder: { count: 1 } }, attributes: { email: { required: true, validation: { rule: schema.string() }, factory: () => 'fixture@example.test' }, unsubscribedAt: { required: false, validation: { rule: schema.timestamp() }, factory: () => null } } } as const)`)
  writeFileSync(join(root, 'app/Models/MailboxMembership.ts'), `import { defineModel } from ${JSON.stringify(orm)}; import { schema } from ${JSON.stringify(validation)}; export default defineModel({ name: 'MailboxMembership', table: 'mailbox_memberships', belongsTo: ['MailboxSubscriber'], traits: { useSeeder: { count: 1 } }, attributes: { mailboxSubscriberId: { required: true, validation: { rule: schema.number() } }, label: { required: true, validation: { rule: schema.string() }, factory: () => 'membership' } } } as const)`)
}
writeFileSync(join(root, 'config/database.ts'), `export default ${JSON.stringify({ default: 'sqlite', connections: { sqlite: { database: file } }, models: { includeFrameworkDefaults: false }, queryLogging: { enabled: false } })}`)
const connection = new Database(file)
connection.exec(`PRAGMA foreign_keys=ON;
CREATE TABLE widgets(id INTEGER PRIMARY KEY, ${mode === 'case-apply' ? 'TITLE' : 'title'} TEXT NOT NULL, legacy TEXT${mode === 'table-constraints-apply' ? ', CHECK(length(title) > 0), UNIQUE(legacy)' : ''});
INSERT INTO widgets VALUES(1, 'keep', 'owned-data');
CREATE INDEX widgets_legacy ON widgets(legacy);
CREATE TABLE audit_log(value TEXT);
INSERT INTO audit_log VALUES('keep-audit');
CREATE TRIGGER widgets_audit AFTER UPDATE ON widgets BEGIN INSERT INTO audit_log VALUES(new.title); END;
CREATE TABLE migrations(name TEXT PRIMARY KEY);
INSERT INTO migrations VALUES('recorded-history.sql');`)
if (mode === 'custom-apply') connection.exec(`CREATE TABLE ${customSql}(id INTEGER PRIMARY KEY, label TEXT); INSERT INTO ${customSql} VALUES(1, 'keep-custom');`)
if (mode === 'fk-apply' || mode === 'fk-default') connection.exec("CREATE TABLE parents(id INTEGER PRIMARY KEY, label TEXT); INSERT INTO parents VALUES(1, 'keep-parent')")
if (mode === 'primary') connection.exec("CREATE TABLE keyless(label TEXT); INSERT INTO keyless VALUES('keep-keyless')")
if (mode === 'seed') connection.exec('CREATE TABLE mailbox_subscribers(id INTEGER PRIMARY KEY, email TEXT NOT NULL); CREATE TABLE mailbox_memberships(id INTEGER PRIMARY KEY, mailbox_subscriber_id INTEGER NOT NULL REFERENCES mailbox_subscribers(id), label TEXT NOT NULL);')
if (mode === 'unsafe-empty') connection.exec('DELETE FROM widgets')
if (mode === 'case-apply') connection.exec('ALTER TABLE widgets ADD COLUMN ARCHIVED_AT TEXT')
if (mode === 'fk-violation') connection.exec('CREATE TABLE broken_child(parent_id INTEGER REFERENCES widgets(id)); PRAGMA foreign_keys=OFF; INSERT INTO broken_child VALUES(999); PRAGMA foreign_keys=ON;')
if (mode === 'integrity') connection.exec('CREATE TABLE broken_check(value INTEGER CHECK(value > 0)); PRAGMA ignore_check_constraints=ON; INSERT INTO broken_check VALUES(0); PRAGMA ignore_check_constraints=OFF;')
const before = readFileSync(file)
const originalWidgets = mode === 'unsafe-empty' ? [] : mode === 'case-apply' ? [{ id: 1, TITLE: 'keep', legacy: 'owned-data', ARCHIVED_AT: null }] : [{ id: 1, title: 'keep', legacy: 'owned-data' }]
const schemaBefore = connection.query("SELECT type,name,sql FROM sqlite_schema ORDER BY type,name").all()
let plan: AlignResult
if (mode?.startsWith('cli')) {
  const cli = resolve(import.meta.dir, '../../../buddy/src/cli.ts')
  const child = Bun.spawnSync([process.execPath, `--config=${join(root, 'bunfig.toml')}`, '--no-env-file', cli, 'migrate:align', '--json'], {
    cwd: root, env: process.env,
  })
  assert.equal(child.exitCode, 0, child.stderr.toString())
  const text = child.stdout.toString()
  const start = text.indexOf('{')
  assert(start >= 0, text)
  plan = JSON.parse(text.slice(start))
}
else {
  const { overridesReady } = await import('@stacksjs/config')
  await overridesReady
  const { ensureDatabaseConfigLoaded, initializeDbConfig, resolvedDatabaseConfig } = await import('../../src/utils')
  await ensureDatabaseConfigLoaded()
  const provider = mode?.startsWith('provider-') ? mode.slice('provider-'.length) : 'sqlite'
  initializeDbConfig({ app: { env: 'test' }, database: { default: provider, connections: { sqlite: { database: file }, postgres: { host: '127.0.0.1', port: 1, database: 'unused', username: 'fixture', password: '' }, turso: { url: 'libsql://127.0.0.1:1', authToken: '' } }, queryLogging: { enabled: false } } })
  assert.equal(resolvedDatabaseConfig().connections.sqlite.database, file)
  const { alignSchema } = await import('../../src/index')
  if (provider !== 'sqlite') {
    await assert.rejects(alignSchema({ dialect: 'sqlite' }), /configured provider/)
    assert.deepEqual(readFileSync(file), before)
    connection.close()
    console.log(`SQLite alignment ${mode} preserved data`)
    process.exit(0)
  }
  plan = await alignSchema()
}
assert.deepEqual(connection.query('SELECT * FROM widgets').all(), originalWidgets)
assert.deepEqual(connection.query('SELECT * FROM migrations').all(), [{ name: 'recorded-history.sql' }])
assert.deepEqual(connection.query("SELECT type,name,sql FROM sqlite_schema ORDER BY type,name").all(), schemaBefore)
assert.deepEqual(readFileSync(file), before)
assert.equal(plan.supported, true, JSON.stringify(plan))
if (mode === 'case-apply') {
  assert(!plan.plan.actions.some(action => ['title', 'archived_at'].includes(action.name.toLowerCase())), JSON.stringify(plan))
  assert(!plan.plan.reports.some(report => ['missing-column', 'extra-column'].includes(report.kind) && ['title', 'archived_at'].includes((report.name ?? '').toLowerCase())), JSON.stringify(plan))
  const { alignSchema } = await import('../../src/index')
  assert.deepEqual((await alignSchema({ apply: true })).applied, [])
  assert.deepEqual(connection.query('SELECT * FROM widgets').all(), originalWidgets)
  assert.deepEqual(readFileSync(file), before)
  connection.close()
  console.log(`SQLite alignment ${mode} preserved data`)
  process.exit(0)
}
if (mode !== 'partial-unique') assert(plan.plan.actions.some(action => action.kind === 'add-column' && action.table === 'widgets' && action.name === 'archived_at'), JSON.stringify(plan))
for (const name of ['migrations', 'audit_log'])
  assert(plan.plan.reports.some(report => report.kind === 'unchecked' && report.table === name && report.detail.includes('preserved and not compared')), JSON.stringify(plan))
function linkFixtureFramework(projectRoot: string): void {
  const repoRoot = resolve(import.meta.dir, '../../../../../..')
  const frameworkDir = join(projectRoot, 'storage/framework')
  mkdirSync(frameworkDir, { recursive: true })
  if (!existsSync(join(projectRoot, 'node_modules')))
    symlinkSync(join(repoRoot, 'node_modules'), join(projectRoot, 'node_modules'))
  if (!existsSync(join(frameworkDir, 'core')))
    symlinkSync(join(repoRoot, 'storage/framework/core'), join(frameworkDir, 'core'))
  if (!existsSync(join(frameworkDir, 'defaults')))
    symlinkSync(join(repoRoot, 'storage/framework/defaults'), join(frameworkDir, 'defaults'))
}

if (mode === 'migrate') {
  linkFixtureFramework(root)
  const cli = resolve(import.meta.dir, '../../../buddy/src/cli.ts')
  const child = Bun.spawnSync([process.execPath, '--conditions=development', `--config=${join(root, 'bunfig.toml')}`, '--no-env-file', cli, 'migrate', '--no-generate'], {
    cwd: root, env: { ...process.env, APP_KEY: 'base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', DB_MIGRATIONS_PATH: join(root, 'database/migrations') }, timeout: 15000, killSignal: 'SIGKILL',
  })
  assert.equal(child.exitCode, 0, child.stdout.toString() + child.stderr.toString())
  assert(!connection.query<{ name: string }, []>('PRAGMA table_info(widgets)').all().some(column => column.name === 'archived_at'))
  assert.deepEqual(connection.query('SELECT * FROM widgets').all(), originalWidgets)
  assert.deepEqual(connection.query('SELECT * FROM migrations').all(), [{ name: 'recorded-history.sql' }])
  connection.close()
  console.log(`SQLite alignment ${mode} preserved data`)
  process.exit(0)
}
if (mode === 'partial-unique') {
  assert(!plan.plan.actions.some(action => action.table === 'widgets'), JSON.stringify(plan))
  assert(plan.plan.reports.some(report => report.name === 'archived_at' && report.detail.includes('primary/unique')), JSON.stringify(plan))
  const { alignSchema } = await import('../../src/index')
  assert.deepEqual((await alignSchema({ apply: true })).applied, [])
  assert.deepEqual(connection.query("SELECT type,name,sql FROM sqlite_schema ORDER BY type,name").all(), schemaBefore)
  assert.deepEqual(readFileSync(file), before)
  connection.close()
  console.log(`SQLite alignment ${mode} preserved data`)
  process.exit(0)
}
if (mode === 'seed') {
  const { alignSchema, seed } = await import('../../src/index')
  const options = { modelsDir: join(root, 'app/Models'), only: ['MailboxSubscriber', 'MailboxMembership'], includeDefaults: false, defaultCount: 1, verbose: false }
  const failed = await seed(options)
  assert.equal(failed.failed, 2, JSON.stringify(failed))
  assert(failed.results.some(result => result.model === 'MailboxSubscriber' && result.error?.includes('unsubscribed_at')), JSON.stringify(failed))
  assert(failed.results.some(result => result.model === 'MailboxMembership' && result.error?.includes('mailbox_subscriber_id')), JSON.stringify(failed))
  assert.equal(connection.query<{ n: number }, []>('SELECT count(*) AS n FROM mailbox_subscribers').get()?.n, 0)
  assert.equal(connection.query<{ n: number }, []>('SELECT count(*) AS n FROM mailbox_memberships').get()?.n, 0)
  await alignSchema({ apply: true })
  const seeded = await seed(options)
  assert.equal(seeded.failed, 0, JSON.stringify(seeded))
  assert.equal(seeded.successful, 2, JSON.stringify(seeded))
  assert.equal(connection.query<{ n: number }, []>('SELECT count(*) AS n FROM mailbox_memberships m JOIN mailbox_subscribers s ON m.mailbox_subscriber_id = s.id').get()?.n, 1)
  assert.equal(connection.query<{ notnull: number }, []>("SELECT \"notnull\" FROM pragma_table_info('mailbox_memberships') WHERE name = 'mailbox_subscriber_id'").get()?.notnull, 1)
  assert.deepEqual(connection.query('SELECT id,title,legacy FROM widgets').all(), originalWidgets)
  assert.deepEqual(connection.query('SELECT * FROM migrations').all(), [{ name: 'recorded-history.sql' }])
  connection.close()
  console.log(`SQLite alignment ${mode} preserved data`)
  process.exit(0)
}
if (mode === 'rollback' || mode === 'writer' || mode === 'fk-violation' || mode === 'integrity') {
  const { alignSchema } = await import('../../src/index')
  if (mode === 'rollback') assert.deepEqual(plan.plan.actions.filter(action => action.table === 'widgets').map(action => action.name), ['archived_at', 'state'])
  if (mode === 'writer') connection.exec('BEGIN IMMEDIATE')
  try {
    const expected = mode === 'rollback' ? /CHECK constraint failed/ : mode === 'writer' ? /locked|busy/i : mode === 'fk-violation' ? /foreign-key check refused/ : /integrity check refused/
    await assert.rejects(alignSchema({ apply: true }), expected)
  }
  finally { if (mode === 'writer') connection.exec('ROLLBACK') }
  assert.deepEqual(connection.query("SELECT type,name,sql FROM sqlite_schema ORDER BY type,name").all(), schemaBefore)
  assert.deepEqual(readFileSync(file), before)
  assert.deepEqual(connection.query('SELECT * FROM widgets').all(), [{ id: 1, title: 'keep', legacy: 'owned-data' }])
  connection.close()
  console.log(`SQLite alignment ${mode} preserved data`)
  process.exit(0)
}
if (mode === 'replan') {
  connection.exec('ALTER TABLE widgets ADD COLUMN archived_at TEXT; ALTER TABLE widgets ADD COLUMN external_value TEXT DEFAULT \'outside\'')
  const { alignSchema } = await import('../../src/index')
  const applied = await alignSchema({ apply: true })
  assert.deepEqual(applied.applied, [])
  assert.deepEqual(connection.query('SELECT * FROM widgets').all(), [{ id: 1, title: 'keep', legacy: 'owned-data', archived_at: null, external_value: 'outside' }])
  connection.close()
  console.log(`SQLite alignment ${mode} preserved data`)
  process.exit(0)
}
if (mode === 'unsafe' || mode === 'unsafe-empty') {
  for (const name of ['unique_code', 'composite_code', 'required_count', 'clock']) {
    assert(!plan.plan.actions.some(action => action.name === name), JSON.stringify(plan))
    assert(plan.plan.reports.some(report => report.name === name), JSON.stringify(plan))
  }
  const { alignSchema } = await import('../../src/index')
  await alignSchema({ apply: true })
  assert.deepEqual(connection.query('SELECT id,title,legacy,archived_at FROM widgets').all(), originalWidgets.map(row => ({ ...row, archived_at: null })))
  const names = connection.query<{ name: string }, []>('PRAGMA table_info(widgets)').all().map(column => column.name)
  for (const name of ['unique_code', 'composite_code', 'required_count', 'clock']) assert(!names.includes(name))
}
if (mode === 'primary') {
  assert(!plan.plan.actions.some(action => action.table === 'keyless' && action.name === 'id'))
  assert(plan.plan.reports.some(report => report.table === 'keyless' && report.name === 'id' && report.detail.includes('primary/unique')))
  const { alignSchema } = await import('../../src/index')
  await alignSchema({ apply: true })
  assert.deepEqual(connection.query('SELECT * FROM keyless').all(), [{ label: 'keep-keyless' }])
  assert.deepEqual(connection.query<{ name: string }, []>('PRAGMA table_info(keyless)').all().map(column => column.name), ['label'])
}
if (mode === 'fk-default') {
  assert(!plan.plan.actions.some(action => action.name === 'parent_id'), JSON.stringify(plan))
  assert(plan.plan.reports.some(report => report.name === 'parent_id' && report.detail.includes('NULL default')), JSON.stringify(plan))
  const { alignSchema } = await import('../../src/index')
  await alignSchema({ apply: true })
  assert(!connection.query<{ name: string }, []>('PRAGMA table_info(widgets)').all().some(column => column.name === 'parent_id'))
}
if (mode?.includes('apply')) {
  if (mode === 'cli-apply') {
    linkFixtureFramework(root)
    const cli = resolve(import.meta.dir, '../../../buddy/src/cli.ts')
    const child = Bun.spawnSync([process.execPath, '--conditions=development', `--config=${join(root, 'bunfig.toml')}`, '--no-env-file', cli, 'migrate:align', '--apply', '--force'], {
      cwd: root,
      env: { ...process.env, APP_KEY: 'base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' },
    })
    assert.equal(child.exitCode, 0, child.stdout.toString() + child.stderr.toString())
  }
  else {
    const { alignSchema } = await import('../../src/index')
    const applied = await alignSchema({ apply: true })
    assert(applied.applied.some(sql => sql.includes('archived_at')))
    const second = await alignSchema({ apply: true })
    assert.deepEqual(second.applied, [])
  }
  assert.deepEqual(connection.query('SELECT id,title,legacy,archived_at FROM widgets').all(), [{ id: 1, title: 'keep', legacy: 'owned-data', archived_at: null }])
  assert.deepEqual(connection.query('SELECT * FROM migrations').all(), [{ name: 'recorded-history.sql' }])
  assert.equal(connection.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()?.foreign_keys, 1)
  assert(connection.query("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'widgets_legacy'").get())
  assert.deepEqual(connection.query('SELECT * FROM audit_log').all(), [{ value: 'keep-audit' }])
  connection.exec("UPDATE widgets SET title = 'updated' WHERE id = 1")
  assert.deepEqual(connection.query('SELECT * FROM audit_log').all(), [{ value: 'keep-audit' }, { value: 'updated' }])
  connection.exec("INSERT INTO widgets(title, archived_at) VALUES('new', '2026-01-01 00:00:00')")
  assert.equal(connection.query<{ n: number }, []>('SELECT count(*) AS n FROM widgets').get()?.n, 2)
  if (mode === 'custom-apply') assert.deepEqual(connection.query(`SELECT * FROM ${customSql}`).all(), [{ id: 1, label: 'keep-custom', note: null }])
  if (mode === 'enum-apply') {
    assert(plan.plan.actions.find(action => action.name === 'state')?.sql.includes('CHECK'))
    assert.equal(connection.query<{ state: string }, []>('SELECT state FROM widgets WHERE id = 1').get()?.state, 'good')
    assert.throws(() => connection.exec("INSERT INTO widgets(title,state) VALUES('invalid-row','invalid')"), /CHECK constraint failed/)
  }
  if (mode === 'constant-apply') assert.equal(connection.query<{ attempts: number }, []>('SELECT attempts FROM widgets WHERE id = 1').get()?.attempts, 7)
  if (mode === 'table-constraints-apply') {
    assert(plan.plan.reports.some(report => report.table === 'widgets' && report.kind === 'unchecked' && report.detail.includes('table-level CHECK/UNIQUE')))
    assert.throws(() => connection.exec("INSERT INTO widgets(title,legacy) VALUES('','new')"), /CHECK constraint failed/)
    assert.throws(() => connection.exec("INSERT INTO widgets(title,legacy) VALUES('duplicate','owned-data')"), /UNIQUE constraint failed/)
  }
  if (mode === 'fk-apply') {
    assert(connection.query<{ from: string, table: string }, []>('PRAGMA foreign_key_list(widgets)').all().some(key => key.from === 'parent_id' && key.table === 'parents'))
    assert.throws(() => connection.exec("INSERT INTO widgets(title,parent_id) VALUES('orphan',999)"), /FOREIGN KEY constraint failed/)
    assert.deepEqual(connection.query('SELECT * FROM parents').all(), [{ id: 1, label: 'keep-parent' }])
  }
}
connection.close()
console.log(`SQLite alignment ${mode} preserved data`)
