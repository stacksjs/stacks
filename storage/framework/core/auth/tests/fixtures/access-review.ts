import assert from 'node:assert/strict'
import { basename, dirname } from 'node:path'

// accessReview() over a seeded set of accounts (stacksjs/stacks#3606): the
// export has to list exactly these users, with exactly these grants.
const dialect = process.env.DB_CONNECTION
assert(dialect === 'sqlite' || dialect === 'postgres' || dialect === 'mysql')
const configPath = process.env.STACKS_ACCESS_REVIEW_CONFIG
assert(configPath && basename(dirname(configPath)).startsWith('stacks-access-review-'))

const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, initializeDbConfig, ensureDatabaseConfigLoaded, closeDatabaseConnection, sqlDateTime } = await import('@stacksjs/database/runtime')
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
const { migrateRbacTables } = await import('@stacksjs/database')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { accessReview } = await import('../../src/access-review')
const { recordSignIn } = await import('../../src/last-login')
const { assignRole, createPermission, createRole, givePermission, givePermissionToRole } = await import('../../src/rbac')

const created = new Date('2030-01-01T00:00:00.000Z')
const adaSignedIn = new Date('2030-02-03T04:05:06.000Z')
const linusSignedIn = new Date('2030-02-10T11:12:13.000Z')
const formerDisabled = new Date('2030-02-20T08:00:00.000Z')

function passkey(id: string, userId: number) {
  return { id, user_id: userId, cred_public_key: 'unused', webauthn_user_id: `handle-${userId}`, counter: 0, credential_type: 'public-key',
    device_type: 'multiDevice', backup_eligible: true, backup_status: true, transports: '[]', created_at: sqlDateTime(created), last_used_at: null }
}

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255), password TEXT, created_at TIMESTAMP NULL, updated_at TIMESTAMP NULL, deleted_at TIMESTAMP NULL)').execute()
  await ensureFrameworkAuthTables()
  const rbac = await migrateRbacTables()
  assert(rbac.success, rbac.error)

  const users = [
    { id: 1, name: 'Ada Admin', email: 'ada@example.com' },
    { id: 2, name: 'Grace Editor', email: 'grace@example.com' },
    { id: 3, name: null, email: 'linus@example.com' },
    { id: 4, name: 'Gone', email: 'gone@example.com', deleted_at: sqlDateTime(created) },
    { id: 5, name: 'Former Editor', email: 'former@example.com' },
  ]
  for (const user of users)
    await db.insertInto('users').values({ ...user, password: 'never-read', created_at: sqlDateTime(created) } as never).execute()
  await db.updateTable('users').set({ two_factor_enabled: true, two_factor_secret: 'never-read' } as never).where('id', '=', 1).execute()
  // Someone who left (stacksjs/stacks#3605): listed, disabled, the role still held.
  await db.updateTable('users').set({ disabled_at: sqlDateTime(formerDisabled) } as never).where('id', '=', 5).execute()
  await db.insertInto('passkeys').values([passkey('ada-key', 1), passkey('grace-laptop', 2), passkey('grace-phone', 2)] as never).execute()

  await createRole('admin')
  await createRole('editor')
  await createRole('support', 'api')
  await createPermission('posts.publish')
  await createPermission('billing.refund')
  await givePermissionToRole('editor', 'posts.publish')
  await assignRole(1, 'support', 'api')
  await assignRole(1, 'admin')
  await assignRole(2, 'editor')
  await givePermission(2, 'billing.refund')
  await assignRole(4, 'admin')
  await assignRole(5, 'editor')

  await recordSignIn(1, adaSignedIn)
  await recordSignIn(3, linusSignedIn)

  const generatedAt = new Date('2030-03-01T00:00:00.000Z')
  const review = await accessReview({ now: generatedAt })
  assert.deepEqual(review, {
    version: 1,
    generatedAt: generatedAt.toISOString(),
    users: [
      {
        id: 1,
        email: 'ada@example.com',
        name: 'Ada Admin',
        roles: [{ name: 'admin', guard: 'web' }, { name: 'support', guard: 'api' }],
        directPermissions: [],
        mfa: { totp: true, passkeys: 1 },
        lastLoginAt: adaSignedIn.toISOString(),
        disabled: false,
        disabledAt: null,
        createdAt: created.toISOString(),
      },
      {
        id: 2,
        email: 'grace@example.com',
        name: 'Grace Editor',
        // posts.publish comes through the editor role, so it is not direct.
        roles: [{ name: 'editor', guard: 'web' }],
        directPermissions: [{ name: 'billing.refund', guard: 'web' }],
        mfa: { totp: false, passkeys: 2 },
        lastLoginAt: null,
        disabled: false,
        disabledAt: null,
        createdAt: created.toISOString(),
      },
      {
        id: 3,
        email: 'linus@example.com',
        name: null,
        roles: [],
        directPermissions: [],
        mfa: { totp: false, passkeys: 0 },
        lastLoginAt: linusSignedIn.toISOString(),
        disabled: false,
        disabledAt: null,
        createdAt: created.toISOString(),
      },
      {
        id: 5,
        email: 'former@example.com',
        name: 'Former Editor',
        roles: [{ name: 'editor', guard: 'web' }],
        directPermissions: [],
        mfa: { totp: false, passkeys: 0 },
        lastLoginAt: null,
        disabled: true,
        disabledAt: formerDisabled.toISOString(),
        createdAt: created.toISOString(),
      },
    ],
  })
  assert(!JSON.stringify(review).includes('never-read'), 'no password hash or two-factor secret is read into the review')

  console.log('access review OK')
}
finally {
  await releaseOrm()
  await closeDatabaseConnection()
}
