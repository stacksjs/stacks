import assert from 'node:assert/strict'

// recordSignIn on an app that has not run `buddy migrate` since upgrading:
// the users table has no last_login_at yet. Sign-in must keep working.
const database = process.env.DB_DATABASE_PATH
assert(database)

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, closeDatabaseConnection, parseSqlDateTime, sqlHelpers } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })
const { configureOrm, releaseOrm } = await import('bun-query-builder')
configureOrm({ database })
const { ormReady } = await import('@stacksjs/orm')
await ormReady
const { ensureUsersAuthColumns } = await import('@stacksjs/database')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { Auth } = await import('../../src/authentication')
const { recordSignIn } = await import('../../src/last-login')

try {
  // The auth tables first, users after, so nothing has added the column.
  await ensureFrameworkAuthTables()
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255), password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await db.insertInto('users').values({ id: 1, name: 'Unmigrated', email: 'unmigrated@example.com', password: 'unused' } as never).execute()

  assert.equal(await recordSignIn(1), false, 'nothing is written without the column')
  assert(await Auth.loginUsingId(1), 'an unmigrated app still signs in')

  await ensureUsersAuthColumns(sqlHelpers('sqlite'))
  const at = new Date('2030-03-04T05:06:07.000Z')
  assert.equal(await recordSignIn(1, at), true)
  const row = await db.primary.selectFrom('users').where('id', '=', 1).select(['last_login_at']).executeTakeFirst() as { last_login_at: unknown }
  assert.equal(parseSqlDateTime(row.last_login_at)?.getTime(), at.getTime())

  console.log('record sign-in OK')
}
finally {
  await releaseOrm()
  await closeDatabaseConnection()
}
