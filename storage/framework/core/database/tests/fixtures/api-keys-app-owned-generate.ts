/**
 * The real migration generator, in a disposable app, over `api_keys`.
 *
 * `STACKS_API_KEYS_CASE=app`: the app models its own `api_keys` (HQ's shape:
 * `token_hash`, `key_hint`, an organisation and a user, no `key_hash`), so the
 * framework creates no table of that name and the app's model is the only
 * thing that describes it. The generator must keep its DDL: in the pending
 * operations `buddy migrate` gates on (`relevantMigrationOperations`) and in
 * the files it writes (`generateMigrationsForDialect`), for SQLite and for
 * Postgres. Dropped there, the app's migrate never creates its table.
 *
 * `STACKS_API_KEYS_CASE=framework`: the app brings in the framework's ApiKey
 * with the re-export the generator suggests. That is the framework's table,
 * which `migrateAuthTables` creates, so the generator still leaves it out.
 */
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = realpathSync(process.env.STACKS_API_KEYS_ROOT!)
const kind = process.env.STACKS_API_KEYS_CASE
assert.ok(kind === 'app' || kind === 'framework', `unknown case ${kind}`)
assert.equal(realpathSync(process.cwd()), root)
const sqliteDir = join(root, 'database/migrations')
const postgresDir = join(sqliteDir, 'postgres')
mkdirSync(postgresDir, { recursive: true })
mkdirSync(join(root, 'app/Models'), { recursive: true })

const orm = resolve(import.meta.dir, '../../../orm/src/index.ts')
const validation = resolve(import.meta.dir, '../../../validation/src/schema.ts')
writeFileSync(join(root, 'app/Models/Widget.ts'), `
import { defineModel } from ${JSON.stringify(orm)}
import { schema } from ${JSON.stringify(validation)}
export default defineModel({ name: 'Widget', table: 'widgets', attributes: { title: { fillable: true, validation: { rule: schema.string().required().max(100) } } } } as const)
`)

if (kind === 'app') {
  writeFileSync(join(root, 'app/Models/ApiKey.ts'), `
import { defineModel } from ${JSON.stringify(orm)}
import { schema } from ${JSON.stringify(validation)}
export default defineModel({
  name: 'ApiKey',
  table: 'api_keys',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useTimestamps: true },
  attributes: {
    organization_id: { order: 1, fillable: true, validation: { rule: schema.integer().optional() } },
    user_id: { order: 2, fillable: true, validation: { rule: schema.integer().required() } },
    name: { order: 3, fillable: true, validation: { rule: schema.string().required().max(80) } },
    token_hash: { order: 4, hidden: true, fillable: true, validation: { rule: schema.string().required().max(64) } },
    key_hint: { order: 5, fillable: true, validation: { rule: schema.string().required().max(40) } },
    scopes: { order: 6, fillable: true, validation: { rule: schema.string().required().max(2000) } },
  },
} as const)
`)
}
else {
  const framework = resolve(import.meta.dir, '../../../../defaults/app/Models/ApiKey.ts')
  writeFileSync(join(root, 'app/Models/ApiKey.ts'), `export { default } from ${JSON.stringify(framework)}\n`)
}

const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { ensureDatabaseConfigLoaded, initializeDbConfig } = await import('../../src/utils')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: join(root, 'app.sqlite') } }, queryLogging: { enabled: false } } })
const { appOwnedAuthTables } = await import('../../src/auth-tables')
const { generateMigrations, pendingMigrationOperations } = await import('../../src/migrations')

// The ownership check the generator's call sites make, with no options: the
// app's own app/Models, found from the working directory.
assert.deepEqual([...appOwnedAuthTables().keys()], kind === 'app' ? ['api_keys'] : [], 'who owns api_keys')

const ok = (result: { isOk: boolean, error?: unknown }) => assert.equal(result.isOk, true, String(result.error))
const corpus = (dir: string) => readdirSync(dir).filter(file => file.endsWith('.sql')).sort().map(file => readFileSync(join(dir, file), 'utf8')).join('\n')
const createsApiKeys = /CREATE TABLE[^;]*["`]?api_keys["`]?\s*\(/i

const pending = (await pendingMigrationOperations({ fromDb: false })).map(operation => `${operation.kind} ${operation.table}`)
assert.ok(pending.includes('create_table widgets'), `widgets is pending: ${pending.join(', ')}`)
if (kind === 'app')
  assert.ok(pending.includes('create_table api_keys'), `the app's api_keys is pending: ${pending.join(', ')}`)
else
  assert.ok(!pending.some(operation => operation.endsWith(' api_keys')), `the framework's api_keys is not pending: ${pending.join(', ')}`)

ok(await generateMigrations())
ok(await generateMigrations({ dialect: 'postgres' }))
for (const [dialect, dir] of [['sqlite', sqliteDir], ['postgres', postgresDir]] as const) {
  // The model was loaded either way: what follows is the filter's doing, not a
  // model that failed to import.
  const snapshot = JSON.parse(readFileSync(join(root, `storage/framework/database/model-snapshot.${dialect}.json`), 'utf8'))
  assert.ok(snapshot.plan.tables.some((table: { table: string }) => table.table === 'api_keys'), `${dialect}: the models' plan has api_keys`)
  const sql = corpus(dir)
  assert.match(sql, /CREATE TABLE[^;]*["`]?widgets["`]?/i, `${dialect}: widgets is generated`)
  if (kind === 'app') {
    assert.match(sql, createsApiKeys, `${dialect}: the app's api_keys is generated`)
    assert.match(sql, /token_hash/, `${dialect}: with the app's columns`)
    assert.doesNotMatch(sql, /key_hash|owner_type/, `${dialect}: and none of the framework's`)
  }
  else {
    assert.doesNotMatch(sql, /api_keys/, `${dialect}: the framework's api_keys is left to migrateAuthTables`)
  }
}

console.log(`api_keys generator OK (${kind})`)
