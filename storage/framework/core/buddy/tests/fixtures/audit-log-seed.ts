import assert from 'node:assert/strict'

// Seeds the SQLite file the `buddy audit-log:*` commands read in audit-log.test.ts:
// a model_audits chain of four rows, two from 2020 for audit-log:prune to remove
// and two from 2030 for audit-log:export --from to pick out.
const database = process.env.DB_DATABASE_PATH
assert(database)

const { closeDatabaseConnection, db, ensureDatabaseConfigLoaded, initializeDbConfig, sqlDateTime } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })
const { appendToAuditChain, migrateAuditChains, modelAuditsTableSql, sqlHelpers } = await import('@stacksjs/database')

try {
  await db.unsafe(modelAuditsTableSql(sqlHelpers('sqlite'))).execute()
  const migrated = await migrateAuditChains()
  assert(migrated.success, migrated.error)

  for (const [n, at] of [[1, '2020-03-01'], [2, '2020-03-02'], [3, '2030-04-10'], [4, '2030-04-20']] as const) {
    const written = await appendToAuditChain('model_audits', {
      auditable_type: 'Order', auditable_id: String(n), event: 'updated', old_values: JSON.stringify({ total: n }), new_values: JSON.stringify({ total: n + 1 }),
      user_id: 7, created_at: sqlDateTime(new Date(`${at}T00:00:00.000Z`)),
    })
    assert.deepEqual(written, { chained: true })
  }
  console.log('seeded')
}
finally {
  await closeDatabaseConnection()
}
