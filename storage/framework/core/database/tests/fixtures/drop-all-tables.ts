import assert from 'node:assert/strict'
import { basename, dirname } from 'node:path'

const dialect = process.env.DB_CONNECTION
assert(dialect === 'sqlite' || dialect === 'postgres' || dialect === 'mysql')
const configPath = process.env.STACKS_DROP_ALL_CONFIG
assert(configPath && basename(dirname(configPath)).startsWith('stacks-drop-all-'))
if (dialect === 'sqlite')
  assert.equal(dirname(process.env.DB_DATABASE_PATH!), dirname(configPath))
else {
  assert(process.env.DB_DATABASE?.startsWith('stacks_drop_all_'))
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(process.env.DB_HOST!))
}
const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, dropMysqlTables, dropPostgresTables, dropSqliteTables, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabase } = await import('../../src')
const entry = process.env.STACKS_DROP_ALL_ENTRY
assert(entry === 'driver' || entry === 'fresh')
await ensureDatabaseConfigLoaded()
const connection = dialect === 'sqlite' ? { database: process.env.DB_DATABASE_PATH } : {
  name: process.env.DB_DATABASE, host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_USERNAME, password: process.env.DB_PASSWORD,
}
initializeDbConfig({ app: { env: 'test' }, database: { default: dialect, connections: { [dialect]: connection }, queryLogging: { enabled: false } } })

const run = async (sql: string): Promise<unknown> => await db.unsafe(sql).execute()
const listed = dialect === 'sqlite'
  ? 'SELECT name FROM sqlite_master WHERE type = \'table\' AND name NOT LIKE \'sqlite_%\''
  : dialect === 'mysql'
    ? 'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE()'
    : 'SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema()'
const tables = async (): Promise<string[]> => ((await run(listed)) as Array<Record<string, string>>).map(row => String(row.name ?? row.NAME ?? row.TABLE_NAME)).sort()

// Tables no model names: a hand-written migration's table holding rows, a
// name that needs quoting, and a foreign key between two of them.
const q = (name: string): string => dialect === 'mysql' ? `\`${name.replaceAll('`', '``')}\`` : `"${name.replaceAll('"', '""')}"`
await run(`CREATE TABLE ${q('usage_counters')} (owner VARCHAR(64) NOT NULL, used INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (owner))`)
await run(`INSERT INTO ${q('usage_counters')} (owner, used) VALUES ('1', 10)`)
await run(`CREATE TABLE ${q('odd "name')} (id INTEGER PRIMARY KEY)`)
await run(`CREATE TABLE ${q('parent_rows')} (id INTEGER PRIMARY KEY)`)
await run(`CREATE TABLE ${q('child_rows')} (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES ${q('parent_rows')}(id))`)
if (dialect === 'sqlite')
  await run('CREATE VIRTUAL TABLE search_index USING fts5(body)')
assert((await tables()).includes('usage_counters'))

// `migrate:fresh` goes through resetDatabase(), not the driver resets: both
// must leave nothing behind.
if (entry === 'fresh') {
  const reset = await resetDatabase()
  assert(reset.isOk, reset.isErr ? reset.error.message : '')
}
else {
  await (dialect === 'sqlite' ? dropSqliteTables() : dialect === 'mysql' ? dropMysqlTables() : dropPostgresTables())
}

assert.deepEqual(await tables(), [])
console.log('drop all OK')
process.exit(0)
