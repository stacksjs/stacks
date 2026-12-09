import assert from 'node:assert/strict'

// A disabled account (stacksjs/stacks#3605). Disabling it ends everything it
// holds in one transaction: sessions, tokens and their refresh tokens,
// remember-me tokens, sign-in links, pending resets and the API keys it owns.
// While it is disabled no sign-in path lets it in, and a credential minted for
// it anyway is refused where it is used. Enabling it lets it sign in again.
const database = process.env.DB_DATABASE_PATH
assert(database)

// Set sections through `config` once the project's config has loaded, or the
// load replaces them. The fixture loads no .env, so it brings an app key.
const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
config.app.key = 'base64:c3RhY2tzLTM2MDUtZGlzYWJsZWQtYWNjb3VudHMta2V5IQ=='
config.auth.magicLink = { ...config.auth.magicLink, enabled: true }

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, closeDatabaseConnection, parseSqlDateTime, sqlDateTime, sqlHelpers } = await import('@stacksjs/database/runtime')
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
const { DisabledAtMissingError, disableUser, enableUser } = await import('../../src/disabled-accounts')
const { isUserDisabled } = await import('../../src/credential-user')
const { withVerifiedPassword } = await import('../../src/credential-version')
const { sessionLogin, sessionUser, sessionCheck } = await import('../../src/session-auth')
const { startBrowserSession } = await import('../../src/browser-session-store')
const { createClient, createToken, findToken, refreshToken } = await import('../../src/tokens')
const { createRememberToken, getDefaultRememberTokenStore, verifyRememberCookie } = await import('../../src/remember-me')
const { sendMagicLink } = await import('../../src/magic-link')
const { passwordResets } = await import('../../src/password/reset')
const { clearApiKeyCache, createApiKey, verifyApiKeyValue } = await import('../../src/api-keys')
const { SECURITY_EVENTS, securityEventsSettled } = await import('../../src/security-events')
const MagicLinkConsumeAction = (await import('../../../../defaults/app/Actions/Auth/MagicLinkConsumeAction')).default

type Heard = [string, Record<string, unknown>]
const heard: Heard[] = []
for (const event of SECURITY_EVENTS)
  listen(event, ((payload: Record<string, unknown>) => { heard.push([event, payload]) }) as never)

/** What was announced since the last call. */
function announced(): Heard[] {
  return heard.splice(0)
}

const EMAIL = 'ada@example.com'
const PASSWORD = 'correct-horse-battery'
const refused = (reason: string, email: string | null = EMAIL): Heard => ['user:login-failed', { id: 1, email, reason }]

function request(headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/', { headers: { 'user-agent': 'Fixture/1.0', ...headers } })
}

async function count(sql: string): Promise<number> {
  const rows = await db.unsafe(sql).execute() as Array<{ n: number }>
  return Number(rows[0]?.n ?? 0)
}

/** A sign-in link for the account, planted as if one had been sent. */
async function plantMagicLink(raw: string): Promise<void> {
  const { createHash } = await import('node:crypto')
  await db.insertInto('magic_link_tokens').values({
    email: EMAIL,
    user_id: 1,
    token: createHash('sha256').update(raw).digest('hex'),
    expires_at: sqlDateTime(new Date(Date.now() + 15 * 60_000)),
    created_at: sqlDateTime(),
    updated_at: sqlDateTime(),
  } as never).execute()
}

