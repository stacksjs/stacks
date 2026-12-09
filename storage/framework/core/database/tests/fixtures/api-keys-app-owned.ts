/**
 * `migrateAuthTables` against a real database when the app owns `api_keys`.
 *
 * An app that modelled its own `api_keys` (different columns, no `key_hash`)
 * before the framework shipped first-party keys: its migrate must succeed and
 * leave that table alone, and on a fresh database the framework must not
 * create the table the app's own migration is about to.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { overridesReady } from '@stacksjs/config'
import { migrateAuthTables } from '../../src/auth-tables'
import { sqlHelpers } from '../../src/sql-helpers'
import { tableExists, tableHasColumn } from '../../src/table-exists'
import { db, ensureDatabaseConfigLoaded, getDatabaseDialect } from '../../src/utils'

await overridesReady
await ensureDatabaseConfigLoaded()
const sql = sqlHelpers(getDatabaseDialect())

const roots = mkdtempSync(join(tmpdir(), 'stacks-api-keys-owner-'))
/** An app with models, none of them over api_keys. */
const noClaim = join(roots, 'none')
/** An app whose own ApiKey model maps api_keys with its own columns. */
const appModel = join(roots, 'app')
/** An app that published the framework's ApiKey (key_hash and all). */
const publishedModel = join(roots, 'published')
/** An app whose own api_keys has a key_hash of its own, but not the framework's owner, prefix or uuid. */
const keyHashModel = join(roots, 'key-hash')
for (const dir of [noClaim, appModel, publishedModel, keyHashModel])
  mkdirSync(dir, { recursive: true })
writeFileSync(join(noClaim, 'User.ts'), `export default { name: 'User', table: 'users' }\n`)
writeFileSync(join(appModel, 'ApiKey.ts'), `export default {
  name: 'ApiKey',
  table: 'api_keys',
  attributes: {
    organization_id: {},
    user_id: {},
    name: {},
    token_hash: {},
    key_hint: {},
    scopes: {},
  },
}
`)
writeFileSync(join(publishedModel, 'ApiKey.ts'), `export default {
  name: 'ApiKey',
  table: 'api_keys',
  attributes: {
    uuid: {},
    ownerType: {},
    ownerId: {},
    prefix: {},
    keyHash: {},
  },
}
`)
writeFileSync(join(keyHashModel, 'ApiKey.ts'), `export default {
  name: 'ApiKey',
  table: 'api_keys',
  attributes: {
    user_id: {},
    name: {},
    key_hash: {},
    scopes: {},
  },
}
`)

async function run(statement: string): Promise<void> {
  await db.unsafe(statement).execute()
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return await db.unsafe('SELECT * FROM api_keys ORDER BY id').execute() as unknown as Array<Record<string, unknown>>
}

/** What an app's own migration created: HQ's shape, close enough. */
async function appApiKeysTable(): Promise<void> {
  await run(`CREATE TABLE api_keys (${sql.pkColumn}, organization_id BIGINT, user_id BIGINT NOT NULL, name VARCHAR(80) NOT NULL, token_hash VARCHAR(64) NOT NULL, key_hint VARCHAR(40) NOT NULL, scopes TEXT NOT NULL, created_at ${sql.datetime} DEFAULT ${sql.utcNow}, updated_at ${sql.nullableTimestamp})`)
  await run('CREATE UNIQUE INDEX api_keys_token_hash_unique ON api_keys (token_hash)')
  await run(`INSERT INTO api_keys (organization_id, user_id, name, token_hash, key_hint, scopes) VALUES (3, 4, 'Zapier', '${'a'.repeat(64)}', 'hq_gym_AbCd', '["members:read"]')`)
}

async function assertAppTableIntact(label: string): Promise<void> {
  assert.equal(await tableHasColumn('api_keys', 'key_hash'), false, `${label}: no key_hash added`)
  assert.equal(await tableHasColumn('api_keys', 'suspended_at'), false, `${label}: no suspended_at added`)
  assert.equal(await tableHasColumn('api_keys', 'owner_type'), false, `${label}: no framework columns`)
  const [row] = await rows()
  assert.equal(row?.token_hash, 'a'.repeat(64), `${label}: the app's row is untouched`)
  assert.equal(row?.key_hint, 'hq_gym_AbCd')
}

/** An app's own keys table that happens to name its digest key_hash. */
async function appKeyHashTable(): Promise<void> {
  await run(`CREATE TABLE api_keys (${sql.pkColumn}, user_id BIGINT NOT NULL, name VARCHAR(80) NOT NULL, key_hash VARCHAR(64) NOT NULL, scopes TEXT NOT NULL, created_at ${sql.datetime} DEFAULT ${sql.utcNow})`)
  await run(`INSERT INTO api_keys (user_id, name, key_hash, scopes) VALUES (4, 'Zapier', '${'c'.repeat(64)}', '[]')`)
}

