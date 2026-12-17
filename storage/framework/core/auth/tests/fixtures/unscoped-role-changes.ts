import assert from 'node:assert/strict'
import { closeDatabaseConnection, db, ensureDatabaseConfigLoaded, initializeDbConfig } from '@stacksjs/database/runtime'
import { createBqbRbacStore } from '../../src/rbac-store-bqb'

const database = process.env.DB_DATABASE_PATH
assert(database)
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })

try {
  await db.unsafe('CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER, scope_key TEXT)').execute()
  await db.unsafe(`INSERT INTO user_roles VALUES
    (1, 1, NULL), (1, 1, ''), (1, 1, 'team:7'), (1, 2, NULL), (2, 1, NULL)`).execute()
  const store = createBqbRbacStore()
  const assignments = async () => (await db.selectFrom('user_roles')
    .select(['user_id', 'role_id', 'scope_key']).orderBy('user_id').orderBy('role_id').execute())
    .map(row => [row.user_id, row.role_id, row.scope_key])

  await store.removeRoleFromUser(1, 1)
  assert.deepEqual(await assignments(), [[1, 1, 'team:7'], [1, 2, null], [2, 1, null]])
  await store.syncUserRoles(1, [3, 3])
  assert.deepEqual(await assignments(), [[1, 1, 'team:7'], [1, 3, ''], [2, 1, null]])
  await db.unsafe('INSERT INTO user_roles VALUES (1, 4, NULL)').execute()
  await store.removeAllRolesFromUser(1)
  assert.deepEqual(await assignments(), [[1, 1, 'team:7'], [2, 1, null]])
}
finally {
  await closeDatabaseConnection()
}
