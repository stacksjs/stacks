import assert from 'node:assert/strict'

// Each auth path announces its security event once (stacksjs/stacks#3608):
// sign-in on every guard, refused sign-ins, sign-out, a password reset, the
// second factor, role and permission changes, and API keys. Then the recorder
// has written every one of them, as a chain.
const database = process.env.DB_DATABASE_PATH
assert(database)

// Set sections through `config` once the project's config has loaded, or the
// load replaces them. Two-factor secrets are sealed with the app key, and the
// fixture loads no .env, so it brings a synthetic one.
const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
config.app.key = 'base64:c3RhY2tzLTM2MDgtc2VjdXJpdHktZXZlbnRzLWtleSE='

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, closeDatabaseConnection, sqlDateTime, sqlHelpers } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })
const { configureOrm, releaseOrm } = await import('bun-query-builder')
configureOrm({ database })
const { ormReady } = await import('@stacksjs/orm')
await ormReady
const { ensureUsersAuthColumns, migrateAuditChains, verifyAuditChain } = await import('@stacksjs/database')
const { listen } = await import('@stacksjs/events')
const { runWithRequest } = await import('@stacksjs/router')
const { makeHash } = await import('@stacksjs/security')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { Auth } = await import('../../src/authentication')
const { signedIn } = await import('../../src/last-login')
const { sessionLogin } = await import('../../src/session-auth')
const { createClient } = await import('../../src/tokens')
const { RateLimiter } = await import('../../src/rate-limiter')
const { generateTwoFactorSecret, generateTwoFactorToken } = await import('../../src/authenticator')
const { createTwoFactorChallenge, enableTwoFactor, verifyTwoFactorLoginCode, withTwoFactorChallenge } = await import('../../src/two-factor')
const { generateTwoFactorRecoveryCodes, verifyTwoFactorRecoveryCode } = await import('../../src/two-factor-recovery-codes')
const { passwordResets } = await import('../../src/password/reset')
const rbac = await import('../../src/rbac')
const { createBqbRbacStore } = await import('../../src/rbac-store-bqb')
const { createApiKey, revokeApiKey, rotateApiKey } = await import('../../src/api-keys')
const { SECURITY_EVENTS, securityEventsSettled } = await import('../../src/security-events')

type Heard = [string, Record<string, unknown>]
const heard: Heard[] = []
for (const event of SECURITY_EVENTS)
  listen(event, ((payload: Record<string, unknown>) => { heard.push([event, payload]) }) as never)
let total = 0

/** What the path announced since the last call. */
function announced(): Heard[] {
  total += heard.length
  return heard.splice(0)
}

const EMAIL = 'ada@example.com'
const PASSWORD = 'correct-horse-battery'

/** Lock a key out, the way repeated failures do, without announcing anything. */
async function lockOut(key: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++)
    await RateLimiter.recordFailedAttempt(key)
}

