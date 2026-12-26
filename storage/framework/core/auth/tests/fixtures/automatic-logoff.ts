/**
 * The cases for automatic-logoff.test.ts (stacksjs/stacks#3602), run in their
 * own process against the throwaway SQLite file the test made.
 */
import assert from 'node:assert/strict'
import { setSystemTime } from 'bun:test'
import { createHash } from 'node:crypto'
import { basename, dirname } from 'node:path'

const file = process.env.STACKS_AUTOMATIC_LOGOFF_DB
assert(file && basename(dirname(file)).startsWith('stacks-automatic-logoff-'))
assert.equal(process.env.DB_CONNECTION, 'sqlite')
assert.equal(process.env.DB_DATABASE_PATH, file)

const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, closeDatabaseConnection, ensureDatabaseConfigLoaded, initializeDbConfig, parseSqlDateTime, sqlDateTime } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: {
  default: 'sqlite', connections: { sqlite: { database: file } }, queryLogging: { enabled: false },
} })

const { Auth } = await import('../../src/authentication')
const { createToken, refreshToken, revokeToken, sessionEndOf, validateRefreshToken } = await import('../../src/tokens')
const { idleTimeoutMs, rememberMeAllowed, SessionEndedError, sessionLifetimeMs } = await import('../../src/session-policy')
const { resolveBrowserSessionPolicy } = await import('../../src/browser-session')
const { databaseSessionLifetimeMs, sessionRefresh } = await import('../../src/session-auth')
const { createRememberToken, MemoryRememberTokenStore, verifyRememberCookie } = await import('../../src/remember-me')
const { stxPageAuthMiddleware } = await import('../../src/page-gate')
const { authCookieName } = await import('../../src/cookie')
const { migrateTraitTables } = await import('@stacksjs/database')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const start = new Date('2031-03-04T08:00:00.000Z')
const SETTINGS = ['idleTimeout', 'sessionLifetime', 'rememberMe', 'session'] as const
const auth = config.auth as unknown as Record<string, unknown>
const saved = Object.fromEntries(SETTINGS.map(key => [key, auth[key]]))
const savedProfile = config.compliance.profile
const failures: string[] = []

/** Pin the clock `offset` milliseconds after sign-in. */
function at(offset: number): Date {
  const now = new Date(start.getTime() + offset)
  setSystemTime(now)
  return now
}

function restoreSettings(): void {
  config.compliance.profile = savedProfile
  for (const key of SETTINGS) {
    if (saved[key] === undefined) delete auth[key]
    else auth[key] = saved[key]
  }
}

