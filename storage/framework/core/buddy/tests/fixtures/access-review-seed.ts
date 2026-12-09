import assert from 'node:assert/strict'

// Seeds the SQLite file `buddy access:review` reads in access-review.test.ts,
// through the same migrators and RBAC API an app uses.
const database = process.env.DB_DATABASE_PATH
assert(database)

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, closeDatabaseConnection, sqlDateTime } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })
const { configureOrm, releaseOrm } = await import('bun-query-builder')
configureOrm({ database })
const { migrateAuthTables, migrateRbacTables } = await import('@stacksjs/database')
const { assignRole, createPermission, createRole, givePermission, recordSignIn } = await import('@stacksjs/auth')

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255), password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  assert((await migrateAuthTables()).success)
  assert((await migrateRbacTables()).success)

  const created = sqlDateTime(new Date('2030-01-01T00:00:00.000Z'))
  await db.insertInto('users').values([
    { id: 1, name: 'Ada Admin', email: 'ada@example.com', password: 'x', created_at: created },
    // Typed by the account holder: a spreadsheet must show it, not run it.
    { id: 2, name: '=HYPERLINK("https://evil.example","refund")', email: 'grace@example.com', password: 'x', created_at: created },
    { id: 3, name: 'Former', email: 'former@example.com', password: 'x', created_at: created },
  ] as never).execute()
  await db.updateTable('users').set({ two_factor_enabled: true } as never).where('id', '=', 1).execute()
  // Someone who left: listed as disabled (stacksjs/stacks#3605).
  await db.updateTable('users').set({ disabled_at: sqlDateTime(new Date('2030-02-20T08:00:00.000Z')) } as never).where('id', '=', 3).execute()

  await createRole('admin')
  await createPermission('billing.refund')
  await assignRole(1, 'admin')
  await givePermission(2, 'billing.refund')
  await recordSignIn(1, new Date('2030-02-03T04:05:06.000Z'))

  console.log('seeded')
}
finally {
  await releaseOrm()
  await closeDatabaseConnection()
}
