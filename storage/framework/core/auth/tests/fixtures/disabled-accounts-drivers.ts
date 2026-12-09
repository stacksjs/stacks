import assert from 'node:assert/strict'
import { basename } from 'node:path'

// disableUser() and enableUser() on one database (stacksjs/stacks#3605). What
// a server database adds to the SQLite proof in disabled-accounts.ts: a row
// lock that two operators disabling one account at once queue on, a rollback
// that has to reach every table, and a timestamp handed back as a Date.
const dialect = process.env.DB_CONNECTION
assert(dialect === 'sqlite' || dialect === 'postgres' || dialect === 'mysql')
// Run only by disabled-accounts-drivers.test.ts, against a database it made.
assert(basename(process.env.STACKS_DISABLED_DRIVERS_DIR ?? '').startsWith('stacks-disabled-drivers-'))

const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
config.app.key = 'base64:c3RhY2tzLTM2MDUtZGlzYWJsZWQtYWNjb3VudHMta2V5IQ=='

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, closeDatabaseConnection, parseSqlDateTime } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: {
  default: dialect,
  connections: dialect === 'sqlite' ? { sqlite: { database: process.env.DB_DATABASE_PATH } } : {
    [dialect]: { name: process.env.DB_DATABASE, host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_USERNAME, password: process.env.DB_PASSWORD },
  },
  queryLogging: { enabled: false },
} })
const { configureOrm, releaseOrm } = await import('bun-query-builder')
if (dialect === 'sqlite') configureOrm({ database: process.env.DB_DATABASE_PATH! })
const { ormReady } = await import('@stacksjs/orm')
await ormReady
const { listen } = await import('@stacksjs/events')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { Auth } = await import('../../src/authentication')
const { disableUser, enableUser } = await import('../../src/disabled-accounts')
const { isUserDisabled } = await import('../../src/credential-user')
const { createToken } = await import('../../src/tokens')
const { clearApiKeyCache, createApiKey, verifyApiKeyValue } = await import('../../src/api-keys')

const disabledAnnounced: unknown[] = []
listen('user:disabled', ((payload: unknown) => { disabledAnnounced.push(payload) }) as never)

/** Whether the key still lets its holder in, read from the table, not the cache. */
async function keyWorks(plaintext: string): Promise<boolean> {
  clearApiKeyCache()
  return (await verifyApiKeyValue(plaintext)).ok
}

// A trigger that fails the last step of disabling, revoking the API keys.
const refuseKeyRevocation = {
  sqlite: [`CREATE TRIGGER refuse_key_revocation BEFORE UPDATE ON api_keys BEGIN SELECT RAISE(ABORT, 'fixture refuses key revocation'); END`],
  postgres: [
    `CREATE FUNCTION refuse_key_revocation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture refuses key revocation'; END $$`,
    'CREATE TRIGGER refuse_key_revocation BEFORE UPDATE ON api_keys FOR EACH ROW EXECUTE FUNCTION refuse_key_revocation()',
  ],
  mysql: [`CREATE TRIGGER refuse_key_revocation BEFORE UPDATE ON api_keys FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture refuses key revocation'`],
}[dialect]
const allowKeyRevocation = {
  sqlite: ['DROP TRIGGER refuse_key_revocation'],
  postgres: ['DROP TRIGGER refuse_key_revocation ON api_keys', 'DROP FUNCTION refuse_key_revocation()'],
  mysql: ['DROP TRIGGER refuse_key_revocation'],
}[dialect]

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255), password TEXT, created_at TIMESTAMP NULL, updated_at TIMESTAMP NULL)').execute()
  await ensureFrameworkAuthTables()
  const token: Record<number, string> = {}
  const key: Record<number, string> = {}
  for (const id of [1, 2, 3]) {
    await db.insertInto('users').values({ id, name: `User ${id}`, email: `user${id}@example.com`, password: 'never-read' } as never).execute()
    token[id] = (await createToken(id, 'ci')).plainTextToken
    key[id] = (await createApiKey({ owner: { type: 'User', id }, name: `ci ${id}` })).plaintext
  }

  // ── Disabling ends what the account held, and only its own ────────────
  const disabled = await disableUser(1)
  assert(disabled?.changed)
  assert.equal(disabled.revokedApiKeys, 1)
  assert(disabled.disabledAt instanceof Date)
  assert.equal(await isUserDisabled(1), true)
  assert.equal(await isUserDisabled(2), false)
  assert.equal(await Auth.validateToken(token[1]!), false)
  assert.equal(await keyWorks(key[1]!), false)
  assert.equal(await Auth.validateToken(token[2]!), true)
  assert.equal(await keyWorks(key[2]!), true)

  // ── The moment it was disabled, read back from this database ─────────
  // A server database hands the column back as a Date. Read in the wrong
  // zone it moves by hours; MySQL may round away the milliseconds.
  const again = await disableUser(1)
  assert.equal(again?.changed, false)
  assert(again.disabledAt instanceof Date)
  assert(Math.abs(again.disabledAt.getTime() - disabled.disabledAt.getTime()) < 1000, `read back as ${again.disabledAt.toISOString()}, written as ${disabled.disabledAt.toISOString()}`)
  const stored = await db.selectFrom('users').where('id', '=', 1).selectAll().executeTakeFirst() as Record<string, unknown>
  assert.equal(parseSqlDateTime(stored.updated_at)?.getTime(), parseSqlDateTime(stored.disabled_at)?.getTime(), 'disabling updates the account')

  // A credential minted for it anyway is refused where it is used.
  assert.equal(await Auth.validateToken((await createToken(1, 'by hand')).plainTextToken), false)

  // ── Two operators disabling one account at once change it once ───────
  disabledAnnounced.length = 0
  const both = await Promise.all([disableUser(2), disableUser(2)])
  assert.deepEqual(both.map(result => result?.changed).sort(), [false, true])
  assert.deepEqual(both.map(result => result?.revokedApiKeys).sort(), [0, 1])
  assert.deepEqual(disabledAnnounced, [{ id: 2 }])

  // ── Enabling lets it in again; what disabling ended stays ended ──────
  const enabled = await enableUser(1)
  assert.equal(enabled?.changed, true)
  assert.equal(await isUserDisabled(1), false)
  assert.equal(await Auth.validateToken((await createToken(1, 'after')).plainTextToken), true)
  assert.equal(await Auth.validateToken(token[1]!), false)

  // ── All or nothing ────────────────────────────────────────────────────
  // The keys are revoked last, after the flag and the tokens. Failing there
  // has to take both back.
  for (const statement of refuseKeyRevocation) await db.unsafe(statement).execute()
  try {
    await assert.rejects(disableUser(3), /fixture refuses key revocation/)
  }
  finally {
    for (const statement of allowKeyRevocation) await db.unsafe(statement).execute()
  }
  assert.equal(await isUserDisabled(3), false)
  assert.equal(await Auth.validateToken(token[3]!), true)
  assert.equal(await keyWorks(key[3]!), true)

  console.log(`disabled accounts on ${dialect} OK`)
}
finally {
  await releaseOrm()
  await closeDatabaseConnection()
}
