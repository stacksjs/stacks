import assert from 'node:assert/strict'
import { SQL } from 'bun'
import { setSystemTime } from 'bun:test'
import { basename, dirname } from 'node:path'

const dialect = process.env.DB_CONNECTION
assert(dialect === 'sqlite' || dialect === 'postgres' || dialect === 'mysql')
const configPath = process.env.STACKS_LOGIN_RACE_CONFIG
assert(configPath && basename(dirname(configPath)).startsWith('stacks-session-login-race-'))
if (dialect === 'sqlite') assert.equal(dirname(process.env.DB_DATABASE_PATH!), dirname(configPath))
else {
  assert.equal(process.env.DB_DATABASE_PATH, ':memory:')
  assert(process.env.DB_DATABASE?.startsWith('stacks_login_race_'))
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(process.env.DB_HOST!))
}
const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, initializeDbConfig, ensureDatabaseConfigLoaded, closeDatabaseConnection, parseSqlDateTime, sqlDateTime } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: {
  default: dialect, connections: dialect === 'sqlite' ? { sqlite: { database: process.env.DB_DATABASE_PATH } } : {
    [dialect]: { name: process.env.DB_DATABASE, host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_USERNAME, password: process.env.DB_PASSWORD },
  }, queryLogging: { enabled: false },
} })
const { configureOrm, releaseOrm } = await import('bun-query-builder')
if (dialect === 'sqlite') configureOrm({ database: process.env.DB_DATABASE_PATH! })
const { ormReady } = await import('@stacksjs/orm')
await ormReady
const { SessionAuth } = await import('../../src/session-auth')
const { Auth } = await import('../../src/authentication')
const { createClient, createToken, findToken, revokeAllTokens, revokeClient } = await import('../../src/tokens')
const { RateLimiter } = await import('../../src/rate-limiter')
const { makeHash } = await import('@stacksjs/security')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { enhanceRequest } = await import('@stacksjs/router')
const { runWithRequest, setAmbientRequestContext } = await import('../../../router/src/request-context')
const LoginAction = (await import('../../../../defaults/app/Actions/Auth/LoginAction')).default
setAmbientRequestContext(true)
const failures: string[] = []
const email = 'login-race@example.invalid'
// users.last_login_at feeds access reviews (stacksjs/stacks#3606): a sign-in
// that issued a credential stamps it, and nothing else does.
const lastLoginAt = async (id = 1): Promise<unknown> =>
  (await db.primary.selectFrom('users').where('id', '=', id).select(['last_login_at']).executeTakeFirst() as { last_login_at?: unknown } | undefined)?.last_login_at ?? null
