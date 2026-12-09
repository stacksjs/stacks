import assert from 'node:assert/strict'

// Seeds the SQLite file `buddy compliance:evidence` reads in
// compliance-evidence.test.ts, through the same migrators an app uses.
// `accounts` makes one administrator with a second factor; `audit` adds an
// account without one, the audit tables with one chained row, and an API key
// that never expires.
const database = process.env.DB_DATABASE_PATH
const stage = process.argv[2]
assert(database)
assert(stage === 'accounts' || stage === 'audit', `stage must be accounts or audit, got ${stage}`)

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, closeDatabaseConnection, sqlDateTime } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })
const { configureOrm, releaseOrm } = await import('bun-query-builder')
configureOrm({ database })
const { appendToAuditChain, migrateAuditChains, migrateAuthTables, migrateRbacTables, migrateTraitTables } = await import('@stacksjs/database')
const { assignRole, createRole, recordSignIn } = await import('@stacksjs/auth')

try {
  const created = sqlDateTime(new Date('2030-01-01T00:00:00.000Z'))
  if (stage === 'accounts') {
    await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255), password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
    assert((await migrateAuthTables()).success)
    // An app that last migrated before security events were recorded
    // (stacksjs/stacks#3608) has no audit table at all, which is what the
    // first bundle reports.
    await db.unsafe('DROP TABLE security_events').execute()
    assert((await migrateRbacTables()).success)
    await db.insertInto('users').values({ id: 1, name: 'Ada Admin', email: 'ada@example.com', password: 'x', created_at: created } as never).execute()
    await db.updateTable('users').set({ two_factor_enabled: true } as never).where('id', '=', 1).execute()
    await createRole('admin')
    await assignRole(1, 'admin')
    await recordSignIn(1, new Date('2030-02-03T04:05:06.000Z'))
  }
  else {
    await db.insertInto('users').values({ id: 2, name: 'Grace', email: 'grace@example.com', password: 'x', created_at: created } as never).execute()
    assert((await migrateTraitTables()).success)
    assert((await migrateAuditChains()).success)
    // An API key with no expiry, as one made before a maximum lifetime applied (stacksjs/stacks#3607).
    await db.insertInto('api_keys').values({
      uuid: '00000000-0000-4000-8000-000000003607', owner_type: 'User', owner_id: '1', name: 'Made before the maximum', kind: 'secret',
      prefix: 'sk_', key_hash: 'f'.repeat(64), hint: 'sk_...ffff', expires_at: null, created_at: created, updated_at: created,
    } as never).execute()
    const { chained } = await appendToAuditChain('model_audits', {
      auditable_type: 'User', auditable_id: '2', event: 'created', old_values: null,
      new_values: JSON.stringify({ email: 'grace@example.com' }), user_id: 1, created_at: created,
    })
    assert(chained)
  }
  console.log(`seeded ${stage}`)
}
finally {
  await releaseOrm()
  await closeDatabaseConnection()
}
