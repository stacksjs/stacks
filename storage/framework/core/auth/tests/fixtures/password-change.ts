import assert from 'node:assert/strict'

// Required password change. An account marked by `requirePasswordChange()`
// still signs in with the password it was given, and until it chose its own
// reaches only the routes marked `auth:changing-password`. Changing or
// resetting the password lifts it, and keeping the old one does not.
const database = process.env.DB_DATABASE_PATH
assert(database)

const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
config.app.key = 'base64:c3RhY2tzLTM2MDEtcmVxdWlyZWQtbWZhLWtleS0zMiE='
config.compliance.profile = false
config.auth.securityEvents = false
config.auth.mfa = undefined

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, closeDatabaseConnection, sqlDateTime, sqlHelpers } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })
const { configureOrm, releaseOrm } = await import('bun-query-builder')
configureOrm({ database })
const { ormReady } = await import('@stacksjs/orm')
await ormReady
const { ensureUsersAuthColumns, migrateRbacTables } = await import('@stacksjs/database')
const { createStacksRouter, route } = await import('@stacksjs/router')
const { makeHash } = await import('@stacksjs/security')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { Auth } = await import('../../src/authentication')
const { authCookieName } = await import('../../src/cookie')
const { changePassword, passwordResets } = await import('../../src/password/reset')
const { PASSWORD_CHANGE_PATH, PasswordChangeRequiredError, passwordChangePending, requirePasswordChange } = await import('../../src/password-change')
const LoginAction = (await import('../../../../defaults/app/Actions/Auth/LoginAction')).default

const GIVEN = 'given-by-an-operator'
const OWN = 'chosen-by-its-holder'
const ADA = 1 // must choose a new password
const LIN = 2 // need not
const email = (id: number): string => `${id === ADA ? 'ada' : 'lin'}@example.com`