try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255), password TEXT, password_changed_at TIMESTAMP NULL, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await db.unsafe('CREATE TABLE sessions (id VARCHAR(255) PRIMARY KEY, user_id INTEGER, payload TEXT, expires_at TIMESTAMP, last_activity INTEGER, ip_address TEXT, user_agent TEXT)').execute()
  await ensureFrameworkAuthTables()
  const oldHash = await makeHash('old-synthetic-password', { algorithm: 'bcrypt' })
  const newHash = await makeHash('new-synthetic-password', { algorithm: 'bcrypt' })
  const client = await createClient({ name: 'synthetic credential client', redirect: 'https://client.invalid', passwordClient: true })
  const cases = (['session', 'bearer', 'bearer-request', 'request-token', 'request-token-outside', 'action', 'action-2fa'] as const)
    .flatMap(mode => (['password', 'deleted', 'unchanged'] as const).map(change => ({ mode, change })))
  for (const { mode, change } of cases) {
    await db.deleteFrom('oauth_refresh_tokens').execute()
    await db.deleteFrom('oauth_access_tokens').execute()
    await db.deleteFrom('sessions').execute()
    await db.deleteFrom('two_factor_challenges').execute()
    await db.deleteFrom('users').execute()
    await db.insertInto('users').values({ id: 1, name: 'Fixture', email, password: oldHash }).execute()
    if (mode === 'action-2fa') await db.updateTable('users').set({ two_factor_enabled: true } as never).where('id', '=', 1).execute()
    let changed = false
    // The public asynchronous limiter-store seam is reached after the real
    // bcrypt verification, but before session persistence. Commit a competing
    // credential change there without mocking the database or hash verifier.
    RateLimiter.useStore({ get: () => undefined, recordFailedAttempt() {}, async delete() {
      changed = true
      if (change === 'password') {
        await db.updateTable('users').set({ password: newHash, password_changed_at: sqlDateTime() } as never).where('id', '=', 1).execute()
        await SessionAuth.destroyAll(1)
        await revokeAllTokens(1)
      }
      if (change === 'deleted') await db.deleteFrom('users').where('id', '=', 1).execute()
    } })
    const login = async () => {
      if (mode === 'session') return SessionAuth.login(email, 'old-synthetic-password')
      const credentials = { email, password: 'old-synthetic-password' }
      if (mode === 'action' || mode === 'action-2fa')
        return LoginAction.handle({ get: (key: string) => credentials[key as keyof typeof credentials] } as never) as Promise<Response>
      if (mode === 'bearer') return Auth.login(credentials)
      if (mode === 'request-token-outside') return Auth.requestToken(credentials, client.client.id, client.plainTextSecret)
      const request = enhanceRequest(new Request('http://localhost/login-race') as any)
      return runWithRequest(request, () => mode === 'request-token'
        ? Auth.requestToken(credentials, client.client.id, client.plainTextSecret)
        : Auth.login(credentials))
    }
    try {
      if (change === 'unchanged') {
        const result = await login()
        assert(result)
        if (result instanceof Response) {
          assert.equal(result.status, 200)
          const body = await result.json() as { requires_two_factor?: boolean, access_token?: string }
          if (mode === 'action-2fa') {
            assert.equal(body.requires_two_factor, true)
            assert.equal((await db.primary.selectFrom('oauth_access_tokens').selectAll().execute()).length, 0)
          }
          else assert(await findToken(body.access_token!))
        }
        else if ('sessionId' in result) assert(await SessionAuth.check(result.sessionId))
        else assert(await findToken(result.token))
        if (mode === 'action-2fa') assert.equal(await lastLoginAt(), null, 'a two-factor challenge is not a sign-in yet')
        else assert(parseSqlDateTime(await lastLoginAt()), `${mode} must record the sign-in in users.last_login_at`)
      }
      else {
        if (mode === 'session') await assert.rejects(login)
        else if (mode === 'action' || mode === 'action-2fa') assert.equal((await login() as Response).status, 401)
        else assert.equal(Boolean(await login()), false, 'stale credentials must not issue a bearer')
        assert.equal((await db.primary.selectFrom('sessions').selectAll().execute()).length, 0)
        assert.equal((await db.primary.selectFrom('oauth_access_tokens').selectAll().execute()).length, 0)
        assert.equal((await db.primary.selectFrom('oauth_refresh_tokens').selectAll().execute()).length, 0)
        assert.equal((await db.primary.selectFrom('two_factor_challenges').selectAll().execute()).length, 0)
        assert.equal(await lastLoginAt(), null, 'a refused sign-in must not be recorded')
      }
      assert(changed, 'the competing operation must run after password verification')
    }
    catch (error) { failures.push(`${mode} ${change}: ${String(error)}`) }
    finally { RateLimiter.useMemoryStore() }
  }
  for (const mode of ['session', 'bearer', 'bearer-request', 'request-token'] as const) {
    await db.deleteFrom('oauth_refresh_tokens').execute()
    await db.deleteFrom('oauth_access_tokens').execute()
    await db.deleteFrom('sessions').execute()
    await db.deleteFrom('users').execute()
    await db.insertInto('users').values({ id: 1, name: 'Fixture', email, password: oldHash }).execute()
    try {
      await assert.rejects(async () => db.transaction(async () => {
        const credentials = { email, password: 'old-synthetic-password' }
        const result = mode === 'session'
          ? await SessionAuth.login(email, credentials.password)
          : mode === 'bearer'
            ? await Auth.login(credentials)
            : await runWithRequest(enhanceRequest(new Request('http://localhost/login-rollback') as any), () => mode === 'request-token'
                ? Auth.requestToken(credentials, client.client.id, client.plainTextSecret)
                : Auth.login(credentials))
        assert(result, 'valid login must succeed inside the transaction')
        throw new Error('synthetic credential rollback')
      }), /synthetic credential rollback/)
      for (const table of ['sessions', 'oauth_access_tokens', 'oauth_refresh_tokens'])
        assert.equal((await db.primary.selectFrom(table).selectAll().execute()).length, 0, `${table} must roll back`)
      assert.equal(await lastLoginAt(), null, 'a rolled-back sign-in must not be recorded')
    }
    catch (error) { failures.push(`${mode} rollback: ${String(error)}`) }
  }
  for (const effect of dialect === 'mysql' ? ['wrong-owner', 'expired', 'extended'] : ['suppressed', 'wrong-owner', 'expired', 'extended']) {
    await db.deleteFrom('sessions').execute()
    await db.insertInto('sessions').values({ id: 'synthetic-bystander', user_id: 2, payload: '{}', last_activity: 0,
      expires_at: sqlDateTime(new Date(Date.now() + 60_000)) }).execute()
    if (dialect === 'postgres') {
      const body = effect === 'suppressed' ? 'RETURN NULL;' : effect === 'wrong-owner'
        ? 'NEW.user_id := 2; RETURN NEW;' : `NEW.expires_at := '${effect === 'extended' ? '2037-01-01' : '2000-01-01'}'; RETURN NEW;`
      await db.unsafe(`CREATE FUNCTION alter_session_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} END; $$`).execute()
      await db.unsafe('CREATE TRIGGER alter_session_insert BEFORE INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION alter_session_insert()').execute()
    }
    else if (dialect === 'mysql') {
      const body = effect === 'wrong-owner' ? 'NEW.user_id = 2' : `NEW.expires_at = '${effect === 'extended' ? '2037-01-01' : '2000-01-01'}'`
      await db.unsafe(`CREATE TRIGGER alter_session_insert BEFORE INSERT ON sessions FOR EACH ROW SET ${body}`).execute()
    }
    else {
      const body = effect === 'suppressed' ? 'SELECT RAISE(IGNORE)' : effect === 'wrong-owner'
        ? 'UPDATE sessions SET user_id = 2 WHERE id = NEW.id' : `UPDATE sessions SET expires_at = '${effect === 'extended' ? '2037-01-01' : '2000-01-01'}' WHERE id = NEW.id`
      await db.unsafe(`CREATE TRIGGER alter_session_insert ${effect === 'suppressed' ? 'BEFORE' : 'AFTER'} INSERT ON sessions BEGIN ${body}; END`).execute()
    }
    try {
      await assert.rejects(SessionAuth.login(email, 'old-synthetic-password'),
        error => (error as { status?: number }).status === 500,
        `a ${effect} session insert must not return a usable session ID`)
      const sessions = await db.primary.selectFrom('sessions').select('id').execute()
      assert.deepEqual(sessions.map(row => row.id), ['synthetic-bystander'], 'failed issuance must roll back without touching other sessions')
    }
    catch (error) { failures.push(`session insert ${effect}: ${String(error)}`) }
    finally {
      await db.unsafe(`DROP TRIGGER alter_session_insert${dialect === 'postgres' ? ' ON sessions' : ''}`).execute()
      if (dialect === 'postgres') await db.unsafe('DROP FUNCTION alter_session_insert()').execute()
    }
  }
  try {
    const now = Math.floor(Date.now() / 1000) * 1000 + 800
    setSystemTime(new Date(now))
    const issued = await SessionAuth.login(email, 'old-synthetic-password')
    const stored = await db.primary.selectFrom('sessions').where('id', '=', issued.sessionId).select('expires_at').executeTakeFirst()
    const expected = new Date(now + 24 * 60 * 60 * 1000)
    if (dialect === 'mysql') expected.setUTCMilliseconds(0)
    assert.equal(parseSqlDateTime(stored?.expires_at)?.getTime(), expected.getTime(), 'initial session deadline must not round upward')
    setSystemTime(expected)
    assert.equal(await SessionAuth.check(issued.sessionId), false, 'the exact issued deadline is expired')
  }
  catch (error) { failures.push(`initial session expiry: ${error}`) }
  finally { setSystemTime() }
  await db.insertInto('users').values({ id: 2, name: 'Previous principal', email: 'previous@example.invalid', password: oldHash }).execute()
  if (dialect === 'postgres') {
    await db.unsafe("CREATE FUNCTION reject_direct_login() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture direct login denied'; END; $$").execute()
    await db.unsafe('CREATE TRIGGER reject_direct_login BEFORE INSERT ON oauth_refresh_tokens FOR EACH ROW EXECUTE FUNCTION reject_direct_login()').execute()
  }
  else if (dialect === 'mysql')
    await db.unsafe("CREATE TRIGGER reject_direct_login BEFORE INSERT ON oauth_refresh_tokens FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture direct login denied'").execute()
  else
    await db.unsafe("CREATE TRIGGER reject_direct_login BEFORE INSERT ON oauth_refresh_tokens BEGIN SELECT RAISE(ABORT, 'fixture direct login denied'); END").execute()
  await db.updateTable('users').set({ last_login_at: null } as never).execute()
  try {
    const { User } = await import('@stacksjs/orm')
    const previous = await User.find(2)
    assert(previous)
    for (const mode of ['direct', 'request-token']) {
      for (const initial of [undefined, previous]) {
        try {
          await runWithRequest(enhanceRequest(new Request('http://localhost/failed-direct-login') as any), async () => {
            Auth.setUser(initial)
            await assert.rejects(mode === 'direct' ? Auth.loginUsingId(1)
              : Auth.requestToken({ email, password: 'old-synthetic-password' }, client.client.id, client.plainTextSecret), /fixture direct login denied/)
            assert((await Auth.user()) === initial, 'failed issuance must preserve the previous request principal')
            assert.equal(await lastLoginAt(), null, 'a sign-in whose credential failed to issue must not be recorded')
          })
        }
        catch (error) { failures.push(`failed ${mode}/previous=${Boolean(initial)}: ${error}`) }
      }
    }
  }
  finally {
    await db.unsafe(`DROP TRIGGER reject_direct_login${dialect === 'postgres' ? ' ON oauth_refresh_tokens' : ''}`).execute()
    if (dialect === 'postgres') await db.unsafe('DROP FUNCTION reject_direct_login()').execute()
  }
  await runWithRequest(enhanceRequest(new Request('http://localhost/successful-direct-login') as any), async () => {
    assert.equal(await Auth.user(), undefined)
    const result = await Auth.loginUsingId(1)
    assert(result)
    assert.equal(await Auth.user(), result.user, 'successful issuance establishes the new principal')
    assert(parseSqlDateTime(await lastLoginAt()), 'loginUsingId must record the sign-in')
  })
  try {
    // The debugbar's "Sign in as" opts out: a developer acting as the user is
    // not the user signing in.
    await db.updateTable('users').set({ last_login_at: null } as never).where('id', '=', 1).execute()
    assert(await Auth.loginUsingId(1, { recordSignIn: false }))
    assert.equal(await lastLoginAt(), null, 'recordSignIn: false must leave last_login_at alone')
  }
  catch (error) { failures.push(`direct login without recording: ${error}`) }
  try {
    let rolledBackToken = ''
    await assert.rejects(async () => db.transaction(async () => {
      await db.insertInto('users').values({ id: 99, name: 'Uncommitted principal', email: 'transaction@example.invalid', password: oldHash }).execute()
      const result = await Auth.loginUsingId(99)
      assert(result, 'direct login must read a user written on the held transaction')
      assert.equal(result.user.name, 'Uncommitted principal')
      assert.equal(result.user.password, oldHash)
      assert.equal(result.user.isDirty(), false, 'hydration must preserve clean model state')
      assert.equal(Object.hasOwn(result.user.toJSON(), 'password'), false, 'hidden attributes stay hidden')
      assert.equal(typeof result.user.save, 'function', 'the result remains a model instance')
      rolledBackToken = result.token
      // Stamped on the held transaction, or this read could not see it.
      assert(parseSqlDateTime(await lastLoginAt(99)), 'the stamp must join the sign-in transaction')
      throw new Error('rollback transaction-local principal')
    }), /rollback transaction-local principal/)
    assert.equal(await findToken(rolledBackToken), null)
    assert.equal(await db.primary.selectFrom('users').where('id', '=', 99).select('id').executeTakeFirst(), undefined)
  }
  catch (error) { failures.push(`transaction-local direct login: ${error}`) }
  const bystander = await createToken(2, 'default personal client', ['read'])
  for (const change of ['unchanged', 'revoked', 'rotated', 'deleted', 'legacy'] as const) {
    const grantClient = await createClient({ name: `grant ${change}`, redirect: 'https://grant.invalid', passwordClient: true })
    if (change === 'legacy')
      await db.updateTable('oauth_clients').set({ secret: grantClient.plainTextSecret }).where('id', '=', grantClient.client.id).execute()
    const before = await db.primary.selectFrom('oauth_access_tokens').selectAll().orderBy('id').execute()
    let intervened = false
    RateLimiter.useStore({ get: () => undefined, recordFailedAttempt() {}, async delete() {
      intervened = true
      if (change === 'revoked') await revokeClient(grantClient.client.id)
      if (change === 'rotated') await db.updateTable('oauth_clients').set({ secret: 'synthetic-replaced-secret' }).where('id', '=', grantClient.client.id).execute()
      if (change === 'deleted') await db.deleteFrom('oauth_clients').where('id', '=', grantClient.client.id).execute()
    } })
    try {
      const issue = () => Auth.requestToken({ email, password: 'old-synthetic-password' }, grantClient.client.id, grantClient.plainTextSecret)
      if (change === 'unchanged' || change === 'legacy') {
        const result = await issue()
        assert(result)
        assert.equal(Number((await findToken(result.token))?.clientId), Number(grantClient.client.id),
          'the token must belong to the authenticated client, not the default personal client')
      }
      else {
        await assert.rejects(issue(), /Invalid client credentials/)
        assert.deepEqual(await db.primary.selectFrom('oauth_access_tokens').selectAll().orderBy('id').execute(), before, 'client change must prevent all issuance')
      }
      assert(intervened, 'the client change must happen after both credential checks')
      assert(await findToken(bystander.plainTextToken), 'another client remains untouched')
    }
    catch (error) { failures.push(`client grant ${change}: ${error}`) }
    finally { RateLimiter.useMemoryStore() }
  }
  if (dialect !== 'sqlite') {
    const observer = new SQL({ adapter: dialect, hostname: process.env.DB_HOST,
      port: Number(process.env.DB_PORT), database: process.env.DB_DATABASE,
      username: process.env.DB_USERNAME, password: process.env.DB_PASSWORD,
      tls: process.env.DB_SSL === 'true' ? 'require' : 'disable' })
    try {
      const grantClient = await createClient({ name: 'concurrent revocation', redirect: 'https://grant.invalid', passwordClient: true })
      const blocker = await observer.reserve()
      let held = false
      let done = false
      let pending: Promise<unknown> | undefined
      RateLimiter.useStore({ get: () => undefined, recordFailedAttempt() {}, async delete() {
        await blocker.unsafe('BEGIN'); held = true
        await blocker.unsafe(`UPDATE oauth_clients SET revoked = TRUE WHERE id = ${dialect === 'postgres' ? '$1' : '?'}`, [grantClient.client.id])
      } })
      try {
        pending = Auth.requestToken({ email, password: 'old-synthetic-password' }, grantClient.client.id, grantClient.plainTextSecret)
          .finally(() => { done = true })
        void pending.catch(() => {})
        let waiting = false
        const deadline = performance.now() + 5000
        while (!done && !waiting && performance.now() < deadline) {
          const rows = await observer.unsafe(dialect === 'postgres'
            ? "SELECT COUNT(*) AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid != pg_backend_pid()"
            : "SELECT COUNT(*) AS count FROM performance_schema.data_locks WHERE OBJECT_SCHEMA = DATABASE() AND LOCK_STATUS = 'WAITING'")
          waiting = Number(rows[0].count) > 0
          if (!waiting) await Bun.sleep(10)
        }
        assert(waiting && !done, 'issuance must wait for the independent client update')
        await blocker.unsafe('COMMIT'); held = false
        await assert.rejects(pending, /Invalid client credentials/)
        assert.equal((await db.primary.selectFrom('oauth_access_tokens').where('oauth_client_id', '=', grantClient.client.id).selectAll().execute()).length, 0)
      }
      catch (error) { failures.push(`client revocation lock: ${error}`) }
      finally {
        if (held) await blocker.unsafe('ROLLBACK')
        await pending?.catch(() => {})
        blocker.release()
        RateLimiter.useMemoryStore()
      }

      const sharedClient = await createClient({ name: 'concurrent users', redirect: 'https://grant.invalid', passwordClient: true })
      let startSecond!: () => void
      const ready = new Promise<void>((resolve) => { startSecond = resolve })
      // Create this continuation outside the first user's transaction context.
      const second = (async () => {
        await ready
        const result = await Auth.requestToken({ email: 'previous@example.invalid', password: 'old-synthetic-password' }, sharedClient.client.id, sharedClient.plainTextSecret)
        assert(result)
        assert.equal(Number((await findToken(result.token))?.clientId), Number(sharedClient.client.id))
        return result
      })()
      void second.catch(() => {})
      try {
        await db.transaction(async () => {
          const first = await Auth.requestToken({ email, password: 'old-synthetic-password' }, sharedClient.client.id, sharedClient.plainTextSecret)
          assert(first)
          startSecond()
          let timeout: ReturnType<typeof setTimeout> | undefined
          try {
            const result = await Promise.race([second, new Promise<never>((_, reject) => {
              timeout = setTimeout(() => reject(new Error('the client lock serialized unrelated users')), 5000)
            })])
            assert(result)
          }
          finally { clearTimeout(timeout) }
          throw new Error('rollback first client grant')
        }).then(() => assert.fail('rollback expected'), error => assert.match(String(error), /rollback first client grant/))
        const remaining = await db.primary.selectFrom('oauth_access_tokens').where('oauth_client_id', '=', sharedClient.client.id).selectAll().execute()
        assert.equal(remaining.length, 1, 'only the independently committed second user survives')
        assert.equal(Number(remaining[0]!.user_id), 2)
      }
      catch (error) { failures.push(`concurrent client users: ${error}`) }
      finally { startSecond(); await second.catch(() => {}) }
    }
    finally { await observer.close() }
  }
  assert.deepEqual(failures, [])
  console.log('session login races OK')
}
finally {
  RateLimiter.useMemoryStore()
  await releaseOrm()
  await closeDatabaseConnection()
}
