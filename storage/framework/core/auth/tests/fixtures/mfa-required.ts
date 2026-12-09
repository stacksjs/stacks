import assert from 'node:assert/strict'

// Required MFA (stacksjs/stacks#3601). With `auth.mfa.required`, a signed-in
// account that must have a second factor and has none reaches only the routes
// marked `auth:enrolling` until it has one: enrollment, the account itself and
// signing out. A passkey counts as a second factor. Without the setting, and
// without a compliance profile, nothing changes.
const database = process.env.DB_DATABASE_PATH
assert(database)

// Set sections through `config` once the project's config has loaded, or the
// load replaces them. The fixture loads no .env, so it brings an app key.
const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
config.app.key = 'base64:c3RhY2tzLTM2MDEtcmVxdWlyZWQtbWZhLWtleS0zMiE='
config.compliance.profile = false
config.auth.securityEvents = false
config.auth.mfa = undefined

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, closeDatabaseConnection, sqlHelpers } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })
const { configureOrm, releaseOrm } = await import('bun-query-builder')
configureOrm({ database })
const { ormReady } = await import('@stacksjs/orm')
await ormReady
const { ensureUsersAuthColumns, migrateRbacTables } = await import('@stacksjs/database')
const { createStacksRouter } = await import('@stacksjs/router')
const { makeHash } = await import('@stacksjs/security')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { Auth } = await import('../../src/authentication')
const { authCookieName } = await import('../../src/cookie')
const { assignRole, createRole } = await import('../../src/rbac')
const { sealTwoFactorSecret } = await import('../../src/two-factor')

const PASSWORD = 'correct-horse-battery'
const ADA = 1 // no second factor
const GRACE = 2 // an authenticator app
const LIN = 3 // a passkey, and nothing else
const ROOT = 4 // the admin role, and no second factor
const OPS = 5 // the admin role under another guard, and no second factor
const NAMES: Record<number, string> = { [ADA]: 'ada', [GRACE]: 'grace', [LIN]: 'lin', [ROOT]: 'root', [OPS]: 'ops' }
const email = (id: number): string => `${NAMES[id]}@example.com`