async function assertAppKeyHashTableIntact(label: string): Promise<void> {
  for (const column of ['suspended_at', 'owner_type', 'uuid', 'prefix'])
    assert.equal(await tableHasColumn('api_keys', column), false, `${label}: no ${column} added`)
  const [row] = await rows()
  assert.equal(row?.key_hash, 'c'.repeat(64), `${label}: the app's row is untouched`)
}

async function assertKeyHashUnique(): Promise<void> {
  const insert = `INSERT INTO api_keys (uuid, owner_type, owner_id, name, prefix, key_hash) VALUES ('${crypto.randomUUID()}', 'Team', '1', 'k', 'sk_', '${'b'.repeat(64)}')`
  await run(insert)
  await assert.rejects(run(insert), 'the framework\'s unique key_hash index is in place')
}

try {
  // 1. No app model over api_keys: the framework's table, as before.
  await run('DROP TABLE IF EXISTS api_keys')
  let result = await migrateAuthTables({ userModelsRoot: noClaim })
  assert.equal(result.success, true, result.error)
  assert.equal(await tableHasColumn('api_keys', 'key_hash'), true, 'the framework creates its api_keys')
  assert.equal(await tableHasColumn('api_keys', 'suspended_at'), true)
  await assertKeyHashUnique()

  // 2. An existing app-shaped api_keys, nothing declaring it: left alone, and
  // the rest of the auth tables still migrate (this failed with "no such
  // column: key_hash" and took the whole call down with it).
  await run('DROP TABLE api_keys')
  await appApiKeysTable()
  result = await migrateAuthTables({ userModelsRoot: noClaim })
  assert.equal(result.success, true, result.error)
  await assertAppTableIntact('existing app table')
  assert.equal(await tableExists('security_events'), true, 'tables after api_keys are still created')

  // 3. The same table, owned by an app model.
  result = await migrateAuthTables({ userModelsRoot: appModel })
  assert.equal(result.success, true, result.error)
  await assertAppTableIntact('app model')

  // 4. A fresh database with the app model: the framework creates no api_keys,
  // so the app's own migration (which runs after this) can.
  await run('DROP TABLE api_keys')
  result = await migrateAuthTables({ userModelsRoot: appModel })
  assert.equal(result.success, true, result.error)
  assert.equal(await tableExists('api_keys'), false, 'the app\'s migration creates api_keys, not the framework')

  // 5. A framework-shaped table from before suspended_at, under a published
  // model: still repaired and indexed.
  await run(`CREATE TABLE api_keys (${sql.pkColumn}, uuid VARCHAR(36), owner_type VARCHAR(255) NOT NULL, owner_id VARCHAR(255) NOT NULL, name VARCHAR(255) NOT NULL, kind VARCHAR(16) NOT NULL DEFAULT 'secret', prefix VARCHAR(64) NOT NULL, key_hash VARCHAR(64) NOT NULL, hint VARCHAR(80), scopes TEXT, allowed_origins TEXT, allowed_ips TEXT, expires_at ${sql.nullableTimestamp}, last_used_at ${sql.nullableTimestamp}, revoked_at ${sql.nullableTimestamp}, created_at ${sql.datetime} DEFAULT ${sql.utcNow}, updated_at ${sql.nullableTimestamp})`)
  result = await migrateAuthTables({ userModelsRoot: publishedModel })
  assert.equal(result.success, true, result.error)
  assert.equal(await tableHasColumn('api_keys', 'suspended_at'), true, 'suspended_at is added')
  await assertKeyHashUnique()

  // 6. An app's own api_keys that has a key_hash but not the framework's
  // owner, prefix or uuid, existing and declared or not: left alone (this
  // added suspended_at to it, then failed on "no such column: uuid").
  await run('DROP TABLE api_keys')
  await appKeyHashTable()
  for (const [label, root] of [['undeclared', noClaim], ['declared', keyHashModel]] as const) {
    result = await migrateAuthTables({ userModelsRoot: root })
    assert.equal(result.success, true, `${label}: ${result.error}`)
    await assertAppKeyHashTableIntact(`key_hash app table, ${label}`)
  }
  assert.equal(await tableExists('security_events'), true, 'tables after api_keys are still created')
  await run('DROP TABLE api_keys')
  result = await migrateAuthTables({ userModelsRoot: keyHashModel })
  assert.equal(result.success, true, result.error)
  assert.equal(await tableExists('api_keys'), false, 'a key_hash app model still owns a fresh api_keys')

  // 7. The framework's key functions on an app-owned api_keys say why they
  // cannot work, instead of failing on a column; disabling an account, which
  // revokes the framework keys it owns, finds none rather than failing.
  await run('DROP TABLE IF EXISTS api_keys')
  await appApiKeysTable()
  const keys = await import('../../../auth/src/api-keys')
  keys.clearApiKeyCache()
  await assert.rejects(keys.createApiKey({ owner: { type: 'Team', id: 1 }, name: 'Server' }), keys.ApiKeysTableClashError)
  await assert.rejects(keys.listApiKeys({ type: 'Team', id: 1 }), /api_keys table belongs to this app/)
  await assert.rejects(keys.verifyApiKeyValue('sk_live_not_a_real_key'), keys.ApiKeysTableClashError)
  assert.equal(await keys.revokeOwnerApiKeys({ type: 'User', id: 4 }), 0)
  await assertAppTableIntact('after the key functions')

  // ...and on an app table with a key_hash of its own, they name the column
  // it lacks rather than failing on owner_type or prefix.
  await run('DROP TABLE api_keys')
  await appKeyHashTable()
  keys.clearApiKeyCache()
  await assert.rejects(keys.createApiKey({ owner: { type: 'Team', id: 1 }, name: 'Server' }), /no owner_type column/)
  await assert.rejects(keys.verifyApiKeyValue('sk_live_not_a_real_key'), keys.ApiKeysTableClashError)
  assert.equal(await keys.revokeOwnerApiKeys({ type: 'User', id: 4 }), 0)
  await assertAppKeyHashTableIntact('after the key functions')

  // 8. A table that still has the framework's full shape (the app used the
  // framework's keys) once the app models its own api_keys: the model is the
  // owner. migrateAuthTables neither repairs nor indexes it, and the key
  // functions refuse it, naming the model, rather than going on using a table
  // the app's migrations now describe.
  await run('DROP TABLE api_keys')
  await run(`CREATE TABLE api_keys (${sql.pkColumn}, uuid VARCHAR(36), owner_type VARCHAR(255) NOT NULL, owner_id VARCHAR(255) NOT NULL, name VARCHAR(255) NOT NULL, kind VARCHAR(16) NOT NULL DEFAULT 'secret', prefix VARCHAR(64) NOT NULL, key_hash VARCHAR(64) NOT NULL, hint VARCHAR(80), scopes TEXT, allowed_origins TEXT, allowed_ips TEXT, expires_at ${sql.nullableTimestamp}, last_used_at ${sql.nullableTimestamp}, revoked_at ${sql.nullableTimestamp}, created_at ${sql.datetime} DEFAULT ${sql.utcNow}, updated_at ${sql.nullableTimestamp})`)
  result = await migrateAuthTables({ userModelsRoot: appModel })
  assert.equal(result.success, true, result.error)
  assert.equal(await tableHasColumn('api_keys', 'suspended_at'), false, 'a claimed framework-shaped table is not repaired')
  const duplicate = `INSERT INTO api_keys (uuid, owner_type, owner_id, name, prefix, key_hash) VALUES ('${crypto.randomUUID()}', 'Team', '1', 'k', 'sk_', '${'d'.repeat(64)}')`
  await run(duplicate)
  await run(duplicate) // no unique key_hash index: the framework did not index it

  // The key functions find the app's own app/Models from the working
  // directory, as a server does.
  const project = join(roots, 'project')
  mkdirSync(join(project, 'app/Models'), { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  writeFileSync(join(project, 'app/Models/ApiKey.ts'), readFileSync(join(appModel, 'ApiKey.ts'), 'utf8'))
  const cwd = process.cwd()
  process.chdir(project)
  try {
    keys.clearApiKeyCache()
    await assert.rejects(keys.createApiKey({ owner: { type: 'Team', id: 1 }, name: 'Server' }), /the app model .*ApiKey\.ts declares it/)
    await assert.rejects(keys.listApiKeys({ type: 'Team', id: 1 }), keys.ApiKeysTableClashError)
    await assert.rejects(keys.verifyApiKeyValue('sk_live_not_a_real_key'), keys.ApiKeysTableClashError)
    assert.equal(await keys.revokeOwnerApiKeys({ type: 'Team', id: 1 }), 0)
    const [row] = await rows()
    assert.equal(row?.revoked_at ?? null, null, 'the rows are not touched')
  }
  finally {
    process.chdir(cwd)
  }

  // Without the app model it is the framework's again, and the key functions use it.
  keys.clearApiKeyCache()
  assert.equal((await keys.listApiKeys({ type: 'Team', id: 1 })).length, 2)
}
finally {
  await run('DROP TABLE IF EXISTS api_keys').catch(() => {})
  rmSync(roots, { recursive: true, force: true })
}

console.log('api_keys ownership OK')