async function consumeMagicLink(raw: string): Promise<Response> {
  const req = new Request('http://localhost/auth/magic-link/consume', { method: 'POST' }) as any
  req.get = (key: string) => key === 'token' ? raw : undefined
  req.all = () => ({ token: raw })
  return await MagicLinkConsumeAction.handle(req) as Response
}

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255), password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await db.unsafe('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, ip_address TEXT, user_agent TEXT, payload TEXT, last_activity INTEGER, expires_at TIMESTAMP)').execute()
  await db.unsafe('CREATE TABLE magic_link_tokens (id INTEGER PRIMARY KEY, email VARCHAR(255), user_id INTEGER, token VARCHAR(64) UNIQUE, expires_at TIMESTAMP, consumed_at TIMESTAMP, redirect_to TEXT, site_id INTEGER, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await db.unsafe('CREATE TABLE email_suppressions (id INTEGER PRIMARY KEY, email VARCHAR(255) NOT NULL, type VARCHAR(50) NOT NULL, reason TEXT, created_at TIMESTAMP, updated_at TIMESTAMP, UNIQUE (email, type))').execute()
  await ensureFrameworkAuthTables()
  await ensureUsersAuthColumns(sqlHelpers('sqlite'))
  assert((await migrateAuditChains()).success)
  await db.insertInto('users').values({ id: 1, name: 'Ada', email: EMAIL, password: await makeHash(PASSWORD) } as never).execute()
  await db.insertInto('users').values({ id: 2, name: 'Grace', email: 'grace@example.com', password: await makeHash(PASSWORD) } as never).execute()
  config.auth.securityEvents = true
  // Mail goes to the log, never a mail service.
  assert.equal(config.email.default, 'log')
  const client = await createClient({ name: 'Fixture client', redirect: 'http://localhost/callback', passwordClient: true })
  const passwordGrant = () => Auth.requestUserTokenWithClient({ email: EMAIL, password: PASSWORD }, Number(client.client.id), String(client.plainTextSecret))

  // ── What the account holds before it is disabled ─────────────────────
  const pair = await Auth.login({ email: EMAIL, password: PASSWORD })
  assert(pair?.refreshToken)
  const session = await runWithRequest(request() as never, () => sessionLogin(EMAIL, PASSWORD))
  const signIn = await Auth.loginUsingId(1)
  assert(signIn)
  const browser = await startBrowserSession(signIn.token)
  assert(browser)
  const remembered = await createRememberToken(1)
  const userKey = await createApiKey({ owner: { type: 'User', id: 1 }, name: 'ci' })
  const teamKey = await createApiKey({ owner: { type: 'Team', id: 7 }, name: 'team ci' })
  const otherKey = await createApiKey({ owner: { type: 'User', id: 2 }, name: 'grace ci' })
  await sendMagicLink(EMAIL)
  assert.equal(await passwordResets(EMAIL).sendEmail(), true)
  assert(await sessionCheck(session.sessionId))
  assert.equal(await isUserDisabled(1), false)
  announced()

  // ── Disabling ends all of it, at once ─────────────────────────────────
  const disabled = await disableUser(1)
  assert(disabled)
  assert.equal(disabled.changed, true)
  assert.equal(disabled.revokedApiKeys, 1)
  assert(disabled.disabledAt instanceof Date)
  assert.equal(await isUserDisabled(1), true)
  assert.equal(await isUserDisabled(2), false)
  // The account changed, so it was updated, at the moment it was disabled.
  const stamps = async (id: number) => (await db.unsafe(`SELECT disabled_at, updated_at FROM users WHERE id = ${id}`).execute() as Array<{ disabled_at: string | null, updated_at: string | null }>)[0]!
  const disabledStamps = await stamps(1)
  assert.equal(disabledStamps.updated_at, disabledStamps.disabled_at)
  assert.equal(parseSqlDateTime(disabledStamps.disabled_at)?.getTime(), disabled.disabledAt.getTime())
  assert.deepEqual(await stamps(2), { disabled_at: null, updated_at: null })
  assert.deepEqual(announced(), [
    ['user:disabled', { id: 1 }],
    ['api-key:revoked', { keyId: userKey.key.id, name: 'ci', owner: { type: 'User', id: '1' } }],
  ])

  assert.equal(await Auth.validateToken(pair.token), false)
  assert.equal(await Auth.getUserFromToken(pair.token), undefined)
  assert.equal(await findToken(pair.token), null)
  await assert.rejects(refreshToken(pair.refreshToken), { status: 401 })
  assert.equal(await sessionUser(session.sessionId), undefined)
  assert.equal(await sessionCheck(session.sessionId), false)
  assert.equal(await sessionUser(browser.sessionId), undefined)
  assert.equal((await verifyRememberCookie(remembered.value, getDefaultRememberTokenStore())).valid, false)
  assert.equal((await verifyApiKeyValue(userKey.plaintext)).ok, false)
  // A key the account does not own is not its to lose.
  assert.equal((await verifyApiKeyValue(teamKey.plaintext)).ok, true)
  assert.equal((await verifyApiKeyValue(otherKey.plaintext)).ok, true)
  assert.equal(await count(`SELECT COUNT(*) AS n FROM magic_link_tokens WHERE user_id = 1 AND consumed_at IS NULL`), 0)
  assert.equal(await count(`SELECT COUNT(*) AS n FROM password_resets WHERE email = '${EMAIL}'`), 0)

  // Disabling it again changes nothing and says nothing.
  const again = await disableUser(1)
  assert.equal(again?.changed, false)
  assert.deepEqual(announced(), [])
  assert.equal(await disableUser(999), null, 'there is no account 999')

  // ── No way back in ────────────────────────────────────────────────────
  // The right password is refused like a wrong one, and recorded as what it is.
  assert.equal(await Auth.login({ email: EMAIL, password: PASSWORD }), null)
  assert.deepEqual(announced(), [refused('disabled')])
  assert.equal(await Auth.login({ email: EMAIL, password: 'wrong' }), null)
  assert.deepEqual(announced(), [refused('invalid-credentials')])
  assert.equal(await Auth.attempt({ email: EMAIL, password: PASSWORD }), false)
  assert.deepEqual(announced(), [refused('disabled')])
  assert.equal(await Auth.validate({ email: EMAIL, password: PASSWORD }), false)
  announced()

  // The token paths: the password grant, and a sign-in by id, which is how
  // magic links, passkeys, the second factor and social sign-in end.
  assert.equal(await passwordGrant(), null)
  assert.deepEqual(announced(), [refused('disabled')])
  assert.equal(await Auth.loginUsingId(1), null)
  assert.deepEqual(announced(), [refused('disabled', null)])
  assert.equal(await Auth.loginUsingId(1, { recordSignIn: false }), null)
  assert.deepEqual(announced(), [], 'someone acting as the user is not the user signing in')
  assert.equal(await Auth.onceUsingId(1), false)

  await runWithRequest(request() as never, async () => {
    await assert.rejects(sessionLogin(EMAIL, PASSWORD), { status: 401 })
  })
  assert.deepEqual(announced(), [refused('disabled')])

  await runWithRequest(request() as never, async () => {
    Auth.shouldUse('web')
    try {
      assert.equal(await Auth.attempt({ email: EMAIL, password: PASSWORD }), false)
      assert.deepEqual(announced(), [refused('disabled')])
      assert.equal(await Auth.loginUsingId(1), null)
      assert.deepEqual(announced(), [refused('disabled', null)])
      assert.equal(await Auth.onceUsingId(1), false)
    }
    finally {
      Auth.shouldUse('api')
    }
  })

  // No sign-in link and no reset link go to a disabled account.
  await sendMagicLink(EMAIL)
  assert.equal(await count(`SELECT COUNT(*) AS n FROM magic_link_tokens WHERE user_id = 1 AND consumed_at IS NULL`), 0)
  assert.equal(await passwordResets(EMAIL).sendEmail(), false)
  assert.equal(await count(`SELECT COUNT(*) AS n FROM password_resets WHERE email = '${EMAIL}'`), 0)

  // A link that reached it anyway signs nobody in.
  await plantMagicLink('planted-link-for-a-disabled-account-0001')
  const consumed = await consumeMagicLink('planted-link-for-a-disabled-account-0001')
  assert.equal(consumed.status, 401)
  assert.deepEqual(announced(), [refused('disabled', null)])

  // A credential minted for it anyway is refused where it is used.
  const byHand = await createToken(1, 'by hand', ['*'])
  assert.equal(await Auth.validateToken(byHand.plainTextToken), false)
  assert.equal(await Auth.getUserFromToken(byHand.plainTextToken), undefined)
  assert.equal(await findToken(byHand.plainTextToken), null)
  assert.equal(await startBrowserSession(byHand.plainTextToken), null)
  await assert.rejects(refreshToken(byHand.refreshToken!), { status: 401 })
  const rememberedLater = await createRememberToken(1)
  await runWithRequest(request({ cookie: rememberedLater.cookie }) as never, async () => {
    assert.equal(await Auth.user(), undefined)
  })
  // A session row written while the disable ran ends at its first use, and
  // is deleted: enabling the account does not bring it back.
  await db.insertInto('sessions').values({ id: 'raced-session-for-a-disabled-account', user_id: 1, payload: '{}', last_activity: Math.floor(Date.now() / 1000), expires_at: sqlDateTime(new Date(Date.now() + 3_600_000)) } as never).execute()
  assert.equal(await sessionUser('raced-session-for-a-disabled-account'), undefined)
  assert.equal(await count(`SELECT COUNT(*) AS n FROM sessions WHERE id = 'raced-session-for-a-disabled-account'`), 0)
  await db.insertInto('sessions').values({ id: 'raced-session-checked', user_id: 1, payload: '{}', last_activity: Math.floor(Date.now() / 1000), expires_at: sqlDateTime(new Date(Date.now() + 3_600_000)) } as never).execute()
  assert.equal(await sessionCheck('raced-session-checked'), false)
  assert.equal(await count(`SELECT COUNT(*) AS n FROM sessions WHERE id = 'raced-session-checked'`), 0)

  // No key is made for it, and one that ends up its own anyway is refused.
  await assert.rejects(createApiKey({ owner: { type: 'User', id: 1 }, name: 'while disabled' }), /User 1 is disabled/)
  const moved = await createApiKey({ owner: { type: 'User', id: 2 }, name: 'moved' })
  await db.unsafe(`UPDATE api_keys SET owner_id = '1' WHERE id = ${moved.key.id}`).execute()
  clearApiKeyCache()
  const movedCheck = await verifyApiKeyValue(moved.plaintext)
  assert.equal(movedCheck.ok, false)
  assert.equal(movedCheck.ok ? null : movedCheck.reason, 'revoked')

  // A password sign-in already past its password check when the account was
  // disabled issues nothing: the credential is minted under the account's lock.
  const stored = await db.unsafe('SELECT password FROM users WHERE id = 1').execute() as Array<{ password: string }>
  let issued = false
  assert.equal(await withVerifiedPassword(1, stored[0]!.password, async () => { issued = true }), null)
  assert.equal(issued, false)
  announced()

  // ── Enabling lets it sign in again ────────────────────────────────────
  const enabled = await enableUser(1)
  assert.equal(enabled?.changed, true)
  const enabledStamps = await stamps(1)
  assert.equal(enabledStamps.disabled_at, null)
  assert(parseSqlDateTime(enabledStamps.updated_at)!.getTime() >= parseSqlDateTime(disabledStamps.updated_at)!.getTime(), 'enabling updates the account too')
  assert.deepEqual(announced(), [['user:enabled', { id: 1 }]])
  assert.equal(await isUserDisabled(1), false)
  const back = await Auth.login({ email: EMAIL, password: PASSWORD })
  assert(back)
  assert(await Auth.validateToken(back.token))
  assert.deepEqual(announced(), [['user:logged-in', { id: 1, email: EMAIL }]])
  const backSession = await runWithRequest(request() as never, () => sessionLogin(EMAIL, PASSWORD))
  assert(await sessionCheck(backSession.sessionId))
  // What disabling ended stays ended.
  assert.equal(await Auth.validateToken(pair.token), false)
  assert.equal((await verifyApiKeyValue(userKey.plaintext)).ok, false)
  assert.equal((await enableUser(1))?.changed, false, 'an enabled account is enabled once')
  assert.equal(await enableUser(999), null)
  announced()

  // ── All or nothing ────────────────────────────────────────────────────
  // A step that fails rolls the whole of it back: the account stays enabled
  // and keeps what it held.
  const keptKey = await createApiKey({ owner: { type: 'User', id: 1 }, name: 'kept' })
  announced()
  await db.unsafe(`CREATE TRIGGER refuse_key_revocation BEFORE UPDATE ON api_keys BEGIN SELECT RAISE(ABORT, 'fixture refuses key revocation'); END`).execute()
  await assert.rejects(disableUser(1), /fixture refuses key revocation/)
  await db.unsafe('DROP TRIGGER refuse_key_revocation').execute()
  assert.equal(await isUserDisabled(1), false)
  assert(await Auth.validateToken(back.token))
  assert(await sessionCheck(backSession.sessionId))
  assert.equal((await verifyApiKeyValue(keptKey.plaintext)).ok, true)
  assert.deepEqual(announced(), [], 'nothing that rolled back is announced')

  // Before `buddy migrate` has added the column there is nothing to disable
  // with, and it says so rather than pretending.
  await db.unsafe('ALTER TABLE users RENAME COLUMN disabled_at TO disabled_at_hidden').execute()
  await assert.rejects(disableUser(1), (error: unknown) => error instanceof DisabledAtMissingError && /Run `buddy migrate`/.test(error.message))
  await assert.rejects(enableUser(1), DisabledAtMissingError)
  assert.equal(await isUserDisabled(1), false)
  assert(await Auth.login({ email: EMAIL, password: PASSWORD }), 'a schema without the column has no disabled accounts')
  await db.unsafe('ALTER TABLE users RENAME COLUMN disabled_at_hidden TO disabled_at').execute()
  announced()

  // ── Recorded, as a chain ──────────────────────────────────────────────
  await securityEventsSettled()
  const rows = await db.unsafe(`SELECT event, user_id FROM security_events WHERE event IN ('user:disabled', 'user:enabled') ORDER BY chain_seq`).execute() as Array<{ event: string, user_id: string }>
  assert.deepEqual(rows.map(row => [row.event, String(row.user_id)]), [['user:disabled', '1'], ['user:enabled', '1']])
  const refusals = await count(`SELECT COUNT(*) AS n FROM security_events WHERE event = 'user:login-failed' AND details LIKE '%"reason":"disabled"%'`)
  assert.equal(refusals, 9)
  const report = await verifyAuditChain('security_events')
  assert.equal(report.status, 'ok')

  console.log('disabled accounts OK')
}
finally {
  // A failed check can leave a record half written; close after it.
  await securityEventsSettled()
  await releaseOrm()
  await closeDatabaseConnection()
}
