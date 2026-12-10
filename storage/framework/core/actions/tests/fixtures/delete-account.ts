import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { Database } from 'bun:sqlite'

const project = process.cwd()
const file = join(project, 'fixture.sqlite')
assert.equal(process.env.DB_DATABASE_PATH, file)
const defaults = resolve(import.meta.dir, '../../../../defaults')
const migrations = resolve(defaults, '../../../database/migrations')
await mkdir(join(project, 'app/Middleware'), { recursive: true })
await mkdir(join(project, 'config'))
await mkdir(join(project, 'storage/framework'), { recursive: true })
await symlink(defaults, join(project, 'storage/framework/defaults'), 'junction')
await writeFile(join(project, 'package.json'), '{"name":"delete-account-fixture"}')
await writeFile(join(project, 'app/Middleware/Auth.ts'), `export { default } from ${JSON.stringify(join(defaults, 'app/Middleware/Auth.ts'))}\n`)
await writeFile(join(project, 'config/auth.ts'), 'export default { securityEvents: false, mfa: { required: false } }\n')
process.env.APP_KEY = 'fixture-delete-account-key-unique-characters'

const sql = new Database(file)
for (const migration of [
  '0000000044-create-users-table.sql',
  '0000000101-create-roles-table.sql',
  '0000000103-create-user_roles-table.sql',
  '0000000165-add-avatar-to-users.sql',
  '1789486698558-create-gdpr_requests-table.sql',
]) sql.exec(await Bun.file(join(migrations, migration)).text())
sql.exec(`
  CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE team_members (id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id), user_id INTEGER NOT NULL REFERENCES users(id), role TEXT NOT NULL, status TEXT NOT NULL);
  CREATE TABLE subscriptions (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), provider_status TEXT NOT NULL);
  INSERT INTO teams VALUES (1, 'Shared team');
`)

const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
const { closeDatabaseConnection, db, ensureDatabaseConfigLoaded, initializeDbConfig, sqlHelpers } = await import('@stacksjs/database/runtime')
const { ensureUsersAuthColumns } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: file } }, queryLogging: { enabled: false } } })
const { configureOrm, releaseOrm } = await import('@stacksjs/query-builder')
configureOrm({ database: file })
const { ensureFrameworkAuthTables } = await import('../../../auth/tests/helpers/auth-schema')
await ensureFrameworkAuthTables()
await ensureUsersAuthColumns(sqlHelpers('sqlite'))
const { assignRole, authCookieName, createRole, createToken, enableTwoFactor, findToken, generateTOTP, generateTwoFactorRecoveryCodes, generateTwoFactorSecret, getTwoFactorState, getUserRoles, REMEMBER_COOKIE_NAME, startBrowserSession } = await import('@stacksjs/auth')
const { HttpError } = await import('@stacksjs/error-handling')
const { listen } = await import('@stacksjs/events')
const { route: router } = await import('@stacksjs/router')
const { default: DeleteAccount } = await import('../../../../defaults/app/Actions/Auth/DeleteAccountAction')
const password = 'test account confirmation only'
const hash = await Bun.password.hash(password)
const insert = sql.query('INSERT INTO users (id, name, email, password) VALUES (?, ?, ?, ?)')
insert.run(1, 'Erased Account', 'eraseme@example.test', hash)
insert.run(2, 'Unrelated Account', 'unrelated@example.test', hash)
insert.run(3, 'Passwordless Account', 'passwordless@example.test', '')
sql.run("INSERT INTO team_members VALUES (1, 1, 1, 'owner', 'active'), (2, 1, 2, 'member', 'active')")
await createRole('admin')
await assignRole(1, 'admin')

const deleted: number[] = []
listen('user:deleted', (user: { id: number }) => { deleted.push(user.id) })
router.delete('/api/me', DeleteAccount).middleware('auth')
router.get('/api/account-test-session', () => ({ ok: true })).middleware('auth')
const server = await router.serve({ port: 0, hostname: '127.0.0.1' })
const base = `http://127.0.0.1:${server.port}`
const token = await createToken(1, 'erasure-request', ['*'])
const otherToken = await createToken(1, 'another-device', ['*'])
const scopedToken = await createToken(1, 'scoped', ['data:read'])
const secondAccount = await createToken(2, 'unrelated', ['*'])
const signInToken = await createToken(1, 'browser-sign-in', ['*'])
const session = await startBrowserSession(signInToken.plainTextToken)
assert(session)

async function erase(body: Record<string, unknown>, credential?: string) {
  const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json' })
  if (credential) headers.set('Authorization', `Bearer ${credential}`)
  const response = await fetch(`${base}/api/me`, { method: 'DELETE', headers, body: JSON.stringify(body) })
  return { response, body: await response.json() as { message?: string, deleted?: boolean } }
}

const readUser = (id: number) => sql.query<{ name: string, email: string, password: string | null, disabled_at: string | null }, [number]>('SELECT name, email, password, disabled_at FROM users WHERE id = ?').get(id)
const countAudit = () => sql.query('SELECT COUNT(*) AS count FROM gdpr_requests').get() as { count: number }

