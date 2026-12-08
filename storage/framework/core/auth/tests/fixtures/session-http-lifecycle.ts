import assert from 'node:assert/strict'
import { setSystemTime } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'

const [phase, cookiesFile] = process.argv.slice(2)
const file = process.env.STACKS_SESSION_FIXTURE_DB
assert(file && cookiesFile, 'Only run with an isolated database and cookie fixture')
const dialect = process.env.DB_CONNECTION
assert(dialect === 'sqlite' || dialect === 'postgres' || dialect === 'mysql')
const connection = dialect !== 'sqlite' ? new URL(file) : undefined
if (connection) {
  assert(connection.pathname.startsWith('/stacks_session_test_'))
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(connection.hostname))
}
else {
  assert.equal(process.env.DB_DATABASE_PATH, file)
}

const { overridesReady } = await import('@stacksjs/config')
const { db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection, sqlDateTime } = await import('@stacksjs/database')
await overridesReady
await ensureDatabaseConfigLoaded()
initializeDbConfig({
  app: { env: 'test' },
  database: {
    default: dialect,
    connections: connection ? {
      [dialect]: {
        name: connection.pathname.slice(1), host: connection.hostname, port: Number(connection.port || (dialect === 'postgres' ? 5432 : 3306)),
        username: decodeURIComponent(connection.username), password: decodeURIComponent(connection.password),
      },
    } : { sqlite: { database: file } },
    queryLogging: { enabled: false },
  },
})
const { configureOrm, releaseOrm } = await import('bun-query-builder')
if (dialect === 'sqlite')
  configureOrm({ database: file })
const { ormReady } = await import('@stacksjs/orm')
await ormReady
const { Auth, SessionAuth, authCookie, authCookieName, authUser, authenticatedUser, authMiddleware, refresh } = await import('@stacksjs/auth')
const { makeHash } = await import('@stacksjs/security')
const { createStacksRouter } = await import('@stacksjs/router')
const LogoutAction = (await import('../../../../defaults/app/Actions/Auth/LogoutAction')).default
const LoginAction = (await import('../../../../defaults/app/Actions/Auth/LoginAction')).default

const emails = ['Alice@Session.Test', 'bob@session.test']
const password = 'session-fixture-password'
const timestamp = dialect === 'mysql' ? 'DATETIME(3)' : 'TIMESTAMP'