async function body(response: Response): Promise<Record<string, any>> {
  return await response.clone().json().catch(() => ({})) as Record<string, any>
}

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255), password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  for (const id of [ADA, LIN])
    await db.insertInto('users').values({ id, name: 'Fixture', email: email(id), password: await makeHash(GIVEN) } as never).execute()

  // ── Before `buddy migrate` ────────────────────────────────────────────
  // Nobody is held up by a column that is not there, and marking says so.
  assert.equal(await passwordChangePending(ADA), false)
  await assert.rejects(requirePasswordChange(ADA), /buddy migrate/)

  await ensureFrameworkAuthTables()
  await ensureUsersAuthColumns(sqlHelpers('sqlite'))
  assert((await migrateRbacTables()).success)

  const token: Record<number, string> = {}
  for (const id of [ADA, LIN])
    token[id] = (await Auth.loginUsingId(id))!.token
  const bearer = (id: number) => ({ authorization: `Bearer ${token[id]}` })

  const router = createStacksRouter({ autoDiscoverRoutes: false })
  router.get('/fixture/account', () => Response.json({ ok: true })).middleware('auth')
  router.get('/fixture/enroll', () => Response.json({ ok: true })).middleware('auth:enrolling')
  router.get('/fixture/change', () => Response.json({ ok: true })).middleware('auth:changing-password')
  const visit = async (path: string, headers: Record<string, string>) => {
    const response = await router.handleRequest(new Request(`https://app.example${path}`, { headers }))
    return { status: response.status, body: await body(response) }
  }
  // The control: a refusal below is the mark's doing and not a broken token.
  assert.equal((await visit('/fixture/account', bearer(ADA))).status, 200)

  // ── Held at the change ────────────────────────────────────────────────
  assert.equal(await requirePasswordChange(ADA), true)
  assert.equal(await requirePasswordChange(ADA), true, 'marking twice is no error')
  assert.equal(await requirePasswordChange(999), false)
  assert.equal(await passwordChangePending({ id: ADA }), true)
  assert.equal(await passwordChangePending(LIN), false)

  const refused = await visit('/fixture/account', bearer(ADA))
  assert.equal(refused.status, 403, JSON.stringify(refused.body))
  assert.deepEqual(refused.body.details, { passwordChangeRequired: true, change: PASSWORD_CHANGE_PATH })
  assert.equal((await visit('/fixture/account', { cookie: `${authCookieName()}=${token[ADA]}` })).status, 403)
  // Enrolling a factor comes after the password, not instead of it.
  assert.equal((await visit('/fixture/enroll', bearer(ADA))).status, 403)
  assert.equal((await visit('/fixture/change', bearer(ADA))).status, 200)
  assert.equal((await visit('/fixture/change', {})).status, 401)
  assert.equal((await visit('/fixture/account', bearer(LIN))).status, 200)

  // Both due: the password route is open, and a second factor is still owed after.
  config.auth.mfa = { required: true }
  assert.equal((await visit('/fixture/change', bearer(ADA))).status, 200)
  assert.deepEqual((await visit('/fixture/account', bearer(ADA))).body.details, { passwordChangeRequired: true, change: PASSWORD_CHANGE_PATH })
  assert.equal((await visit('/fixture/change', bearer(LIN))).status, 200)
  config.auth.mfa = undefined

  const { authMiddleware, optionalRequestUser } = await import('../../src/middleware')
  const library = (id: number, params?: Record<string, string>) => ({ headers: new Headers(bearer(id)), ...(params ? { _middlewareParams: params } : {}) })
  await assert.rejects(authMiddleware(library(ADA)), (error: unknown) => error instanceof PasswordChangeRequiredError && error.status === 403)
  await authMiddleware(library(ADA, { auth: 'changing-password' }))
  assert.equal(await optionalRequestUser(library(ADA)), undefined)
  assert.equal(Number((await optionalRequestUser(library(LIN)))?.id), LIN)

  const { stxPageAuthMiddleware } = await import('../../src/page-gate')
  const page = async (pathname: string, id: number, options = {}): Promise<string | null> => {
    const answer = await stxPageAuthMiddleware(options).auth(new Request(`https://app.example${pathname}`), {
      cookies: { [authCookieName()]: token[id]! },
      redirect: (to: string) => new Response(null, { status: 302, headers: { location: to } }),
    })
    return answer ? answer.headers.get('location') : null
  }
  assert.equal(await page('/settings', ADA), '/password/change')
  assert.equal(await page('/two-factor/setup', ADA), '/password/change')
  assert.equal(await page('/password/change', ADA), null)
  assert.equal(await page('/password/change/', ADA), null)
  assert.equal(await page('/settings', ADA, { changePasswordAt: '/new-password' }), '/new-password')
  assert.equal(await page('/settings', LIN), null)
  console.log('PASS held at the change')

  // ── Signing in ────────────────────────────────────────────────────────
  const signIn = async (id: number, password: string) => {
    const values: Record<string, unknown> = { email: email(id), password }
    const response = await LoginAction.handle({ get: (key: string) => values[key], all: () => values, headers: new Headers() } as never) as Response
    return { status: response.status, body: await body(response) }
  }
  const signedIn = await signIn(ADA, GIVEN)
  assert.equal(signedIn.status, 200)
  assert.equal(signedIn.body.password_change_required, true)
  assert.equal('password_change_required' in (await signIn(LIN, GIVEN)).body, false)
  // Said only to someone who knew the password.
  assert.equal((await signIn(ADA, 'not-the-password')).body.password_change_required, undefined)

  // ── Changing it, through the default routes ───────────────────────────
  await import('../../../../defaults/routes/auth')
  const change = async (current: string, next: string) => {
    const response = await route.handleRequest(new Request('https://app.example/me/password', {
      method: 'PUT',
      headers: { ...bearer(ADA), 'accept': 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ current_password: current, password: next, password_confirmation: next }),
    }))
    return { status: response.status, body: await body(response) }
  }
  assert.equal((await change(GIVEN, GIVEN)).status, 422)
  assert.equal((await change('not-the-password', OWN)).status, 422)
  // The library refuses the old password too, for an app with an action of its own.
  const kept = await changePassword(ADA, GIVEN, GIVEN, { notify: false })
  assert.deepEqual([kept.success, !kept.success && kept.reason], [false, 'invalid-new-password'])
  assert.equal(await passwordChangePending(ADA), true)

  const changed = await change(GIVEN, OWN)
  assert.equal(changed.status, 200, JSON.stringify(changed.body))
  assert.equal(await passwordChangePending(ADA), false)
  // The session that changed it goes on; the password it was given is dead.
  assert.equal((await visit('/fixture/account', bearer(ADA))).status, 200)
  assert.equal((await signIn(ADA, GIVEN)).status, 401)
  assert.equal('password_change_required' in (await signIn(ADA, OWN)).body, false)
  console.log('PASS changing lifts it')

  // ── A reset link lifts it as well ─────────────────────────────────────
  await requirePasswordChange(ADA)
  await db.insertInto('password_resets').values({ email: email(ADA), token: await makeHash('fixture-reset', { algorithm: 'bcrypt' }), expires_at: sqlDateTime(new Date(Date.now() + 600_000)), created_at: sqlDateTime() } as never).execute()
  const same = await passwordResets(email(ADA)).resetPassword('fixture-reset', OWN)
  assert.equal(same.success, false)
  assert.equal(same.rule, 'reused')
  assert.equal(await passwordChangePending(ADA), true)
  assert.equal((await passwordResets(email(ADA)).resetPassword('fixture-reset', 'another-one-entirely')).success, true)
  assert.equal(await passwordChangePending(ADA), false)
  console.log('PASS a reset lifts it')
}
finally {
  await releaseOrm()
  await closeDatabaseConnection()
}