async function body(response: Response): Promise<Record<string, any>> {
  return await response.clone().json().catch(() => ({})) as Record<string, any>
}

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255), password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await ensureFrameworkAuthTables()
  await ensureUsersAuthColumns(sqlHelpers('sqlite'))
  assert((await migrateRbacTables()).success)
  const hash = await makeHash(PASSWORD)
  for (const id of [ADA, GRACE, LIN, ROOT, OPS])
    await db.insertInto('users').values({ id, name: NAMES[id], email: email(id), password: hash } as never).execute()
  await db.updateTable('users').set({ two_factor_enabled: true, two_factor_secret: await sealTwoFactorSecret('JBSWY3DPEHPK3PXP') } as never).where('id', '=', GRACE).execute()
  await db.insertInto('passkeys').values({ id: 'lin-laptop', cred_public_key: 'fixture', user_id: LIN, webauthn_user_id: 'lin', counter: 0 } as never).execute()
  await createRole('admin')
  await assignRole(ROOT, 'admin')
  await createRole('admin', 'api')
  await assignRole(OPS, 'admin', 'api')

  const token: Record<number, string> = {}
  for (const id of [ADA, GRACE, LIN, ROOT, OPS])
    token[id] = (await Auth.loginUsingId(id))!.token

  const router = createStacksRouter({ autoDiscoverRoutes: false })
  router.get('/fixture/account', () => Response.json({ ok: true })).middleware('auth')
  router.get('/fixture/enroll', () => Response.json({ ok: true })).middleware('auth:enrolling')
  const visit = async (path: string, headers: Record<string, string>): Promise<{ status: number, body: Record<string, any> }> => {
    const response = await router.handleRequest(new Request(`https://app.example${path}`, { headers }))
    return { status: response.status, body: await body(response) }
  }
  const bearer = (id: number) => ({ authorization: `Bearer ${token[id]}` })
  const cookie = (id: number) => ({ cookie: `${authCookieName()}=${token[id]}` })
  const statuses = async (path: string, ids: number[]): Promise<Record<string, number>> =>
    Object.fromEntries(await Promise.all(ids.map(async id => [NAMES[id], (await visit(path, bearer(id))).status])))

  // ── Without a requirement nothing changes ─────────────────────────────
  // The control: every account reaches the route, so a refusal below is the
  // requirement's doing and not a broken token.
  assert.deepEqual(await statuses('/fixture/account', [ADA, GRACE, LIN, ROOT, OPS]), { ada: 200, grace: 200, lin: 200, root: 200, ops: 200 })

  // ── Required for everyone ─────────────────────────────────────────────
  config.auth.mfa = { required: true }
  const refused = await visit('/fixture/account', bearer(ADA))
  assert.equal(refused.status, 403, JSON.stringify(refused.body))
  assert.deepEqual(refused.body.details, { mfaEnrollmentRequired: true, enroll: '/two-factor/setup' })
  // By cookie as by bearer token.
  assert.equal((await visit('/fixture/account', cookie(ADA))).status, 403)
  // Enrollment is the way out, so it stays open.
  assert.equal((await visit('/fixture/enroll', bearer(ADA))).status, 200)
  assert.equal((await visit('/fixture/enroll', cookie(ADA))).status, 200)
  // An authenticator app counts, and so does a passkey.
  assert.deepEqual(await statuses('/fixture/account', [ADA, GRACE, LIN, ROOT, OPS]), { ada: 403, grace: 200, lin: 200, root: 403, ops: 403 })
  // An account that is signed out is still signed out on an enrollment route.
  assert.equal((await visit('/fixture/enroll', {})).status, 401)

  // ── Required by role ──────────────────────────────────────────────────
  config.auth.mfa = { required: { roles: ['admin'] } }
  // Outside the roles nothing changes; inside them, whatever the guard.
  assert.deepEqual(await statuses('/fixture/account', [ADA, GRACE, LIN, ROOT, OPS]), { ada: 200, grace: 200, lin: 200, root: 403, ops: 403 })
  assert.deepEqual(await statuses('/fixture/enroll', [ROOT, OPS]), { root: 200, ops: 200 })

  // ── The compliance profile turns it on, and an explicit setting wins ──
  config.auth.mfa = undefined
  config.compliance.profile = 'soc2'
  assert.deepEqual(await statuses('/fixture/account', [ADA, GRACE]), { ada: 403, grace: 200 })
  config.auth.mfa = { required: false }
  assert.deepEqual(await statuses('/fixture/account', [ADA, ROOT]), { ada: 200, root: 200 })
  config.compliance.profile = false
  config.auth.mfa = undefined
  assert.equal((await visit('/fixture/account', bearer(ADA))).status, 200)
  console.log('PASS refused everywhere but enrollment')

  // ── What the module answers ───────────────────────────────────────────
  const { MFA_ENROLLMENT_PATH, MfaEnrollmentRequiredError, mfaEnrollmentPending, mfaRequirement, mfaStatuses, secondFactors } = await import('../../src/mfa')
  assert.equal(MFA_ENROLLMENT_PATH, '/two-factor/setup')
  assert.deepEqual(await secondFactors(ADA), { totp: false, passkeys: 0 })
  assert.deepEqual(await secondFactors(GRACE), { totp: true, passkeys: 0 })
  assert.deepEqual(await secondFactors(LIN), { totp: false, passkeys: 1 })
  assert.equal(mfaRequirement(), false)
  assert.equal(await mfaEnrollmentPending({ id: ADA }), false)
  config.auth.mfa = { required: true }
  assert.equal(mfaRequirement(), true)
  assert.equal(await mfaEnrollmentPending({ id: ADA }), true)
  assert.equal(await mfaEnrollmentPending({ id: LIN }), false)
  // A page of accounts at once, as the dashboard's list of users asks.
  config.auth.mfa = { required: { roles: ['admin'] } }
  assert.deepEqual(Object.fromEntries(await mfaStatuses([ADA, GRACE, LIN, ROOT, String(OPS), 999, ADA])), {
    1: { totp: false, passkeys: 0, required: false },
    2: { totp: true, passkeys: 0, required: false },
    3: { totp: false, passkeys: 1, required: false },
    4: { totp: false, passkeys: 0, required: true },
    5: { totp: false, passkeys: 0, required: true },
    999: { totp: false, passkeys: 0, required: false },
  })
  config.auth.mfa = { required: true }
  assert.equal((await mfaStatuses([{ id: ADA }])).get('1')?.required, true)
  assert.equal((await mfaStatuses([])).size, 0)
  // A misspelt requirement fails loudly rather than requiring nothing.
  for (const required of ['yes', 1, { roles: 'admin' }, { roles: [1] }, { role: ['admin'] }]) {
    config.auth.mfa = { required: required as never }
    assert.throws(() => mfaRequirement(), /auth\.mfa\.required/, JSON.stringify(required))
  }

  // ── The library middleware and the optional user agree ───────────────
  config.auth.mfa = { required: true }
  const { authMiddleware, optionalRequestUser } = await import('../../src/middleware')
  const library = (id: number, params?: Record<string, string>) => ({ headers: new Headers(bearer(id)), ...(params ? { _middlewareParams: params } : {}) })
  await assert.rejects(authMiddleware(library(ADA)), (error: unknown) => error instanceof MfaEnrollmentRequiredError && error.status === 403)
  await authMiddleware(library(ADA, { auth: 'enrolling' }))
  await authMiddleware(library(LIN))
  // On a public route a signed-in account that has to enroll is nobody.
  assert.equal(await optionalRequestUser(library(ADA)), undefined)
  assert.equal(Number((await optionalRequestUser(library(GRACE)))?.id), GRACE)

  // ── Pages send the account to enrollment ──────────────────────────────
  const { stxPageAuthMiddleware } = await import('../../src/page-gate')
  const gate = stxPageAuthMiddleware()
  const page = async (pathname: string, id: number): Promise<string | null> => {
    const answer = await gate.auth(new Request(`https://app.example${pathname}`), {
      cookies: { [authCookieName()]: token[id]! },
      redirect: (to: string) => new Response(null, { status: 302, headers: { location: to } }),
    })
    return answer ? answer.headers.get('location') : null
  }
  assert.equal(await page('/settings', ADA), '/two-factor/setup')
  assert.equal(await page('/two-factor/setup', ADA), null)
  assert.equal(await page('/two-factor/setup/', ADA), null)
  assert.equal(await page('/settings', GRACE), null)
  config.auth.mfa = undefined
  assert.equal(await page('/settings', ADA), null)
  console.log('PASS the module, the library middleware and the page gate')

  console.log('required MFA OK')
}
finally {
  await releaseOrm()
  await closeDatabaseConnection()
}
