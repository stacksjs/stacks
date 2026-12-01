/**
 * An aware timestamp column on a framework table: found, reported, and only
 * converted when asked (stacksjs/stacks#2902).
 *
 * Runs against a scratch database whose own TimeZone the caller pinned away
 * from UTC. Every connection asks for UTC when it opens, so the framework's
 * zone-less literal lands as the instant it means even in an aware column.
 * Before that, it was read in the database's zone and stored 8 hours early.
 *
 * Prints `aware timestamp columns OK` on success.
 */
import assert from 'node:assert/strict'
import process from 'node:process'

const { DB_HOST: host, DB_DATABASE: name, DB_USERNAME: username, DB_PASSWORD: password, DB_PORT: port } = process.env
assert.equal(process.env.DB_CONNECTION, 'postgres')
assert(name?.startsWith('stacks_aware_timestamps_'))
assert(host && ['127.0.0.1', 'localhost', '[::1]'].includes(host))

const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('../../src/utils')
const { AWARE_TIMESTAMP_CONVERSION_ENV, AWARE_TIMESTAMP_WRITTEN_IN_ENV, ensureUtcDatetimeColumns, findAwareTimestampColumns, legacySessionZone } = await import('../../src/datetime-columns')
const { migrateAuthTables } = await import('../../src/auth-tables')

await ensureDatabaseConfigLoaded()
initializeDbConfig({
  app: { env: 'test' },
  database: { default: 'postgres', connections: { postgres: { name, host, port: Number(port || 5432), username, password } }, queryLogging: { enabled: false } },
} as any)

const columnType = async (): Promise<string> => {
  const rows = await db.unsafe(`SELECT data_type FROM information_schema.columns WHERE table_name = 'oauth_access_tokens' AND column_name = 'expires_at'`).execute() as Array<{ data_type: string }>
  return rows[0]!.data_type
}

const auth = await migrateAuthTables()
assert.equal(auth.success, true, String(auth.error))

// The framework's own schema is naive, so there is nothing to report.
assert.equal(await columnType(), 'timestamp without time zone')
assert.deepEqual(await findAwareTimestampColumns(), [])

const zone = (await db.unsafe(`SELECT current_setting('TimeZone') AS tz`).execute() as Array<{ tz: string }>)[0]!.tz
assert.equal(zone, 'UTC', 'the connection asks for UTC over the database default the caller pinned')

// The violation an older corpus or a hand-written migration leaves behind.
await db.unsafe(`ALTER TABLE oauth_access_tokens ALTER COLUMN expires_at TYPE timestamptz`).execute()
assert.deepEqual(await findAwareTimestampColumns(), [{ table: 'oauth_access_tokens', column: 'expires_at' }])

// What the framework writes, and what the aware column makes of it.
const { sqlDateTime } = await import('../../src/sql-helpers')
const intended = new Date('2026-10-14T12:00:00.000Z')
const written = sqlDateTime(intended)
await db.unsafe(`INSERT INTO oauth_access_tokens (tokenable_type, tokenable_id, user_id, oauth_client_id, token, name, scopes, revoked, expires_at, created_at, updated_at)
  VALUES ('User', 1, 1, 1, 'aware-probe', 'probe', '[]', false, $1, $2, $2)`, [written, written]).execute()

const storedInstant = async (): Promise<Date> => {
  const rows = await db.unsafe(`SELECT expires_at FROM oauth_access_tokens WHERE token = 'aware-probe'`).execute() as Array<{ expires_at: Date }>
  return rows[0]!.expires_at
}

assert.equal((await storedInstant()).getTime(), intended.getTime(), 'an aware column stores the naive literal as the instant it means')

// Default: reported, never altered.
delete process.env[AWARE_TIMESTAMP_CONVERSION_ENV]
const reported = await ensureUtcDatetimeColumns()
assert.deepEqual(reported, { success: true, converted: 0 })
assert.equal(await columnType(), 'timestamp with time zone', 'the report must not run DDL')

// Asked for: converted, and the value the application wrote comes back.
process.env[AWARE_TIMESTAMP_CONVERSION_ENV] = '1'
const converted = await ensureUtcDatetimeColumns()
assert.deepEqual(converted, { success: true, converted: 1 })
assert.equal(await columnType(), 'timestamp without time zone')
assert.equal((await storedInstant()).getTime(), intended.getTime(), 'the conversion keeps the instant')

// Idempotent: nothing left to find or convert.
assert.deepEqual(await findAwareTimestampColumns(), [])
assert.deepEqual(await ensureUtcDatetimeColumns(), { success: true, converted: 0 })

// A row from before connections opened in UTC. A connection that does not
// ask for a zone gets the database's default, as every session did before
// Stacks 0.75.756, and the naive literal it writes into an aware column is
// read in Manila: 8 hours early.
assert.equal(await legacySessionZone(), 'Asia/Manila')
await db.unsafe(`ALTER TABLE oauth_access_tokens ALTER COLUMN expires_at TYPE timestamptz USING expires_at AT TIME ZONE 'UTC'`).execute()
await db.unsafe(`DELETE FROM oauth_access_tokens WHERE token = 'aware-probe'`).execute()
const { SQL } = await import('bun')
const before = new SQL(`postgres://${encodeURIComponent(username ?? '')}${password ? `:${encodeURIComponent(password)}` : ''}@${host}:${port || 5432}/${name}`, { max: 1, database: name })
try {
  await before.unsafe(`INSERT INTO oauth_access_tokens (tokenable_type, tokenable_id, user_id, oauth_client_id, token, name, scopes, revoked, expires_at, created_at, updated_at)
    VALUES ('User', 1, 1, 1, 'aware-probe', 'probe', '[]', false, $1, $2, $2)`, [written, written])
}
finally {
  await before.close()
}
assert.equal((await storedInstant()).getTime(), intended.getTime() - 8 * 3_600_000, 'a row from before the upgrade is 8 hours early')

// A zone Postgres does not know converts nothing, and neither does an
// abbreviation: Postgres would accept PST as a fixed offset, wrong half the
// year for a zone with daylight saving.
for (const zone of ['Mars/Olympus_Mons', 'PST']) {
  process.env[AWARE_TIMESTAMP_WRITTEN_IN_ENV] = zone
  const refused = await ensureUtcDatetimeColumns()
  assert.equal(refused.success, false)
  assert.equal(refused.converted, 0)
  assert(refused.error?.includes(`=${zone} is not a time zone name`), refused.error)
  assert.equal(await columnType(), 'timestamp with time zone', `${zone} must not run DDL`)
}

// Read in the zone it was written in, the row is repaired.
process.env[AWARE_TIMESTAMP_WRITTEN_IN_ENV] = 'Asia/Manila'
assert.deepEqual(await ensureUtcDatetimeColumns(), { success: true, converted: 1 })
assert.equal(await columnType(), 'timestamp without time zone')
assert.equal((await storedInstant()).getTime(), intended.getTime(), 'reading the row in Manila recovers what the application wrote')

console.log('aware timestamp columns OK')
process.exit(0)
