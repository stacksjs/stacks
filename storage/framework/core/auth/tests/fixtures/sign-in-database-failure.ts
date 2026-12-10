/**
 * The cases for sign-in-database-failure.test.ts, run in their own process
 * against the throwaway SQLite file the test made.
 *
 * A write that fails is simulated the way a locked SQLite file fails it: a
 * trigger aborts every UPDATE and DELETE on the table with "database is
 * locked", while reads go on working. A read that fails is a view over the
 * table that raises an error on every SELECT, one that is not "no such
 * table".
 */
import assert from 'node:assert/strict'
import { setSystemTime } from 'bun:test'
import { basename, dirname } from 'node:path'

const file = process.env.STACKS_SIGN_IN_FAILURE_DB
assert(file && basename(dirname(file)).startsWith('stacks-sign-in-failure-'))
assert.equal(process.env.DB_CONNECTION, 'sqlite')
assert.equal(process.env.DB_DATABASE_PATH, file)

const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, closeDatabaseConnection, ensureDatabaseConfigLoaded, initializeDbConfig, sqlDateTime } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: {
  default: 'sqlite', connections: { sqlite: { database: file } }, queryLogging: { enabled: false },
} })

const { Auth } = await import('../../src/authentication')
const { createToken } = await import('../../src/tokens')
const { sessionCheck, sessionUser } = await import('../../src/session-auth')
const { stxPageAuthMiddleware } = await import('../../src/page-gate')
const { authCookieName } = await import('../../src/cookie')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const start = new Date('2031-03-04T08:00:00.000Z')
const auth = config.auth as unknown as Record<string, unknown>
const savedIdleTimeout = auth.idleTimeout
const savedProfile = config.compliance.profile
const failures: string[] = []

/** Pin the clock `offset` milliseconds after `start`. */
function at(offset: number): void {
  setSystemTime(new Date(start.getTime() + offset))
}