function request(headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/', { headers: { 'user-agent': 'Fixture/1.0', ...headers } })
}

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255), password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await db.unsafe('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, ip_address TEXT, user_agent TEXT, payload TEXT, last_activity INTEGER, expires_at TIMESTAMP)').execute()
  await ensureFrameworkAuthTables()
  await ensureUsersAuthColumns(sqlHelpers('sqlite'))
  assert((await migrateAuditChains()).success)
  await db.insertInto('users').values({ id: 1, name: 'Ada', email: EMAIL, password: await makeHash(PASSWORD) } as never).execute()
  config.auth.securityEvents = true

  // ── Signing in, on the API guard ──────────────────────────────────────
  assert(await Auth.login({ email: EMAIL, password: PASSWORD }))
  assert.deepEqual(announced(), [['user:logged-in', { id: 1, email: EMAIL }]])

  assert.equal(await Auth.login({ email: EMAIL, password: 'wrong' }), null)
  assert.deepEqual(announced(), [['user:login-failed', { id: 1, email: EMAIL, reason: 'invalid-credentials' }]])

  assert.equal(await Auth.login({ email: 'Nobody@Example.com', password: PASSWORD }), null)
  assert.deepEqual(announced(), [['user:login-failed', { id: null, email: 'nobody@example.com', reason: 'invalid-credentials' }]])

  // Locked out, the right password is refused too, and says why.
  await lockOut(EMAIL)
  assert.equal(await Auth.login({ email: EMAIL, password: PASSWORD }), null)
  assert.deepEqual(announced(), [['user:login-failed', { id: 1, email: EMAIL, reason: 'locked' }]])
  await RateLimiter.resetAttempts(EMAIL)

  assert(await Auth.loginUsingId(1))
  assert.deepEqual(announced(), [['user:logged-in', { id: 1, email: EMAIL }]])

  // Someone acting as the user is not the user signing in.
  assert(await Auth.loginUsingId(1, { recordSignIn: false }))
  assert.deepEqual(announced(), [])

  // The legacy password exchange for an OAuth client.
  const client = await createClient({ name: 'Fixture client', redirect: 'http://localhost/callback', passwordClient: true })
  assert(await Auth.requestUserTokenWithClient({ email: EMAIL, password: PASSWORD }, Number(client.client.id), String(client.plainTextSecret)))
  assert.deepEqual(announced(), [['user:logged-in', { id: 1, email: EMAIL }]])

  // Registration and the other sign-in actions end in signedIn().
  await signedIn({ id: 1, email: EMAIL })
  assert.deepEqual(announced(), [['user:logged-in', { id: 1, email: EMAIL }]])

  // ── A database session ────────────────────────────────────────────────
  await runWithRequest(request() as never, async () => {
    await sessionLogin(EMAIL, PASSWORD)
  })
  assert.deepEqual(announced(), [['user:logged-in', { id: 1, email: EMAIL }]])

  await assert.rejects(sessionLogin(EMAIL, 'wrong'), { status: 401 })
  assert.deepEqual(announced(), [['user:login-failed', { id: 1, email: EMAIL, reason: 'invalid-credentials' }]])

  await lockOut(EMAIL)
  await assert.rejects(sessionLogin(EMAIL, PASSWORD), { status: 429 })
  assert.deepEqual(announced(), [['user:login-failed', { id: 1, email: EMAIL, reason: 'locked' }]])
  await RateLimiter.resetAttempts(EMAIL)

  // ── Signing out ───────────────────────────────────────────────────────
  const issued = await Auth.loginUsingId(1)
  assert(issued)
  announced()
  await runWithRequest(request({ authorization: `Bearer ${issued.token}` }) as never, async () => {
    await Auth.logout()
  })
  assert.deepEqual(announced(), [['user:logged-out', { id: 1 }]])

  // With no credential there is nobody to sign out.
  await runWithRequest(request() as never, async () => {
    await Auth.logout()
  })
  assert.deepEqual(announced(), [])

  // ── The web guard ─────────────────────────────────────────────────────
  await runWithRequest(request() as never, async () => {
    Auth.shouldUse('web')
    try {
      assert(await Auth.loginUsingId(1))
      assert.deepEqual(announced(), [['user:logged-in', { id: 1, email: EMAIL }]])
      assert(await Auth.loginUsingId(1, { recordSignIn: false }))
      assert.deepEqual(announced(), [])
      await Auth.logout()
      assert.deepEqual(announced(), [['user:logged-out', { id: 1 }]])
      // Its credential check is the API guard's, refusals included.
      assert.equal(await Auth.login({ email: EMAIL, password: 'wrong' }), null)
      assert.deepEqual(announced(), [['user:login-failed', { id: 1, email: EMAIL, reason: 'invalid-credentials' }]])
    }
    finally {
      Auth.shouldUse('api')
    }
  })

  // ── The second factor ─────────────────────────────────────────────────
  const secret = generateTwoFactorSecret()
  assert.equal(await enableTwoFactor(1, secret, await generateTwoFactorToken(secret)), true)
  announced()
  const right = await generateTwoFactorToken(secret)
  const wrong = right === '000000' ? '111111' : '000000'

  assert.equal(await verifyTwoFactorLoginCode(1, wrong), false)
  assert.deepEqual(announced(), [['user:login-failed', { id: 1, email: null, reason: 'invalid-two-factor-code' }]])

  const [recovery] = await generateTwoFactorRecoveryCodes(1)
  assert(recovery)
  assert.equal(await verifyTwoFactorRecoveryCode(1, 'f'.repeat(32)), false)
  assert.deepEqual(announced(), [['user:login-failed', { id: 1, email: null, reason: 'invalid-two-factor-code' }]])

  await lockOut('2fa:1')
  await assert.rejects(verifyTwoFactorLoginCode(1, right), { status: 429 })
  assert.deepEqual(announced(), [['user:login-failed', { id: 1, email: null, reason: 'locked' }]])
  await assert.rejects(verifyTwoFactorRecoveryCode(1, recovery), { status: 429 })
  assert.deepEqual(announced(), [['user:login-failed', { id: 1, email: null, reason: 'locked' }]])

  // The challenge completes in a savepoint that rolls back when the code is
  // refused. The refusal is still announced, once its transaction is done.
  const challenge = await createTwoFactorChallenge(1)
  await assert.rejects(withTwoFactorChallenge(challenge, userId => verifyTwoFactorLoginCode(userId, right)), { status: 429 })
  assert.deepEqual(announced(), [['user:login-failed', { id: 1, email: null, reason: 'locked' }]])
  await RateLimiter.resetAttempts('2fa:1')

  // ── A password reset ──────────────────────────────────────────────────
  // Its notification goes to the log, never a mail service. A reset also
  // revokes magic links and checks the address against suppressions.
  assert.equal(config.email.default, 'log')
  await db.unsafe('CREATE TABLE magic_link_tokens (id INTEGER PRIMARY KEY, email VARCHAR(255), user_id INTEGER, token VARCHAR(64) UNIQUE, expires_at TIMESTAMP, consumed_at TIMESTAMP, redirect_to TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await db.unsafe('CREATE TABLE email_suppressions (id INTEGER PRIMARY KEY, email VARCHAR(255) NOT NULL, type VARCHAR(50) NOT NULL, reason TEXT, created_at TIMESTAMP, updated_at TIMESTAMP, UNIQUE (email, type))').execute()
  const resetToken = 'a'.repeat(64)
  await db.insertInto('password_resets').values({ email: EMAIL, token: await makeHash(resetToken), created_at: sqlDateTime() } as never).execute()
  assert.deepEqual(await passwordResets(EMAIL).resetPassword(resetToken, 'a-brand-new-password'), { success: true })
  assert.deepEqual(announced(), [['user:password-reset', { id: 1, email: EMAIL }]])

  // ── Roles and permissions ─────────────────────────────────────────────
  await db.unsafe('CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT NOT NULL, guard_name TEXT NOT NULL, description TEXT, created_at DATETIME, updated_at DATETIME)').execute()
  await db.unsafe('CREATE TABLE permissions (id INTEGER PRIMARY KEY, name TEXT NOT NULL, guard_name TEXT NOT NULL, description TEXT, created_at DATETIME, updated_at DATETIME)').execute()
  await db.unsafe('CREATE TABLE user_roles (user_id INTEGER NOT NULL, role_id INTEGER NOT NULL, scope_key VARCHAR(255) NOT NULL DEFAULT \'\', created_at DATETIME, PRIMARY KEY (user_id, role_id, scope_key))').execute()
  await db.unsafe('CREATE TABLE user_permissions (user_id INTEGER NOT NULL, permission_id INTEGER NOT NULL, created_at DATETIME, PRIMARY KEY (user_id, permission_id))').execute()
  await db.unsafe('CREATE TABLE role_permissions (role_id INTEGER NOT NULL, permission_id INTEGER NOT NULL, created_at DATETIME, PRIMARY KEY (role_id, permission_id))').execute()
  rbac.setRbacStore(createBqbRbacStore())
  await rbac.createRole('editor')
  await rbac.createRole('admin')
  await rbac.createPermission('posts.edit')
  await rbac.createPermission('posts.delete')
  assert.deepEqual(announced(), [])

  const role = (event: string, name: string, extra: Record<string, unknown> = {}): Heard => [event, { id: 1, role: name, guard: 'web', ...extra }]
  const permission = (event: string, name: string): Heard => [event, { id: 1, permission: name, guard: 'web' }]
  const rolePermission = (event: string, name: string): Heard => [event, { role: 'admin', permission: name, guard: 'web' }]

  await rbac.assignRole(1, 'editor')
  assert.deepEqual(announced(), [role('user:role-assigned', 'editor')])
  await rbac.assignRole(1, 'editor')
  assert.deepEqual(announced(), [], 'a role already held is not assigned again')
  await rbac.assignRole(1, 'editor', { teamId: 7 })
  assert.deepEqual(announced(), [role('user:role-assigned', 'editor', { scope: 'team:7' })])
  await rbac.removeRole(1, 'editor', { teamId: 7 })
  assert.deepEqual(announced(), [role('user:role-removed', 'editor', { scope: 'team:7' })])
  await rbac.removeRole(1, 'editor')
  assert.deepEqual(announced(), [role('user:role-removed', 'editor')])
  await rbac.removeRole(1, 'editor')
  assert.deepEqual(announced(), [], 'a role not held is not removed')

  await rbac.syncRoles(1, ['editor', 'admin'])
  assert.deepEqual(announced(), [role('user:role-assigned', 'editor'), role('user:role-assigned', 'admin')])
  await rbac.syncRoles(1, ['admin'])
  assert.deepEqual(announced(), [role('user:role-removed', 'editor')])
  await rbac.removeAllRoles(1)
  assert.deepEqual(announced(), [role('user:role-removed', 'admin')])

  await rbac.givePermission(1, 'posts.delete')
  assert.deepEqual(announced(), [permission('user:permission-granted', 'posts.delete')])
  await rbac.givePermission(1, 'posts.delete')
  assert.deepEqual(announced(), [])
  await rbac.revokePermission(1, 'posts.delete')
  assert.deepEqual(announced(), [permission('user:permission-revoked', 'posts.delete')])
  await rbac.revokePermission(1, 'posts.delete')
  assert.deepEqual(announced(), [])
  await rbac.syncPermissions(1, ['posts.edit', 'posts.delete'])
  assert.deepEqual(announced(), [permission('user:permission-granted', 'posts.edit'), permission('user:permission-granted', 'posts.delete')])
  await rbac.syncPermissions(1, ['posts.edit'])
  assert.deepEqual(announced(), [permission('user:permission-revoked', 'posts.delete')])
  await rbac.revokeAllPermissions(1)
  assert.deepEqual(announced(), [permission('user:permission-revoked', 'posts.edit')])

  await rbac.givePermissionToRole('admin', 'posts.delete')
  assert.deepEqual(announced(), [rolePermission('role:permission-granted', 'posts.delete')])
  await rbac.givePermissionToRole('admin', 'posts.delete')
  assert.deepEqual(announced(), [])
  await rbac.revokePermissionFromRole('admin', 'posts.delete')
  assert.deepEqual(announced(), [rolePermission('role:permission-revoked', 'posts.delete')])
  await rbac.revokePermissionFromRole('admin', 'posts.delete')
  assert.deepEqual(announced(), [])
  await rbac.syncRolePermissions('admin', ['posts.edit', 'posts.edit'])
  assert.deepEqual(announced(), [rolePermission('role:permission-granted', 'posts.edit')])
  await rbac.syncRolePermissions('admin', [])
  assert.deepEqual(announced(), [rolePermission('role:permission-revoked', 'posts.edit')])

  // A store with no scoped queries keeps scoped roles in memory: the same rule.
  rbac.setRbacStore({ ...createBqbRbacStore(), getScopedUserRoles: undefined, assignScopedRoleToUser: undefined, removeScopedRoleFromUser: undefined, removeAllScopedRolesFromUser: undefined })
  for (let round = 0; round < 2; round++) {
    await rbac.assignRole(1, 'admin', { teamId: 9 })
    assert.deepEqual(announced(), round === 0 ? [role('user:role-assigned', 'admin', { scope: 'team:9' })] : [], 'an in-memory scoped role is assigned once')
  }
  for (let round = 0; round < 2; round++) {
    await rbac.removeRole(1, 'admin', { teamId: 9 })
    assert.deepEqual(announced(), round === 0 ? [role('user:role-removed', 'admin', { scope: 'team:9' })] : [], 'an in-memory scoped role is removed once')
  }
  rbac.setRbacStore(createBqbRbacStore())

  // ── API keys ──────────────────────────────────────────────────────────
  const owner = { type: 'User', id: 1 }
  const first = await createApiKey({ owner, name: 'ci' })
  assert.deepEqual(announced(), [['api-key:created', { keyId: first.key.id, name: 'ci', owner }]])
  assert.equal(await revokeApiKey(first.key.id), true)
  assert.deepEqual(announced(), [['api-key:revoked', { keyId: first.key.id, name: 'ci', owner: { type: 'User', id: '1' } }]])
  assert.equal(await revokeApiKey(first.key.id), true)
  assert.deepEqual(announced(), [], 'a key already revoked is not revoked again')

  // Rotating replaces the key: the new one is created and the old one revoked,
  // once the rotation commits. With an overlap the old key is not revoked.
  const second = await createApiKey({ owner, name: 'deploys' })
  announced()
  const rotated = await rotateApiKey(second.key.id)
  assert.deepEqual(announced(), [
    ['api-key:created', { keyId: rotated.key.id, name: 'deploys', owner: { type: 'User', id: '1' } }],
    ['api-key:revoked', { keyId: second.key.id, name: 'deploys', owner: { type: 'User', id: '1' } }],
  ])
  const overlapped = await rotateApiKey(rotated.key.id, { overlapSeconds: 60 })
  assert.deepEqual(announced(), [['api-key:created', { keyId: overlapped.key.id, name: 'deploys', owner: { type: 'User', id: '1' } }]])

  // ── Every one of them was recorded, as a chain ────────────────────────
  await securityEventsSettled()
  const rows = await db.unsafe('SELECT event FROM security_events ORDER BY chain_seq').execute() as Array<{ event: string }>
  assert.equal(rows.length, total)
  const report = await verifyAuditChain('security_events')
  assert.deepEqual([report.status, report.checked], ['ok', total])

  console.log(`security event paths OK (${total} events)`)
}
finally {
  // A failed check can leave a record half written; close after it.
  await securityEventsSettled()
  await releaseOrm()
  await closeDatabaseConnection()
}
