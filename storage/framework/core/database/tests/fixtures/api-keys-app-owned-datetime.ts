/**
 * The datetime type and UTC default repairs on Postgres when the app owns
 * `api_keys`.
 *
 * Both repairs walk `frameworkDatetimeTables()`, which lists `api_keys` as the
 * framework's. HQ's own `api_keys` declares `timestamptz` columns on purpose,
 * so every migrate warned that three "framework" columns were aware, and with
 * STACKS_CONVERT_AWARE_TIMESTAMPS=1 rewrote the app's columns to the type the
 * framework declares for its own table. The repairs must leave an app-owned
 * `api_keys` alone, as `migrateAuthTables` does, and go on repairing the
 * framework's tables, the framework's `api_keys` included.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { overridesReady } from '@stacksjs/config'
import { AWARE_TIMESTAMP_CONVERSION_ENV, ensureUtcDatetimeColumns, findAwareTimestampColumns } from '../../src/datetime-columns'
import { ensureUtcTimestampDefaults, findSessionClockDefaults } from '../../src/utc-defaults'
import { db, ensureDatabaseConfigLoaded, getDatabaseDialect } from '../../src/utils'

await overridesReady
await ensureDatabaseConfigLoaded()
assert.equal(getDatabaseDialect(), 'postgres')

const roots = mkdtempSync(join(tmpdir(), 'stacks-api-keys-datetime-'))
/** An app with models, none of them over api_keys. */
const noClaim = join(roots, 'none')
/** An app whose own ApiKey model maps api_keys with its own columns (HQ). */
const appModel = join(roots, 'app')
for (const dir of [noClaim, appModel])
  mkdirSync(dir, { recursive: true })
writeFileSync(join(noClaim, 'User.ts'), `export default { name: 'User', table: 'users' }\n`)
writeFileSync(join(appModel, 'ApiKey.ts'), `export default {
  name: 'ApiKey',
  table: 'api_keys',
  attributes: { user_id: {}, name: {}, token_hash: {}, key_hint: {}, last_used_at: { type: 'timestamptz' }, expires_at: { type: 'timestamptz' } },
}
`)

async function run(statement: string): Promise<void> {
  await db.unsafe(statement).execute()
}

async function column(table: string, name: string): Promise<{ type: string, default: string | null }> {
  const rows = await db.unsafe(`SELECT data_type, column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${name}'`).execute() as Array<Record<string, unknown>>
  assert.equal(rows.length, 1, `${table}.${name} exists`)
  return { type: String(rows[0]!.data_type), default: rows[0]!.column_default == null ? null : String(rows[0]!.column_default) }
}

const names = (columns: Array<{ table: string, column: string }>) => columns.map(c => `${c.table}.${c.column}`).sort()

/** A framework table with both drifts the repairs exist for. */
async function driftedFrameworkTable(): Promise<void> {
  await run('DROP TABLE IF EXISTS password_resets')
  await run('CREATE TABLE password_resets (id SERIAL PRIMARY KEY, email VARCHAR(255), created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP)')
}

/** HQ's api_keys: aware columns by design, and a default the app chose. */
async function appApiKeysTable(): Promise<void> {
  await run('DROP TABLE IF EXISTS api_keys')
  await run('CREATE TABLE api_keys (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL, name VARCHAR(80) NOT NULL, token_hash VARCHAR(64) NOT NULL, key_hint VARCHAR(40) NOT NULL, last_used_at TIMESTAMPTZ, expires_at TIMESTAMPTZ, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)')
}

/** The framework's api_keys, with the same drift. */
async function frameworkApiKeysTable(): Promise<void> {
  await run('DROP TABLE IF EXISTS api_keys')
  await run('CREATE TABLE api_keys (id BIGSERIAL PRIMARY KEY, uuid VARCHAR(36), owner_type VARCHAR(255) NOT NULL, owner_id VARCHAR(255) NOT NULL, name VARCHAR(255) NOT NULL, prefix VARCHAR(64) NOT NULL, key_hash VARCHAR(64) NOT NULL, revoked_at TIMESTAMPTZ, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)')
}