async function check(name: string, run: () => Promise<void>): Promise<void> {
  // An idle timeout makes both kinds of session record their use, and lets a
  // case go idle at 20 minutes. No compliance profile: it would also ask for
  // a second factor, which is not what these cases are about.
  config.compliance.profile = false
  auth.idleTimeout = 10 * MINUTE
  at(0)
  try {
    await run()
    console.log(`PASS ${name}`)
  }
  catch (error) {
    failures.push(`${name}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

/** What `run` resolved to, or `threw: <message>`. */
async function outcome<T>(run: () => Promise<T>): Promise<T | string> {
  try {
    return await run()
  }
  catch (error) {
    return `threw: ${error instanceof Error ? error.message : String(error)}`
  }
}

/** What `run` threw or rejected with, or undefined when it did neither. */
async function failureOf(run: () => unknown): Promise<unknown> {
  try {
    await run()
  }
  catch (error) {
    return error
  }
  return undefined
}

/** Every UPDATE and DELETE on `table` fails until the returned function runs. */
async function refuseWrites(table: string): Promise<() => Promise<void>> {
  for (const event of ['update', 'delete'])
    await db.unsafe(`CREATE TRIGGER refuse_${table}_${event} BEFORE ${event.toUpperCase()} ON ${table} BEGIN SELECT RAISE(ABORT, 'database is locked'); END`).execute()
  // The control: a write really fails, or every case below proves nothing.
  assert.match(String(await outcome(() => db.unsafe(`UPDATE ${table} SET id = id`).execute())), /threw: .*database is locked/)
  return async () => {
    for (const event of ['update', 'delete'])
      await db.unsafe(`DROP TRIGGER refuse_${table}_${event}`).execute()
  }
}

/** Every SELECT on `table` fails, and not with "no such table", until the returned function runs. */
async function refuseReads(table: string): Promise<() => Promise<void>> {
  await db.unsafe(`ALTER TABLE ${table} RENAME TO ${table}_kept`).execute()
  // The smallest integer has no absolute value: every read of the view fails.
  await db.unsafe(`CREATE VIEW ${table} AS SELECT * FROM ${table}_kept WHERE abs(-9223372036854775808) > 0`).execute()
  assert.match(String(await outcome(() => db.unsafe(`SELECT id FROM ${table}`).execute())), /threw: .*integer overflow/)
  return async () => {
    await db.unsafe(`DROP VIEW ${table}`).execute()
    await db.unsafe(`ALTER TABLE ${table}_kept RENAME TO ${table}`).execute()
  }
}

/** The page gate with its default validation, and what it did with one request. */
async function gate(kind: 'auth' | 'guest', cookies: Record<string, string>): Promise<{ status: number | null, redirects: string[], user: number | null }> {
  const redirects: string[] = []
  const request = new Request('https://app.example.invalid/profile') as Request & { _authenticatedUser?: { id: unknown } }
  const answer = await stxPageAuthMiddleware()[kind](request, {
    cookies,
    redirect: (to: string) => {
      redirects.push(to)
      return new Response(null, { status: 302, headers: { Location: to } })
    },
  })
  return { status: answer ? answer.status : null, redirects, user: request._authenticatedUser ? Number(request._authenticatedUser.id) : null }
}

async function tokenRow(token: string): Promise<{ updated_at: unknown, revoked: unknown }> {
  const { createHash } = await import('node:crypto')
  const rows = await db.unsafe('SELECT updated_at, revoked FROM oauth_access_tokens WHERE token = ?', [createHash('sha256').update(token).digest('hex')]).execute() as Array<{ updated_at: unknown, revoked: unknown }>
  return rows[0]!
}

async function sessionRow(id: string): Promise<{ last_activity: unknown } | undefined> {
  const rows = await db.unsafe('SELECT last_activity FROM sessions WHERE id = ?', [id]).execute() as Array<{ last_activity: unknown }>
  return rows[0]
}

async function newSession(id: string): Promise<void> {
  await db.insertInto('sessions').values({ id, user_id: 1, expires_at: sqlDateTime(new Date(start.getTime() + DAY)), last_activity: Math.floor(start.getTime() / 1000) }).execute()
}

const userId = (user: unknown) => user && typeof user === 'object' ? Number((user as { id: unknown }).id) : user ?? null
const cookie = authCookieName()

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT, password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await db.insertInto('users').values({ id: 1, name: 'Failure fixture', email: 'failure@example.invalid', password: 'unused' }).execute()
  await db.unsafe('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id INTEGER, expires_at TEXT, last_activity INTEGER, ip_address TEXT, user_agent TEXT, payload TEXT)').execute()
  await ensureFrameworkAuthTables()

  await check('a token whose use cannot be recorded still signs its owner in', async () => {
    const { plainTextToken: token } = await createToken(1, 'busy database', ['*'])
    const before = await tokenRow(token)
    // Five minutes on, so the lookup records the use: it does so at most once a minute.
    at(5 * MINUTE)
    const allow = await refuseWrites('oauth_access_tokens')
    try {
      assert.equal(userId(await outcome(() => Auth.getUserFromToken(token))), 1)
      assert.equal(await outcome(() => Auth.validateToken(token)), true)
      assert.deepEqual(await gate('auth', { [cookie]: token }), { status: null, redirects: [], user: 1 })
      assert.deepEqual(await tokenRow(token), before, 'the failed write changed nothing')
    }
    finally { await allow() }
  })

  await check('an idle token is refused even when its revoke cannot be written', async () => {
    const { plainTextToken: token } = await createToken(1, 'idle on a busy database', ['*'])
    at(20 * MINUTE)
    const allow = await refuseWrites('oauth_access_tokens')
    try {
      assert.equal(await outcome(() => Auth.getUserFromToken(token)), undefined)
      assert.equal(await outcome(() => Auth.validateToken(token)), false)
      // The sign-in page is told why: this is automatic logoff, not a failure.
      assert.deepEqual(await gate('auth', { [cookie]: token }), { status: 302, redirects: ['/login?signed_out=idle'], user: null })
      assert.equal(Number((await tokenRow(token)).revoked), 0, 'the revoke did not happen, and the token is refused anyway')
    }
    finally { await allow() }
  })

  await check('a token lookup that cannot read answers 503, not the sign-in page', async () => {
    const { plainTextToken: token } = await createToken(1, 'unreadable', ['*'])
    await newSession('valid-session-beside-a-token')
    const allow = await refuseReads('oauth_access_tokens')
    try {
      assert.match(String(await outcome(() => Auth.getUserFromToken(token))), /threw: .*integer overflow/)
      assert.deepEqual(await gate('auth', { [cookie]: token }), { status: 503, redirects: [], user: null })
      // The token decides: a valid session cookie beside it is not consulted.
      assert.deepEqual(await gate('auth', { [cookie]: token, session_id: 'valid-session-beside-a-token' }), { status: 503, redirects: [], user: null })
      // A guest page is public: shown when the check cannot be made.
      assert.deepEqual(await gate('guest', { [cookie]: token }), { status: null, redirects: [], user: null })
    }
    finally { await allow() }
  })

  await check('a database session whose activity cannot be recorded still signs its owner in', async () => {
    await newSession('busy-session')
    at(5 * MINUTE)
    const allow = await refuseWrites('sessions')
    try {
      assert.equal(userId(await outcome(() => sessionUser('busy-session'))), 1)
      assert.equal(await outcome(() => sessionCheck('busy-session')), true)
      assert.deepEqual(await gate('auth', { session_id: 'busy-session' }), { status: null, redirects: [], user: 1 })
      assert.equal(Number((await sessionRow('busy-session'))?.last_activity), Math.floor(start.getTime() / 1000), 'the failed write changed nothing')
    }
    finally { await allow() }
  })

  await check('an idle or expired database session is refused even when its delete cannot be written', async () => {
    await newSession('idle-session')
    await db.insertInto('sessions').values({ id: 'expired-session', user_id: 1, expires_at: sqlDateTime(new Date(start.getTime() + 5 * MINUTE)), last_activity: Math.floor(start.getTime() / 1000) }).execute()
    at(20 * MINUTE)
    const allow = await refuseWrites('sessions')
    try {
      for (const id of ['idle-session', 'expired-session']) {
        assert.equal(await outcome(() => sessionUser(id)), undefined, id)
        assert.equal(await outcome(() => sessionCheck(id)), false, id)
        assert.deepEqual(await gate('auth', { session_id: id }), { status: 302, redirects: ['/login'], user: null }, id)
        assert(await sessionRow(id), `${id}: the delete did not happen, and the session is refused anyway`)
      }
    }
    finally { await allow() }
  })

  await check('a database session lookup that cannot read answers 503, not the sign-in page', async () => {
    await newSession('unreadable-session')
    const allow = await refuseReads('sessions')
    try {
      assert.match(String(await outcome(() => sessionUser('unreadable-session'))), /threw: .*integer overflow/)
      assert.match(String(await outcome(() => sessionCheck('unreadable-session'))), /threw: .*integer overflow/)
      assert.deepEqual(await gate('auth', { session_id: 'unreadable-session' }), { status: 503, redirects: [], user: null })
      assert.deepEqual(await gate('guest', { session_id: 'unreadable-session' }), { status: null, redirects: [], user: null })
    }
    finally { await allow() }
  })

  await check('the API Auth middleware does not answer 401 when a session lookup cannot read', async () => {
    // A 401 tells the browser client the session is over, and it ends it.
    // The router answers an error without a status with a 500, which the
    // client rides out.
    const middleware = (await import('../../../../defaults/app/Middleware/Auth.ts')).default
    await newSession('api-session')
    const request = { headers: new Headers(), header: () => null, cookie: (name: string) => (name === 'session_id' ? 'api-session' : undefined) }
    assert.equal(await failureOf(() => middleware.handle(request as never)), undefined, 'the control: the session signs in while the table reads')
    const allow = await refuseReads('sessions')
    try {
      const error = await failureOf(() => middleware.handle(request as never)) as { message?: string, status?: unknown, statusCode?: unknown } | undefined
      assert(error, 'the request was let through')
      assert.equal(error.status ?? error.statusCode, undefined, `answered ${String(error.status ?? error.statusCode)}: ${error.message}`)
      assert.match(String(error.message), /integer overflow/)
    }
    finally { await allow() }
  })

  await check('without a sessions table nobody is signed in by one', async () => {
    await db.unsafe('ALTER TABLE sessions RENAME TO sessions_elsewhere').execute()
    try {
      assert.equal(await outcome(() => sessionUser('no-table-session')), undefined)
      assert.equal(await outcome(() => sessionCheck('no-table-session')), false)
      assert.deepEqual(await gate('auth', { session_id: 'no-table-session' }), { status: 302, redirects: ['/login'], user: null })
    }
    finally { await db.unsafe('ALTER TABLE sessions_elsewhere RENAME TO sessions').execute() }
  })

  assert.deepEqual(failures, [])
  console.log('sign-in database failure OK')
}
finally {
  config.compliance.profile = savedProfile
  if (savedIdleTimeout === undefined) delete auth.idleTimeout
  else auth.idleTimeout = savedIdleTimeout
  setSystemTime()
  await closeDatabaseConnection()
}
