import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { Database } from 'bun:sqlite'

const database = process.env.DB_DATABASE_PATH
assert(database)

const checkout = resolve(import.meta.dir, '../../../../../..')
const sqlite = new Database(database)
for (const migration of [
  '0000000044-create-users-table.sql',
  '0000000101-create-roles-table.sql',
  '0000000103-create-user_roles-table.sql',
  '1789486698590-create-dashboard_setup_tokens-table.sql',
]) {
  sqlite.exec(await Bun.file(resolve(checkout, 'database/migrations', migration)).text())
}
sqlite.close()

const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
config.app.key = `base64:${Buffer.alloc(32, 9).toString('base64')}`
config.auth.adminRole = undefined
config.auth.registration = { personalTeams: false }
config.auth.emailVerification = { sendOnRegister: false }
config.auth.securityEvents = false
config.auth.mfa = { required: true }
config.compliance.profile = false

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, closeDatabaseConnection, sqlHelpers } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })

const { configureOrm, releaseOrm } = await import('bun-query-builder')
configureOrm({ database })
const { ormReady } = await import('@stacksjs/orm')
await ormReady
const { ensureUsersAuthColumns } = await import('@stacksjs/database')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { Auth } = await import('../../src/authentication')
const { mfaEnrollmentPending } = await import('../../src/mfa')
const { dashboardNeedsFirstAccount, grantDashboardAdministrator, issueDashboardSetupToken, registerDashboardAdministrator, validateDashboardSetupToken } = await import('../../src/dashboard-setup')

const scenario = process.argv[2]
try {
  await ensureFrameworkAuthTables()
  await ensureUsersAuthColumns(sqlHelpers('sqlite'))
  assert.equal(await dashboardNeedsFirstAccount(), true)

  switch (scenario) {
    case 'self-registration': {
      // Public sign-up: the sign-in page keeps its form on an empty database.
      config.dashboard = { ...config.dashboard, selfRegistration: true }
      assert.equal(await dashboardNeedsFirstAccount(), false)
      config.dashboard = { ...config.dashboard, selfRegistration: false }
      assert.equal(await dashboardNeedsFirstAccount(), true)
      break
    }
    case 'expiry': {
      const issuedAt = new Date('2026-12-01T09:00:00Z')
      const token = await issueDashboardSetupToken(issuedAt)
      const rows = await db.selectFrom('dashboard_setup_tokens').selectAll().execute()
      assert.equal(rows.length, 1)
      assert.equal(rows[0]?.token, createHash('sha256').update(token).digest('hex'))
      assert.equal(await validateDashboardSetupToken(token, new Date('2026-12-01T09:59:59Z')), undefined)
      await assert.rejects(validateDashboardSetupToken(token, new Date('2026-12-01T10:00:00Z')), /invalid, expired, or already used/)
      const replacement = await issueDashboardSetupToken(issuedAt)
      assert.notEqual(replacement, token)
      await assert.rejects(validateDashboardSetupToken(token, issuedAt), /invalid, expired, or already used/)
      await validateDashboardSetupToken(replacement, issuedAt)
      break
    }
    case 'existing-account': {
      const token = await issueDashboardSetupToken()
      await assert.rejects(grantDashboardAdministrator('absent@example.test'), /No active account/)
      await validateDashboardSetupToken(token)
      await db.insertInto('users').values({ name: 'Operator', email: 'operator@example.test', password: 'fixture' }).execute()
      assert.equal(await dashboardNeedsFirstAccount(), false)
      await grantDashboardAdministrator('OPERATOR@example.test')
      const assignments = await db.selectFrom('user_roles').selectAll().execute()
      assert.equal(assignments.length, 1)
      assert.equal(Number(assignments[0]?.user_id), 1)
      await assert.rejects(issueDashboardSetupToken(), /An administrator already exists/)
      // A fresh-looking link must still be refused when another operator is already in place.
      await assert.rejects(validateDashboardSetupToken(token), /An administrator already exists/)
      break
    }
    case 'concurrent-registration': {
      const token = await issueDashboardSetupToken()
      const password = 'fixture-operator-secret-31'
      const attempts = await Promise.allSettled([
        registerDashboardAdministrator(token, { name: 'First operator', email: 'first@example.test', password }),
        registerDashboardAdministrator(token, { name: 'Second operator', email: 'second@example.test', password }),
      ])
      const [winner] = attempts.filter(result => result.status === 'fulfilled')
      assert(winner)
      assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1)
      const user = await Auth.getUserFromToken(winner.value.token)
      assert(user)
      assert.equal(await mfaEnrollmentPending(Number(user.id)), true)
      assert.equal((await db.selectFrom('users').select('id').execute()).length, 1)
      assert.equal((await db.selectFrom('user_roles').select('user_id').execute()).length, 1)
      assert.deepEqual(await db.selectFrom('dashboard_setup_tokens').select('id').execute(), [])
      await assert.rejects(registerDashboardAdministrator(token, { name: 'Another operator', email: 'another@example.test', password }), /An administrator already exists/)
      break
    }
    default:
      throw new Error('Unknown dashboard setup scenario')
  }
  console.log(`dashboard setup ${scenario} passed`)
}
finally {
  await releaseOrm()
  await closeDatabaseConnection()
}
