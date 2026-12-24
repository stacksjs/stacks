import assert from 'node:assert/strict'

// The default auth routes (stacksjs/stacks#3601), visited by an account that
// must have a second factor and has none. Every route that needs a signed-in
// account refuses it, except the ones marked `auth:enrolling` or
// `auth:changing-password`. Which routes
// need a signed-in account is measured rather than read from the file: they
// are the ones the auth middleware refuses an invalid token on.
const database = process.env.DB_DATABASE_PATH
assert(database)

const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
config.app.key = 'base64:c3RhY2tzLTM2MDEtcmVxdWlyZWQtbWZhLWtleS0zMiE='
config.compliance.profile = false
config.auth.securityEvents = false

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, closeDatabaseConnection, sqlHelpers } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })
const { configureOrm, releaseOrm } = await import('bun-query-builder')
configureOrm({ database })
const { ormReady } = await import('@stacksjs/orm')
await ormReady
const { ensureUsersAuthColumns, migrateRbacTables } = await import('@stacksjs/database')
const { route } = await import('@stacksjs/router')
const { makeHash } = await import('@stacksjs/security')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { Auth } = await import('../../src/authentication')

/** The routes an account that has to enroll still reaches: enrolling, who it is, its password, signing out. */
const ENROLLING = [
  'GET /generate-registration-options',
  'POST /verify-registration',
  'POST /generate-two-factor-secret',
  'POST /enable-two-factor',
  'GET /two-factor',
  'GET /me',
  'PUT /me/password',
  'POST /logout',
  'POST /logout-all',
  'POST /auth/passkeys/registration/options',
  'POST /auth/passkeys/registration',
  'GET /api/auth/impersonation/status',
  'POST /api/auth/impersonation/stop',
].sort()

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255), password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await ensureFrameworkAuthTables()
  await ensureUsersAuthColumns(sqlHelpers('sqlite'))
  assert((await migrateRbacTables()).success)
  await db.insertInto('users').values({ id: 1, name: 'Ada', email: 'ada@example.com', password: await makeHash('correct-horse-battery') } as never).execute()

  await import('../../../../defaults/routes/auth')
  const routes = (route.routes as Array<{ method: string, path: string }>)
    .filter(entry => ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(entry.method))
    .map(entry => ({ key: `${entry.method} ${entry.path}`, method: entry.method, url: `https://app.example${entry.path.replace(/\{[^}]+\}/g, '1')}` }))
  assert(routes.length > 40, `only ${routes.length} routes registered`)

  async function visit(method: string, url: string, authorization: string): Promise<{ status: number, text: string }> {
    const response = await route.handleRequest(new Request(url, {
      method,
      headers: { 'authorization': authorization, 'accept': 'application/json', 'content-type': 'application/json' },
      ...(method === 'GET' ? {} : { body: '{}' }),
    }))
    return { status: response.status, text: await response.text() }
  }

  config.auth.mfa = { required: true }
  const signedIn: string[] = []
  const refused: string[] = []
  for (const entry of routes) {
    // The auth middleware's answer to a token that is not one.
    const stranger = await visit(entry.method, entry.url, 'Bearer not-a-token')
    if (stranger.status === 401 && stranger.text.includes('Invalid or expired token'))
      signedIn.push(entry.key)
    // A fresh token each time: some of these routes sign out.
    const token = (await Auth.loginUsingId(1))!.token
    const pending = await visit(entry.method, entry.url, `Bearer ${token}`)
    if (pending.status === 403 && pending.text.includes('"mfaEnrollmentRequired":true'))
      refused.push(entry.key)
  }

  // Only a route that needs a signed-in account refuses for a missing factor.
  assert.deepEqual(refused.filter(key => !signedIn.includes(key)), [])
  // And every one of those refuses, but the enrollment routes.
  assert.deepEqual(signedIn.filter(key => !refused.includes(key)).sort(), ENROLLING)
  assert(refused.length > 20, `only ${refused.length} routes refused`)
  console.log(`PASS ${refused.length} of ${signedIn.length} signed-in routes refuse, the ${ENROLLING.length} enrollment routes do not`)
}
finally {
  await releaseOrm()
  await closeDatabaseConnection()
}