async function check(name: string, run: () => Promise<void>): Promise<void> {
  restoreSettings()
  config.compliance.profile = false
  at(0)
  try {
    await run()
    console.log(`PASS ${name}`)
  }
  catch (error) {
    failures.push(`${name}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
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

/** The stored row of a refresh token, by its plain text. */
async function storedRefresh(token: string): Promise<{ expiresAt: string | undefined, sessionStartedAt: string | undefined }> {
  const row = await db.primary.selectFrom('oauth_refresh_tokens')
    .where('token', '=', createHash('sha256').update(token).digest('hex'))
    .selectAll().executeTakeFirstOrThrow() as Record<string, unknown>
  return {
    expiresAt: parseSqlDateTime(row.expires_at)?.toISOString(),
    sessionStartedAt: parseSqlDateTime(row.session_started_at)?.toISOString(),
  }
}

function after(offset: number): string {
  return new Date(start.getTime() + offset).toISOString()
}

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT, password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await db.insertInto('users').values({ id: 1, name: 'Logoff fixture', email: 'logoff@example.invalid', password: 'unused' }).execute()
  await db.unsafe('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id INTEGER, expires_at TEXT, last_activity INTEGER, ip_address TEXT, user_agent TEXT, payload TEXT)').execute()
  await ensureFrameworkAuthTables()
  assert((await migrateTraitTables()).success)

  for (const profile of ['soc2', 'hipaa'] as const) {
    await check(`${profile}: 15 idle minutes, a 12-hour session and no remember-me, unless config/auth.ts says otherwise`, async () => {
      config.compliance.profile = profile
      assert.equal(idleTimeoutMs(), 15 * MINUTE)
      assert.equal(sessionLifetimeMs(), 12 * HOUR)
      assert.equal(rememberMeAllowed(), false)

      auth.idleTimeout = 0
      auth.sessionLifetime = 8 * HOUR
      auth.rememberMe = true
      assert.equal(idleTimeoutMs(), 0)
      assert.equal(sessionLifetimeMs(), 8 * HOUR)
      assert.equal(rememberMeAllowed(), true)
    })
  }

  await check('no profile: no idle limit, no session limit and remember-me on', async () => {
    assert.equal(idleTimeoutMs(), 0)
    assert.equal(sessionLifetimeMs(), 0)
    assert.equal(rememberMeAllowed(), true)
  })

  await check('profile: a token unused for 15 minutes is refused', async () => {
    config.compliance.profile = 'hipaa'
    const pair = await createToken(1, 'idle', ['*'])
    at(14 * MINUTE)
    assert.equal(await Auth.validateToken(pair.plainTextToken), true, 'used inside the timeout, it works')
    at(28 * MINUTE)
    assert.equal(await Auth.validateToken(pair.plainTextToken), true, 'each use restarts the clock')
    at(43 * MINUTE + 1000)
    assert.equal(await Auth.validateToken(pair.plainTextToken), false)
  })

  await check('profile: a refresh does not bring back a session idle past the timeout, and says why', async () => {
    config.compliance.profile = 'hipaa'
    const pair = await createToken(1, 'idle refresh', ['*'])
    // The access token expired at one hour, unused, so nothing revoked it.
    at(2 * HOUR)
    const error = await failureOf(() => refreshToken(pair.refreshToken!))
    assert(error instanceof SessionEndedError, `expected a SessionEndedError, got ${String(error)}`)
    assert.equal(error.ended, 'idle')
    assert.equal(error.status, 401)
    assert.match(error.message, /15 minutes without activity/)
    assert.deepEqual(error.details, { sessionEnded: 'idle' })

    // Refused for good: a longer timeout later does not revive it.
    auth.idleTimeout = 0
    assert.equal(await validateRefreshToken(pair.refreshToken!), false)
  })

  await check('profile: a refresh after a refused idle access token still says why', async () => {
    config.compliance.profile = 'hipaa'
    const pair = await createToken(1, 'idle then refresh', ['*'])
    at(20 * MINUTE)
    assert.equal(await Auth.validateToken(pair.plainTextToken), false)
    const error = await failureOf(() => refreshToken(pair.refreshToken!))
    assert(error instanceof SessionEndedError && error.ended === 'idle', `expected an idle SessionEndedError, got ${String(error)}`)
  })

  await check('profile: a refused token says why only when automatic logoff ended its session', async () => {
    config.compliance.profile = 'hipaa'
    const idle = await createToken(1, 'idle cookie', ['*'])
    const signedOut = await createToken(1, 'signed out', ['*'])
    const notASession = await createToken(1, 'no refresh token', ['*'], { withRefreshToken: false })
    assert.equal(await sessionEndOf(idle.plainTextToken), null, 'a session in use has not ended')
    await revokeToken(signedOut.plainTextToken)

    at(20 * MINUTE)
    assert.equal(await Auth.validateToken(idle.plainTextToken), false)
    assert.equal(await sessionEndOf(idle.plainTextToken), 'idle')
    assert.equal(await sessionEndOf(signedOut.plainTextToken), null, 'signing out is not inactivity')
    assert.equal(await sessionEndOf(notASession.plainTextToken), null, 'a token without a refresh token is not a session')
    assert.equal(await sessionEndOf('not-a-token'), null)

    // The page gate sends the visitor to sign in, saying why when there is a why.
    const redirects: string[] = []
    const { auth: gate } = stxPageAuthMiddleware()
    const page = (token: string) => ({
      cookies: { [authCookieName()]: token },
      redirect: (to: string) => {
        redirects.push(to)
        return new Response(null, { status: 302, headers: { Location: to } })
      },
    })
    await gate(new Request('https://app.example.invalid/dashboard'), page(idle.plainTextToken))
    await gate(new Request('https://app.example.invalid/dashboard'), page(signedOut.plainTextToken))
    assert.deepEqual(redirects, ['/login?signed_out=idle', '/login'])

    at(12 * HOUR)
    assert.equal(await sessionEndOf(idle.plainTextToken), 'lifetime', 'the lifetime is the first reason, once it has passed')

    config.compliance.profile = false
    assert.equal(await sessionEndOf(idle.plainTextToken), null, 'with no profile nothing ends a session on its own')
  })

  await check('profile: a refresh inside the timeout works, and the new pair keeps the session start', async () => {
    config.compliance.profile = 'hipaa'
    const pair = await createToken(1, 'active refresh', ['*'])
    assert.equal((await storedRefresh(pair.refreshToken!)).sessionStartedAt, after(0))
    at(10 * MINUTE)
    const next = await refreshToken(pair.refreshToken!)
    assert.equal(await Auth.validateToken(next.plainTextToken), true)
    assert.equal((await storedRefresh(next.refreshToken)).sessionStartedAt, after(0))
  })

  await check('profile: refreshing every 10 minutes stops 12 hours after sign-in', async () => {
    config.compliance.profile = 'hipaa'
    const first = await createToken(1, 'busy', ['*'])
    let refresh = first.refreshToken!
    let expiresIn = first.expiresIn
    const end = after(12 * HOUR)
    for (let minute = 10; minute < 12 * 60; minute += 10) {
      at(minute * MINUTE)
      const next = await refreshToken(refresh)
      const stored = await storedRefresh(next.refreshToken)
      assert(stored.expiresAt! <= end, `the refresh token issued at minute ${minute} outlives the session`)
      assert(next.accessToken.expiresAt!.toISOString() <= end, `the access token issued at minute ${minute} outlives the session`)
      refresh = next.refreshToken
      expiresIn = next.expiresIn
    }
    // The refresh at 11:50 gave an access token for the 10 minutes left, not an hour.
    assert.equal(expiresIn, 10 * 60)

    at(12 * HOUR)
    const error = await failureOf(() => refreshToken(refresh))
    assert(error instanceof SessionEndedError, `expected a SessionEndedError, got ${String(error)}`)
    assert.equal(error.ended, 'lifetime')
    assert.match(error.message, /12 hours after you signed in/)
    assert.deepEqual(error.details, { sessionEnded: 'lifetime' })
  })

  await check('profile: a session open before the limit applied ends 12 hours after its next refresh', async () => {
    const pair = await createToken(1, 'older session', ['*'])
    // A row written before session_started_at existed.
    await db.updateTable('oauth_refresh_tokens').set({ session_started_at: null })
      .where('token', '=', createHash('sha256').update(pair.refreshToken!).digest('hex')).execute()

    config.compliance.profile = 'hipaa'
    at(10 * MINUTE)
    const next = await refreshToken(pair.refreshToken!)
    assert.deepEqual(await storedRefresh(next.refreshToken), { sessionStartedAt: after(10 * MINUTE), expiresAt: after(10 * MINUTE + 12 * HOUR) })
  })

  await check('profile: settings in config/auth.ts win', async () => {
    config.compliance.profile = 'hipaa'
    auth.idleTimeout = 0
    auth.sessionLifetime = 0
    const pair = await createToken(1, 'explicit', ['*'])
    at(13 * HOUR)
    const next = await refreshToken(pair.refreshToken!)
    assert.equal((await storedRefresh(next.refreshToken)).expiresAt, after(13 * HOUR + 30 * DAY))
  })

  await check('no profile: sessions work as before, with no idle limit and no session limit', async () => {
    const pair = await createToken(1, 'no profile', ['*'])
    at(50 * MINUTE)
    assert.equal(await Auth.validateToken(pair.plainTextToken), true)
    at(5 * HOUR)
    const first = await refreshToken(pair.refreshToken!)
    at(13 * HOUR)
    const second = await refreshToken(first.refreshToken)
    assert.equal(second.expiresIn, 60 * 60)
    assert.deepEqual(await storedRefresh(second.refreshToken), { sessionStartedAt: after(0), expiresAt: after(13 * HOUR + 30 * DAY) })
  })

  await check('a token in use never looks idle, however short the timeout', async () => {
    auth.idleTimeout = MINUTE
    const pair = await createToken(1, 'short idle', ['*'])
    for (let seconds = 20; seconds <= 200; seconds += 20) {
      at(seconds * 1000)
      assert.equal(await Auth.validateToken(pair.plainTextToken), true, `used every 20 seconds, refused after ${seconds}`)
    }
    at(262_000)
    assert.equal(await Auth.getUserFromToken(pair.plainTextToken), undefined)
  })

  await check('a bearer token and its client are read in one query', async () => {
    const pair = await createToken(1, 'query count', ['*'])
    const { registerPersistentQueryHooks } = await import('@stacksjs/query-builder')
    const reads: string[] = []
    const unregister = registerPersistentQueryHooks({ onQueryStart(event) { reads.push(event.sql) } })
    try {
      assert.equal((await Auth.getUserFromToken(pair.plainTextToken))?.id, 1)
    }
    finally { unregister() }
    const tokenReads = reads.filter(sql => /oauth_/.test(sql))
    assert.equal(tokenReads.length, 1, reads.join('\n'))
  })

  await check('no profile: an idle timeout the app set now applies to refresh too', async () => {
    auth.idleTimeout = 10 * MINUTE
    const pair = await createToken(1, 'explicit idle', ['*'])
    at(2 * HOUR)
    const error = await failureOf(() => refreshToken(pair.refreshToken!))
    assert(error instanceof SessionEndedError && error.ended === 'idle', `expected an idle SessionEndedError, got ${String(error)}`)
    assert.match(error.message, /10 minutes without activity/)
  })

  await check('profile: browser and database sessions last at most the session lifetime', async () => {
    const policy = { tokenExpiry: HOUR, browserSession: { baselineLifetime: 2 * HOUR, rememberedLifetime: 30 * DAY } }
    auth.session = { ...(saved.session as object | undefined), lifetime: 30 * DAY }
    assert.equal(resolveBrowserSessionPolicy(true, policy).lifetimeMs, 30 * DAY)
    assert.equal(databaseSessionLifetimeMs(), 30 * DAY)

    config.compliance.profile = 'hipaa'
    assert.equal(resolveBrowserSessionPolicy(true, policy).lifetimeMs, 12 * HOUR)
    assert.equal(resolveBrowserSessionPolicy(true, policy).expiresInMinutes, 12 * 60)
    assert.equal(resolveBrowserSessionPolicy(false, policy).lifetimeMs, 2 * HOUR, 'a shorter lifetime stays as it is')
    assert.equal(databaseSessionLifetimeMs(), 12 * HOUR)
    assert.equal(databaseSessionLifetimeMs(DAY), 12 * HOUR)
  })

  await check('profile: refreshing a database session keeps it active and cannot move its deadline later', async () => {
    const deadline = new Date(start.getTime() + 6 * HOUR)
    for (const profile of [false, 'hipaa'] as const) {
      config.compliance.profile = profile
      const id = `database-session-${profile || 'none'}`
      at(0)
      await db.insertInto('sessions').values({ id, user_id: 1, expires_at: sqlDateTime(deadline), last_activity: Math.floor(start.getTime() / 1000) }).execute()
      at(5 * MINUTE)
      assert.equal(await sessionRefresh(id, DAY), true)
      const row = await db.selectFrom('sessions').where('id', '=', id).select(['expires_at', 'last_activity']).executeTakeFirstOrThrow()
      assert.equal(parseSqlDateTime(row.expires_at)?.toISOString(), profile ? deadline.toISOString() : after(5 * MINUTE + DAY))
      assert.equal(Number(row.last_activity), Math.floor((start.getTime() + 5 * MINUTE) / 1000))
    }
  })

  await check('profile: a remember-me cookie no longer signs anyone in', async () => {
    const store = new MemoryRememberTokenStore()
    const issued = await createRememberToken(1, { store })
    config.compliance.profile = 'hipaa'
    assert.deepEqual(await verifyRememberCookie(issued.value, store, { rotate: false }), { valid: false, reason: 'disabled' })
    auth.rememberMe = true
    assert.equal((await verifyRememberCookie(issued.value, store, { rotate: false })).valid, true)

    config.compliance.profile = false
    delete auth.rememberMe
    const another = await createRememberToken(1, { store })
    assert.equal((await verifyRememberCookie(another.value, store, { rotate: false })).valid, true)
  })

  assert.deepEqual(failures, [])
  console.log('automatic logoff OK')
}
finally {
  restoreSettings()
  setSystemTime()
  await closeDatabaseConnection()
}