const previousFlag = process.env[AWARE_TIMESTAMP_CONVERSION_ENV]
try {
  // 1. The app's api_keys, declared by its model or only by its shape: neither
  // reported nor re-defaulted. The framework's table still is.
  await driftedFrameworkTable()
  await appApiKeysTable()
  for (const [label, root] of [['declared', appModel], ['undeclared', noClaim]] as const) {
    assert.deepEqual(names(await findAwareTimestampColumns({ userModelsRoot: root })), ['password_resets.created_at'], `${label}: aware columns`)
    assert.deepEqual(names(await findSessionClockDefaults('postgres', { userModelsRoot: root })), ['password_resets.created_at'], `${label}: session-clock defaults`)
  }

  // 2. Converting and pinning, as `buddy migrate` does: the framework's table
  // is repaired, the app's is exactly as its migration made it.
  process.env[AWARE_TIMESTAMP_CONVERSION_ENV] = '1'
  const converted = await ensureUtcDatetimeColumns({ userModelsRoot: appModel })
  assert.equal(converted.success, true, converted.error)
  assert.equal(converted.converted, 1)
  const pinned = await ensureUtcTimestampDefaults({ userModelsRoot: appModel })
  assert.equal(pinned.success, true, pinned.error)
  assert.equal(pinned.pinned, 1)
  assert.equal((await column('password_resets', 'created_at')).type, 'timestamp without time zone')
  assert.match(String((await column('password_resets', 'created_at')).default), /utc/i)
  for (const name of ['last_used_at', 'expires_at'])
    assert.equal((await column('api_keys', name)).type, 'timestamp with time zone', `api_keys.${name} keeps the app's type`)
  assert.match(String((await column('api_keys', 'created_at')).default), /current_timestamp/i, 'api_keys.created_at keeps the app\'s default')
  assert.doesNotMatch(String((await column('api_keys', 'created_at')).default), /utc/i)

  // 3. The framework's api_keys, with no app model over it: still the
  // framework's, and still repaired.
  await frameworkApiKeysTable()
  assert.deepEqual(names(await findAwareTimestampColumns({ userModelsRoot: noClaim })), ['api_keys.revoked_at'])
  assert.deepEqual(names(await findSessionClockDefaults('postgres', { userModelsRoot: noClaim })), ['api_keys.created_at'])

  // 4. The same framework-shaped table once an app model claims api_keys: the
  // model is the owner, so the framework leaves it alone, as migrateAuthTables does.
  assert.deepEqual(names(await findAwareTimestampColumns({ userModelsRoot: appModel })), [])
  assert.deepEqual(names(await findSessionClockDefaults('postgres', { userModelsRoot: appModel })), [])
  assert.equal((await ensureUtcDatetimeColumns({ userModelsRoot: appModel })).converted, 0)
  assert.equal((await ensureUtcTimestampDefaults({ userModelsRoot: appModel })).pinned, 0)
  assert.equal((await column('api_keys', 'revoked_at')).type, 'timestamp with time zone')

  // ...and repaired once nothing claims it.
  assert.equal((await ensureUtcDatetimeColumns({ userModelsRoot: noClaim })).converted, 1)
  assert.equal((await ensureUtcTimestampDefaults({ userModelsRoot: noClaim })).pinned, 1)
  assert.equal((await column('api_keys', 'revoked_at')).type, 'timestamp without time zone')
}
finally {
  if (previousFlag === undefined)
    delete process.env[AWARE_TIMESTAMP_CONVERSION_ENV]
  else
    process.env[AWARE_TIMESTAMP_CONVERSION_ENV] = previousFlag
  await run('DROP TABLE IF EXISTS api_keys').catch(() => {})
  await run('DROP TABLE IF EXISTS password_resets').catch(() => {})
  rmSync(roots, { recursive: true, force: true })
}

console.log('api_keys datetime repairs OK')