try {
  if (dialect === 'mysql' && process.env.DB_SSL === 'true') {
    const status = await db.unsafe("SHOW STATUS LIKE 'Ssl_cipher'").execute()
    assert(status[0]?.Value, 'the session connection must negotiate TLS')
  }
  if (phase === 'login') {
    await db.unsafe(`CREATE TABLE users (
      id ${dialect === 'sqlite' ? 'INTEGER' : 'BIGINT'} PRIMARY KEY, name TEXT, email TEXT NOT NULL, password TEXT NOT NULL,
      password_changed_at ${timestamp}, created_at ${timestamp} DEFAULT ${dialect === 'mysql' ? 'CURRENT_TIMESTAMP(3)' : 'CURRENT_TIMESTAMP'}, updated_at ${timestamp}
    )`).execute()
    await db.unsafe(`CREATE TABLE sessions (
      id ${dialect === 'mysql' ? 'VARCHAR(255)' : 'TEXT'} PRIMARY KEY, user_id ${dialect === 'sqlite' ? 'INTEGER' : 'BIGINT'} NOT NULL, ip_address TEXT, user_agent TEXT,
      payload TEXT NOT NULL, last_activity INTEGER NOT NULL, expires_at ${timestamp}
    )`).execute()
    const hash = await makeHash(password, { algorithm: 'bcrypt' })
    for (const [index, email] of emails.entries())
      await db.insertInto('users').values({ id: index + 1, name: email, email, password: hash }).execute()
    const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
    await ensureFrameworkAuthTables()
  }

  const router = createStacksRouter({ autoDiscoverRoutes: false })
  router.get('/session-audit/start', () => new Response('<p>Session fixture</p>', { headers: { 'Content-Type': 'text/html' } }))
  router.post('/session-audit/login', async (req) => {
    const credentials = await req.json() as { email: string, password: string }
    const result = await SessionAuth.login(credentials.email, credentials.password)
    return Response.json({ id: result.user.id }, {
      headers: { 'Set-Cookie': authCookie(result.sessionId, { name: 'session_id', secure: false }) },
    })
  })
  router.post('/session-audit/token-login', async (req) => {
    const credentials = await req.json() as { email: string, password: string }
    return Auth.login(credentials)
  })
  router.post('/session-audit/browser-login', LoginAction)
  router.get('/session-audit/me', async () => {
    const before = await Auth.user()
    await new Promise(resolve => setTimeout(resolve, 5))
    const after = await Auth.user()
    assert.equal(after?.id, before?.id, 'auth identity changed across an await')
    return { id: after?.id, email: after?.email }
  }).middleware('auth')
  router.get('/session-audit/exported-middleware', async (req) => {
    try { await authMiddleware(req) }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode === 401)
        return new Response(null, { status: 401 })
      throw error
    }
    return {
      id: Number((await authenticatedUser(req))?.id),
      hasAccessToken: Boolean(req._currentAccessToken),
    }
  })
  // Public pages still need a lazy identity lookup (for a sign-in menu, for
  // example). Exercise both helpers without an auth middleware priming them.
  router.get('/session-audit/identity', async () => {
    const helper = await authUser()
    const user = await Auth.user()
    return {
      id: user?.id == null ? null : Number(user.id),
      helperId: helper?.id == null ? null : Number(helper.id),
      checked: await Auth.check(), guest: await Auth.guest(),
    }
  })
  router.get('/session-audit/identity-refresh', async () => {
    const before = await authUser()
    assert(before)
    const changedName = 'Reloaded fixture identity'
    try {
      await db.updateTable('users').set({ name: changedName }).where('id', '=', before.id).execute()
      await refresh()
      assert.equal((await authUser())?.name, changedName, 'refresh must invalidate the shared identity cache')
      assert.equal((await Auth.user())?.name, changedName)
      return { refreshed: true }
    }
    finally {
      await db.updateTable('users').set({ name: before.name }).where('id', '=', before.id).execute()
    }
  })
  router.post('/session-audit/logout', LogoutAction).middleware('auth')
  router.post('/session-audit/logout-state', async (req) => {
    assert(await Auth.user(), 'logout-state must start authenticated')
    assert(await authUser())
    assert(await authenticatedUser(req))
    await Auth.logout()
    return {
      auth: Boolean(await Auth.user()),
      helper: Boolean(await authUser()),
      middleware: Boolean(await authenticatedUser(req)),
      user: Boolean(await (req as any).user?.()),
      token: Boolean(await (req as any).userToken?.()),
      ability: Boolean(await (req as any).tokenCan?.('*')),
    }
  }).middleware('auth')

  const server = await router.serve({ port: 0, hostname: '127.0.0.1' })
  try {
    const base = `http://127.0.0.1:${server.port}/session-audit`
    const start = await fetch(`${base}/start`, { headers: { accept: 'text/html' } })
    const csrfCookie = start.headers.getSetCookie().find(value => value.startsWith('X-CSRF-Token='))?.split(';')[0]
    assert(csrfCookie, 'the initial page must seed a CSRF cookie')
    const csrfToken = csrfCookie.slice(csrfCookie.indexOf('=') + 1)
    await start.arrayBuffer()
    const checkLogoutState = async (headers: Headers | Record<string, string>) => {
      const state = await fetch(`${base}/logout-state`, { method: 'POST', headers })
      assert.equal(state.status, 200)
      assert.deepEqual(await state.json(), { auth: false, helper: false, middleware: false, user: false, token: false, ability: false })
    }
    const me = async (cookie: string, expectedId: number) => {
      const response = await fetch(`${base}/me`, { headers: { cookie, accept: 'application/json' } })
      assert.equal(response.status, 200, 'valid session must authenticate')
      const body = await response.json() as { id: number, email: string }
      assert.equal(Number(body.id), expectedId)
      assert.equal(body.email, emails[expectedId - 1])
    }
    const exportedMiddleware = async (headers: Headers | Record<string, string>, expectedId: number | null, token = false) => {
      const response = await fetch(`${base}/exported-middleware`, { headers })
      assert.equal(response.status, expectedId === null ? 401 : 200, 'exported and default auth middleware must accept the same credentials')
      if (expectedId === null) await response.arrayBuffer()
      else assert.deepEqual(await response.json(), { id: expectedId, hasAccessToken: token })
    }
    const identity = async (headers: Headers | Record<string, string>, expectedId: number | null) => {
      const response = await fetch(`${base}/identity`, { headers })
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), {
        id: expectedId, helperId: expectedId, checked: expectedId !== null, guest: expectedId === null,
      }, 'public auth helpers must agree without middleware')
    }

    let cookies: string[]
    let browserCookies: string[]
    if (phase === 'login') {
      cookies = []
      browserCookies = []
      for (const email of emails) {
        const loginEmail = email === emails[0] ? email.toUpperCase() : email
        const response: Response = await fetch(`${base}/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', accept: 'application/json', cookie: csrfCookie, 'x-csrf-token': csrfToken },
          body: JSON.stringify({ email: loginEmail, password }),
        })
        assert.equal(response.status, 200, `login must succeed: ${response.status === 200 ? '' : await response.clone().text()}`)
        const cookie = response.headers.getSetCookie().find(value => value.startsWith('session_id='))
        assert(cookie, 'session login must return its cookie')
        assert(cookie.includes('HttpOnly'))
        cookies.push(cookie.split(';')[0]!)
        await response.arrayBuffer()

        const browserLogin: Response = await fetch(`${base}/browser-login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', accept: 'application/json', cookie: csrfCookie, 'x-csrf-token': csrfToken },
          body: JSON.stringify({ email: loginEmail, password }),
        })
        assert.equal(browserLogin.status, 200, `browser login must succeed: ${browserLogin.status === 200 ? '' : await browserLogin.clone().text()}`)
        const browserCookie = browserLogin.headers.getSetCookie().find(value => value.startsWith(`${authCookieName()}=`))
        assert(browserCookie, 'browser login must return its auth cookie')
        assert(browserCookie.includes('HttpOnly'))
        browserCookies.push(browserCookie.split(';')[0]!)
        await browserLogin.arrayBuffer()
      }
      assert.notEqual(cookies[0], cookies[1])
      assert.notEqual(browserCookies[0], browserCookies[1])
      writeFileSync(cookiesFile, JSON.stringify({ cookies, browserCookies }), { mode: 0o600 })
    }
    else {
      const persisted = JSON.parse(readFileSync(cookiesFile, 'utf8')) as { cookies: string[], browserCookies: string[] }
      cookies = persisted.cookies
      browserCookies = persisted.browserCookies
    }

    await Promise.all(Array.from({ length: 20 }, (_, index) => me(cookies[index % 2]!, index % 2 + 1)))
    await Promise.all(Array.from({ length: 20 }, (_, index) => me(browserCookies[index % 2]!, index % 2 + 1)))
    await Promise.all(Array.from({ length: 20 }, (_, index) => identity({ cookie: cookies[index % 2]! }, index % 2 + 1)))
    await Promise.all(Array.from({ length: 20 }, (_, index) => identity({ cookie: browserCookies[index % 2]! }, index % 2 + 1)))
    await identity({}, null)
    await identity({ cookie: 'session_id=missing-session' }, null)
    await identity({ cookie: cookies[0]!, authorization: 'Bearer invalid-explicit-token' }, null)
    await identity({ cookie: `${cookies[0]}; ${authCookie('invalid-cookie-token').split(';')[0]}` }, null)
    await exportedMiddleware({ cookie: cookies[0]! }, 1)
    await exportedMiddleware({ cookie: cookies[1]! }, 2)
    await exportedMiddleware({}, null)
    await exportedMiddleware({ cookie: 'session_id=missing-session' }, null)
    await exportedMiddleware({ cookie: cookies[0]!, authorization: 'Bearer invalid-explicit-token' }, null)
    await exportedMiddleware({ cookie: `${cookies[0]}; ${authCookie('invalid-cookie-token').split(';')[0]}` }, null)
    const refreshedIdentity = await fetch(`${base}/identity-refresh`, { headers: { cookie: cookies[0]! } })
    assert.equal(refreshedIdentity.status, 200)
    assert.deepEqual(await refreshedIdentity.json(), { refreshed: true })
    const guest = await fetch(`${base}/me`, { headers: { accept: 'application/json' } })
    assert.equal(guest.status, 401)
    await guest.arrayBuffer()
    console.log(`PASS ${phase}: concurrent session isolation and guest rejection`)

    if (phase === 'logout') {
      const browserLogout = await fetch(`${base}/logout`, {
        method: 'POST',
        headers: { cookie: `${browserCookies[0]}; ${csrfCookie}`, accept: 'application/json', 'x-csrf-token': csrfToken },
      })
      assert.equal(browserLogout.status, 200, 'browser token logout must succeed after restart')
      const clearedBrowser = browserLogout.headers.getSetCookie().find(value => value.startsWith(`${authCookieName()}=`))
      assert(clearedBrowser?.includes('Max-Age=0'), 'browser logout must clear the configured auth cookie')
      await browserLogout.arrayBuffer()
      const staleBrowser = await fetch(`${base}/me`, { headers: { cookie: browserCookies[0]!, accept: 'application/json' } })
      await staleBrowser.arrayBuffer()
      assert.equal(staleBrowser.status, 401, 'copied browser auth cookie must stop authenticating after logout')
      await me(browserCookies[1]!, 2)

      const boundary = new Date('2030-01-02T03:04:05.000Z')
      try {
        setSystemTime(boundary)
        for (const offset of [-1, 0, 1]) {
          for (const method of ['user', 'check', 'refresh'] as const) {
            const id = `expiry-boundary-${method}-${offset}`
            await db.insertInto('sessions').values({
              id, user_id: 1, payload: '{}', last_activity: Math.floor(boundary.getTime() / 1000), expires_at: sqlDateTime(new Date(boundary.getTime() + offset)),
            }).execute()
            assert.equal(Boolean(await SessionAuth[method](id)), offset > 0, `${method}: expiry offset ${offset}ms`)
            if (offset <= 0) {
              const expired = await db.selectFrom('sessions').where('id', '=', id).selectAll().executeTakeFirst()
              assert(!expired, `${method}: expired session must be removed on ${dialect}`)
            }
          }
        }
        for (const method of ['user', 'check', 'refresh'] as const) {
          const id = `null-expiry-${method}`
          await db.insertInto('sessions').values({ id, user_id: 1, payload: '{}', last_activity: 0, expires_at: null }).execute()
          assert.equal(Boolean(await SessionAuth[method](id)), false, `${method}: missing expiry must never authorize`)
          assert.equal(await db.primary.selectFrom('sessions').where('id', '=', id).selectAll().executeTakeFirst(), undefined, `${method}: null-expiry cleanup must work on ${dialect}`)
        }
        if (dialect === 'sqlite') {
          // SQLite can persist numeric epochs outside JavaScript's Date
          // range. They must not turn an invalid deadline into authorization.
          for (const expiry of [Infinity, -Infinity, Number.MAX_VALUE, 8_640_000_000_000_001]) {
            for (const method of ['user', 'check', 'refresh'] as const) {
              const id = `invalid-epoch-${method}-${expiry}`
              await db.insertInto('sessions').values({ id, user_id: 1, payload: '{}', last_activity: 0, expires_at: expiry }).execute()
              assert.equal(Boolean(await SessionAuth[method](id)), false, `${method}: invalid numeric expiry ${expiry} must never authorize`)
              assert.equal(await db.primary.selectFrom('sessions').where('id', '=', id).selectAll().executeTakeFirst(), undefined)
            }
          }
        }
      }
      finally {
        setSystemTime()
      }

      const refreshId = 'refresh-revoked-before-update'
      await db.insertInto('sessions').values({
        id: refreshId, user_id: 1, payload: '{}', last_activity: 0,
        expires_at: sqlDateTime(new Date(Date.now() + 60_000)),
      }).execute()
      assert.equal(await SessionAuth.refresh(refreshId, 120_000), true)
      assert.equal(await SessionAuth.refresh('missing-refresh-session'), false)
      const refreshSnapshot = await db.primary.selectFrom('sessions').where('id', '=', refreshId).selectAll().executeTakeFirstOrThrow()
      const invalidRefreshes: string[] = []
      for (const ttl of [0, -1, -60_000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_VALUE]) {
        try {
          assert.equal(await SessionAuth.refresh(refreshId, ttl), false, `invalid refresh TTL ${ttl} must not report success`)
          const after = await db.primary.selectFrom('sessions').where('id', '=', refreshId).selectAll().executeTakeFirstOrThrow()
          assert.deepEqual(after, refreshSnapshot, `invalid refresh TTL ${ttl} must leave a usable session intact`)
        }
        catch (error) { invalidRefreshes.push(String(error)) }
        finally {
          await db.updateTable('sessions').set({ expires_at: refreshSnapshot.expires_at, last_activity: refreshSnapshot.last_activity }).where('id', '=', refreshId).execute()
        }
      }
      assert.deepEqual(invalidRefreshes, [])
      if (dialect === 'sqlite') {
        // Pause at the public query hook immediately before UPDATE executes.
        // A second real connection revokes the row after refresh read it.
        const { Database } = await import('bun:sqlite')
        const { registerPersistentQueryHooks } = await import('@stacksjs/query-builder')
        const revoker = new Database(file)
        let removed = false
        const unregister = registerPersistentQueryHooks({
          onQueryStart(event) {
            if (event.kind === 'update' && event.sql.includes('sessions')) {
              removed = revoker.query('DELETE FROM sessions WHERE id = ?').run(refreshId).changes === 1
            }
          },
        })
        try {
          const refreshed = await SessionAuth.refresh(refreshId)
          assert(removed, 'the competing connection must revoke the row before UPDATE')
          assert.equal(refreshed, false, 'refresh must report that its UPDATE matched no session')
        }
        finally {
          unregister()
          revoker.close()
        }
      }
      else if (dialect === 'postgres') {
        // PostgreSQL can decline an UPDATE without throwing. The absence of a
        // returned row, not merely statement success, must drive the result.
        await db.unsafe("CREATE FUNCTION reject_session_refresh() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END; $$").execute()
        await db.unsafe('CREATE TRIGGER reject_session_refresh BEFORE UPDATE ON sessions FOR EACH ROW EXECUTE FUNCTION reject_session_refresh()').execute()
        try {
          assert.equal(await SessionAuth.refresh(refreshId), false, 'zero-row PostgreSQL update is not a successful refresh')
        }
        finally {
          await db.unsafe('DROP TRIGGER reject_session_refresh ON sessions').execute()
        }
      }

      // A token outranks a database session sent beside it, so the request
      // is Bob's even though the session is Alice's. Signing out ends every
      // credential the browser presented: the token, and the session too, or
      // that session would sign the browser straight back in on its next
      // request. Sessions that were not presented are bystanders and survive.
      const sessionLogin = async (): Promise<string> => {
        const response: Response = await fetch(`${base}/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', accept: 'application/json', cookie: csrfCookie, 'x-csrf-token': csrfToken },
          body: JSON.stringify({ email: emails[0], password }),
        })
        assert.equal(response.status, 200)
        const cookie = response.headers.getSetCookie().find(value => value.startsWith('session_id='))?.split(';')[0]
        await response.arrayBuffer()
        assert(cookie, 'session login must return its cookie')
        return cookie
      }
      for (const transport of ['bearer', 'cookie']) {
        const login: Response = await fetch(`${base}/token-login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', accept: 'application/json', cookie: csrfCookie, 'x-csrf-token': csrfToken },
          body: JSON.stringify({ email: emails[1], password }),
        })
        assert.equal(login.status, 200)
        const { token } = await login.json() as { token: string }
        assert(token)
        const presented = await sessionLogin()
        assert.notEqual(presented, cookies[0])
        await me(presented, 1)
        const headers = new Headers({ cookie: `${presented}; ${csrfCookie}`, accept: 'application/json', 'x-csrf-token': csrfToken })
        if (transport === 'bearer')
          headers.set('authorization', `Bearer ${token}`)
        else
          headers.set('cookie', `${headers.get('cookie')}; ${authCookie(token).split(';')[0]}`)
        const before = await fetch(`${base}/me`, { headers })
        assert.equal(before.status, 200)
        assert.equal(Number((await before.json() as { id: number }).id), 2)
        await identity(headers, 2)
        await exportedMiddleware(headers, 2, true)
        const logout = await fetch(`${base}/logout`, { method: 'POST', headers })
        await logout.arrayBuffer()
        assert.equal(logout.status, 200)
        const clearedSession = logout.headers.getSetCookie().find(value => value.startsWith('session_id='))
        assert(clearedSession?.includes('Max-Age=0'), 'token logout must also expire the session cookie sent with it')
        const revoked = await fetch(`${base}/me`, { headers })
        await revoked.arrayBuffer()
        assert.equal(revoked.status, 401, `${transport} token must be revoked`)
        await identity(headers, null)
        await exportedMiddleware(headers, null)
        const staleSession = await fetch(`${base}/me`, { headers: { cookie: presented, accept: 'application/json' } })
        await staleSession.arrayBuffer()
        assert.equal(staleSession.status, 401, 'the session sent with the token must stop authenticating by itself')
        await identity({ cookie: presented }, null)
        await me(cookies[0]!, 1)
        await me(cookies[1]!, 2)
        const freshLogin: Response = await fetch(`${base}/token-login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', accept: 'application/json', cookie: csrfCookie, 'x-csrf-token': csrfToken },
          body: JSON.stringify({ email: emails[1], password }),
        })
        assert.equal(freshLogin.status, 200)
        const fresh = await freshLogin.json() as { token: string }
        const again = await sessionLogin()
        if (transport === 'bearer') {
          headers.set('authorization', `Bearer ${fresh.token}`)
          headers.set('cookie', `${again}; ${csrfCookie}`)
        }
        else {
          headers.set('cookie', `${again}; ${csrfCookie}; ${authCookie(fresh.token).split(';')[0]}`)
        }
        await checkLogoutState(headers)
        await identity({ cookie: again }, null)
        await me(cookies[0]!, 1)
        await me(cookies[1]!, 2)
      }

      // A real database failure must not become a successful logout response.
      for (const silentlySkipped of dialect === 'mysql' ? [false] : [false, true]) {
        if (dialect === 'postgres') {
          const failure = silentlySkipped ? 'RETURN NULL;' : "RAISE EXCEPTION 'fixture session deletion denied';"
          await db.unsafe(`CREATE FUNCTION reject_session_logout() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${failure} END; $$`).execute()
          await db.unsafe('CREATE TRIGGER reject_session_logout BEFORE DELETE ON sessions FOR EACH ROW EXECUTE FUNCTION reject_session_logout()').execute()
        }
        else if (dialect === 'mysql') {
          await db.unsafe("CREATE TRIGGER reject_session_logout BEFORE DELETE ON sessions FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture session deletion denied'").execute()
        }
        else {
          const failure = silentlySkipped ? 'IGNORE' : "ABORT, 'fixture session deletion denied'"
          await db.unsafe(`CREATE TRIGGER reject_session_logout BEFORE DELETE ON sessions BEGIN SELECT RAISE(${failure}); END`).execute()
        }
        try {
          const denied: Response = await fetch(`${base}/logout`, {
            method: 'POST', headers: { cookie: `${cookies[0]}; ${csrfCookie}`, accept: 'application/json', 'x-csrf-token': csrfToken },
          })
          await denied.arrayBuffer()
          assert.equal(denied.status, 500, 'failed database revocation must not report successful logout')
          assert(!denied.headers.getSetCookie().some(value => value.startsWith('session_id=')), 'failed logout must retain the cookie for retry')
          await me(cookies[0]!, 1)
        }
        finally {
          await db.unsafe(`DROP TRIGGER reject_session_logout${dialect === 'postgres' ? ' ON sessions' : ''}`).execute()
          if (dialect === 'postgres') await db.unsafe('DROP FUNCTION reject_session_logout()').execute()
        }
      }

      const response = await fetch(`${base}/logout`, {
        method: 'POST', headers: { cookie: `${cookies[0]}; ${csrfCookie}`, accept: 'application/json', 'x-csrf-token': csrfToken },
      })
      assert.equal(response.status, 200, 'logout must succeed')
      const cleared = response.headers.getSetCookie().find(value => value.startsWith('session_id='))
      assert(cleared && cleared.includes('Max-Age=0'), 'logout must expire the database-session cookie')
      assert(cleared.includes('HttpOnly'))
      await response.arrayBuffer()
      const stale = await fetch(`${base}/me`, { headers: { cookie: cookies[0]!, accept: 'application/json' } })
      await stale.arrayBuffer()
      assert.equal(stale.status, 401, 'copied session cookie must stop authenticating after logout')
      await identity({ cookie: cookies[0]! }, null)
      await exportedMiddleware({ cookie: cookies[0]! }, null)
      await me(cookies[1]!, 2)
      // Revocation must also invalidate the current request's cached identity,
      // not just reject its credentials on the next HTTP request.
      await checkLogoutState({ cookie: `${cookies[1]}; ${csrfCookie}`, accept: 'application/json', 'x-csrf-token': csrfToken })
      console.log('PASS restart persistence, logout revocation, bystander preserved')
    }
  }
  finally {
    await server.stop(true)
  }
}
finally {
  releaseOrm()
  resetDatabaseConnection()
}