try {
  assert.equal((await erase({ password })).response.status, 401)
  assert.equal((await erase({ password }, scopedToken.plainTextToken)).response.status, 403)
  const queryProof = await fetch(`${base}/api/me?password=${encodeURIComponent(password)}`, {
    method: 'DELETE', headers: { Authorization: `Bearer ${token.plainTextToken}`, 'Content-Type': 'application/json' }, body: '{}',
  })
  assert.equal(queryProof.status, 403)
  const wrong = await erase({ password: 'wrong' }, token.plainTextToken)
  assert.equal(wrong.response.status, 403, JSON.stringify(wrong.body))
  assert.match(wrong.body.message!, /current password/)
  const team = await erase({ password }, token.plainTextToken)
  assert.equal(team.response.status, 409, JSON.stringify(team.body))
  assert.match(team.body.message!, /Transfer ownership/)
  sql.run("UPDATE team_members SET role='owner' WHERE user_id=2")
  sql.run("INSERT INTO subscriptions VALUES (1, 1, 'past_due')")
  const subscription = await erase({ password }, token.plainTextToken)
  assert.equal(subscription.response.status, 409, JSON.stringify(subscription.body))
  assert.match(subscription.body.message!, /Cancel your subscription/)
  sql.run("UPDATE subscriptions SET provider_status='canceled'")

  config.auth.beforeUserDelete = async (id) => {
    assert.equal(id, 1)
    await db.updateTable('users').set({ name: 'Changed by hook' }).where('id', '=', id).execute()
    throw new HttpError(409, 'Finish the application checklist.')
  }
  const hook = await erase({ password }, token.plainTextToken)
  assert.equal(hook.response.status, 409, JSON.stringify(hook.body))
  assert.match(hook.body.message!, /application checklist/)
  assert.equal(readUser(1)?.name, 'Erased Account')
  assert.equal(countAudit().count, 0)
  config.auth.beforeUserDelete = undefined

  sql.run("CREATE TRIGGER reject_erasure BEFORE INSERT ON gdpr_requests BEGIN SELECT RAISE(ABORT, 'erasure audit unavailable'); END")
  const unavailable = await erase({ password }, token.plainTextToken)
  assert.equal(unavailable.response.status, 500)
  assert.equal(readUser(1)?.disabled_at, null)
  assert(await findToken(otherToken.plainTextToken))
  assert.equal((await getUserRoles(1)).length, 1)
  assert.equal(countAudit().count, 0)
  sql.run('DROP TRIGGER reject_erasure')

  const closed = await erase({ password, user_id: 2 }, token.plainTextToken)
  assert.equal(closed.response.status, 200, JSON.stringify(closed.body))
  assert.deepEqual(closed.body, { deleted: true })
  const cookies = closed.response.headers.getSetCookie()
  for (const name of [authCookieName(), 'session_id', REMEMBER_COOKIE_NAME, 'active_team']) {
    assert(cookies.some(cookie => cookie.startsWith(`${name}=;`) && /Max-Age=0/i.test(cookie)), JSON.stringify(cookies))
  }
  assert.notEqual(readUser(1)?.email, 'eraseme@example.test')
  assert.notEqual(readUser(1)?.name, 'Erased Account')
  assert.notEqual(readUser(1)?.password, hash)
  assert(readUser(1)?.disabled_at)
  assert.equal((await getUserRoles(1)).length, 0)
  assert.equal(readUser(2)?.email, 'unrelated@example.test')
  assert.equal(await findToken(token.plainTextToken), null)
  assert.equal(await findToken(otherToken.plainTextToken), null)
  assert(await findToken(secondAccount.plainTextToken))
  assert.equal((await fetch(`${base}/api/account-test-session`, { headers: { Cookie: `session_id=${session.sessionId}` } })).status, 401)
  assert.deepEqual(sql.query('SELECT type, subject_id, actor FROM gdpr_requests').all(), [{ type: 'erasure', subject_id: 1, actor: 'api:user:1' }])

  const passlessToken = await createToken(3, 'passless', ['*'])
  assert.equal((await erase({}, passlessToken.plainTextToken)).response.status, 403)
  const secret = generateTwoFactorSecret()
  assert(await enableTwoFactor(3, secret, await generateTOTP({ secret })))
  assert((await getTwoFactorState(3)).enabled)
  const [proof] = await generateTwoFactorRecoveryCodes(3)
  const { createClient } = await import('../../../../api/client')
  const passless = await createClient({ baseUrl: base, token: passlessToken.plainTextToken }).deleteMe({ body: { code: proof } })
  assert.equal(passless.status, 200)
  assert(passless.ok)
  assert.deepEqual(passless.data, { deleted: true })
  assert.equal((await getTwoFactorState(3)).enabled, false)
  assert.deepEqual(deleted, [1, 3])
  console.log('account erasure HTTP OK')
}
finally {
  server.stop(true)
  sql.close()
  await closeDatabaseConnection()
  releaseOrm()
}
