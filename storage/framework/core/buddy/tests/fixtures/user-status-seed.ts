import assert from 'node:assert/strict'

// Seeds the SQLite file `buddy user:disable` and `user:enable` change in
// user-status.test.ts: two accounts, each with a session and an API key,
// through the same migrators an app runs.
const database = process.env.DB_DATABASE_PATH
assert(database)

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, closeDatabaseConnection, sqlDateTime } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })
const { configureOrm, releaseOrm } = await import('bun-query-builder')
configureOrm({ database })
const { migrateAuditChains, migrateAuthTables } = await import('@stacksjs/database')
const { createApiKey } = await import('@stacksjs/auth')

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255), password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await db.unsafe('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, ip_address TEXT, user_agent TEXT, payload TEXT, last_activity INTEGER, expires_at TIMESTAMP)').execute()
  assert((await migrateAuthTables()).success)
  assert((await migrateAuditChains()).success)

  const created = sqlDateTime(new Date('2030-01-01T00:00:00.000Z'))
  await db.insertInto('users').values([
    { id: 1, name: 'Ada', email: 'ada@example.com', password: 'x', created_at: created },
    { id: 2, name: 'Grace', email: 'grace@example.com', password: 'x', created_at: created },
  ] as never).execute()
  for (const id of [1, 2]) {
    await db.insertInto('sessions').values({ id: `session-${id}`, user_id: id, payload: '{}', last_activity: 0 } as never).execute()
    await createApiKey({ name: `key-${id}`, owner: { type: 'User', id } })
  }

  console.log('seeded')
}
finally {
  await releaseOrm()
  await closeDatabaseConnection()
}
