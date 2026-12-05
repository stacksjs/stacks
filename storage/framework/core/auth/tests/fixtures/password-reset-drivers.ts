import assert from 'node:assert/strict'
import { mock, setSystemTime } from 'bun:test'
import { basename, dirname } from 'node:path'

const dialect = process.env.DB_CONNECTION
assert(dialect === 'sqlite' || dialect === 'postgres' || dialect === 'mysql')
const configPath = process.env.STACKS_RESET_DRIVERS_CONFIG
assert(configPath && basename(dirname(configPath)).startsWith('stacks-reset-drivers-'))
if (dialect === 'sqlite') assert.equal(dirname(process.env.DB_DATABASE_PATH!), dirname(configPath))
else {
  assert.equal(process.env.DB_DATABASE_PATH, ':memory:')
  assert(process.env.DB_DATABASE?.startsWith('stacks_reset_drivers_'))
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(process.env.DB_HOST!))
}
const { overridesReady, overrides } = await import('@stacksjs/config')
await overridesReady
overrides.auth = { ...overrides.auth, passwordReset: { expire: 60, throttle: 60 } }
const { db, initializeDbConfig, ensureDatabaseConfigLoaded, closeDatabaseConnection, sqlDateTime } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: {
  default: dialect, connections: dialect === 'sqlite' ? { sqlite: { database: process.env.DB_DATABASE_PATH } } : {
    [dialect]: { name: process.env.DB_DATABASE, host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_USERNAME, password: process.env.DB_PASSWORD },
  }, queryLogging: { enabled: false },
} })
const sent: unknown[] = []
const realEmail = { ...await import('@stacksjs/email') }
mock.module('@stacksjs/email', () => ({ ...realEmail,
  template: async () => ({ html: '', text: 'synthetic notification' }),
  mail: { sendOrFail: async (message: unknown) => { sent.push(message) } },
}))
const { passwordResets } = await import('../../src/password/reset')
const { sessionDestroyAll } = await import('../../src/session-auth')
const { makeHash, verifyHash } = await import('@stacksjs/security')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { registerPersistentQueryHooks } = await import('@stacksjs/query-builder')
const failures: string[] = []
async function check(name: string, run: () => Promise<void>) {
  const started = performance.now()
  console.error(`[password-reset:${dialect}] start ${name}`)
  try {
    await run()
    console.error(`[password-reset:${dialect}] passed ${name} (${Math.round(performance.now() - started)} ms)`)
  }
  catch (error) {
    const failure = `${name}: ${String(error)}`
    failures.push(failure)
    console.error(`[password-reset:${dialect}] failed ${failure}`)
  }
}
const now = new Date('2030-01-02T03:04:05.000Z')
const previousTimezone = process.env.TZ
try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, email VARCHAR(255) UNIQUE, password TEXT)').execute()
  await ensureFrameworkAuthTables()
  // The auth migrator adds this column even to our minimal users table.
  // Remove it explicitly to exercise the documented unmigrated-schema path.
  await db.unsafe('ALTER TABLE users DROP COLUMN password_changed_at').execute()
  const token = 'synthetic-reset-token'
  const hashedToken = await makeHash(token, { algorithm: 'bcrypt' })
  setSystemTime(now)
  for (const [zone, offsetMinutes] of [['UTC', 0], ['Pacific/Honolulu', 600], ['Asia/Kathmandu', -345]] as const) {
    process.env.TZ = zone
    assert.equal(new Date().getTimezoneOffset(), offsetMinutes)
    for (const legacy of [false, true]) {
      for (const offset of [-60_000, 0, 60_000]) {
        await check(`${zone} ${legacy ? 'created_at' : 'expires_at'} ${offset}`, async () => {
          await db.deleteFrom('password_resets').execute()
          await db.insertInto('password_resets').values({ email: 'reset@example.invalid', token: hashedToken,
            expires_at: legacy ? null : sqlDateTime(new Date(now.getTime() + offset)),
            created_at: sqlDateTime(new Date(now.getTime() - (legacy ? 3_600_000 : 0) + offset)),
          } as never).execute()
          assert.equal(await passwordResets('reset@example.invalid').verifyToken(token), offset > 0)
        })
      }
    }
  }
  process.env.TZ = 'UTC'
  await db.deleteFrom('password_resets').execute()
  await db.insertInto('users').values({ id: 1, email: 'Reset@Example.Invalid', password: 'original' }).execute()
  await db.insertInto('password_resets').values({ email: 'reset@example.invalid', token: hashedToken, expires_at: sqlDateTime(new Date(now.getTime() + 60_000)) } as never).execute()
  await check('one successful password reset', async () => {
    const attempts = await Promise.allSettled(Array.from({ length: 6 }, () => passwordResets('reset@example.invalid').resetPassword(token, 'new-synthetic-password')))
    assert(attempts.every(result => result.status === 'fulfilled'), Bun.inspect(attempts))
    assert.equal(attempts.filter(result => result.status === 'fulfilled' && result.value.success).length, 1)
    assert.equal((await passwordResets('reset@example.invalid').resetPassword(token, 'another-password')).success, false)
    const user = await db.primary.selectFrom('users').where('id', '=', 1).selectAll().executeTakeFirstOrThrow()
    assert(await verifyHash('new-synthetic-password', String(user.password)))
    assert.equal(sent.length, 1, 'only the winning reset sends a stubbed notification')
  })
  async function seed() {
    setSystemTime(now)
    await db.deleteFrom('password_resets').execute()
    await db.updateTable('users').set({ password: 'original' }).where('id', '=', 1).execute()
    await db.insertInto('password_resets').values({ email: 'reset@example.invalid', token: hashedToken,
      expires_at: sqlDateTime(new Date(now.getTime() + 60_000)),
    } as never).execute()
    sent.length = 0
  }
  async function assertUnchanged() {
    assert.equal((await db.primary.selectFrom('users').where('id', '=', 1).selectAll().executeTakeFirstOrThrow()).password, 'original')
    assert.equal((await db.primary.selectFrom('password_resets').where('email', '=', 'reset@example.invalid').selectAll().executeTakeFirstOrThrow()).token, hashedToken)
    assert.equal(sent.length, 0)
  }
  if (dialect !== 'sqlite') {
    await check('issuance and recovery lock the owner before reset credentials', async () => {
      await seed()
      const locks: string[] = []
      const stop = registerPersistentQueryHooks({ onQueryStart(event) {
        if (event.sql.includes('FOR UPDATE')) {
          if (/\bpassword_resets\b/.test(event.sql)) locks.push('reset')
          else if (/\busers\b/.test(event.sql)) locks.push('owner')
        }
      } })
      try {
        assert.equal((await passwordResets('reset@example.invalid').resetPassword(token, 'new-synthetic-password')).success, true)
        assert.deepEqual(locks.slice(0, 2), ['owner', 'reset'], 'opposite lock order deadlocks with concurrent issuance')
      }
      finally { stop() }
    })
  }
  await check('incorrect token preserves the valid reset and password', async () => {
    await seed()
    assert.equal((await passwordResets('reset@example.invalid').resetPassword('incorrect-token', 'unused-password')).success, false)
    await assertUnchanged()
  })
  for (const [operation, table] of [['UPDATE', 'users'], ['DELETE', 'password_resets']] as const) {
    await check(`${operation} failure rolls back reset and password`, async () => {
      await seed()
      if (dialect === 'postgres') {
        await db.unsafe("CREATE FUNCTION reject_reset() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic reset failure'; END; $$").execute()
        await db.unsafe(`CREATE TRIGGER reject_reset BEFORE ${operation} ON ${table} FOR EACH ROW EXECUTE FUNCTION reject_reset()`).execute()
      }
      else if (dialect === 'mysql')
        await db.unsafe(`CREATE TRIGGER reject_reset BEFORE ${operation} ON ${table} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic reset failure'`).execute()
      else
        await db.unsafe(`CREATE TRIGGER reject_reset BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT, 'synthetic reset failure'); END`).execute()
      try {
        await assert.rejects(async () => passwordResets('reset@example.invalid').resetPassword(token, 'unused-password'))
        await assertUnchanged()
      }
      finally {
        await db.unsafe(`DROP TRIGGER reject_reset${dialect === 'postgres' ? ` ON ${table}` : ''}`).execute()
        if (dialect === 'postgres') await db.unsafe('DROP FUNCTION reject_reset()').execute()
      }
    })
  }
  if (dialect !== 'mysql') {
    for (const [operation, table] of [['UPDATE', 'users'], ['DELETE', 'password_resets']] as const) {
      await check(`${operation} silently suppressed does not report success`, async () => {
        await seed()
        if (dialect === 'postgres') {
          await db.unsafe('CREATE FUNCTION ignore_reset() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END; $$').execute()
          await db.unsafe(`CREATE TRIGGER ignore_reset BEFORE ${operation} ON ${table} FOR EACH ROW EXECUTE FUNCTION ignore_reset()`).execute()
        }
        else await db.unsafe(`CREATE TRIGGER ignore_reset BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(IGNORE); END`).execute()
        try {
          await assert.rejects(async () => passwordResets('reset@example.invalid').resetPassword(token, 'unused-password'))
          await assertUnchanged()
        }
        finally {
          await db.unsafe(`DROP TRIGGER ignore_reset${dialect === 'postgres' ? ` ON ${table}` : ''}`).execute()
          if (dialect === 'postgres') await db.unsafe('DROP FUNCTION ignore_reset()').execute()
        }
      })
    }
  }
  await check('deadline crossing while acquiring the owner is rejected', async () => {
    await seed()
    let crossed = false
    const stop = registerPersistentQueryHooks({ onQueryStart(event) {
      if (event.kind === 'select' && /\busers\b/.test(event.sql)) {
        setSystemTime(new Date(now.getTime() + 60_000))
        crossed = true
      }
    } })
    try {
      assert.equal((await passwordResets('reset@example.invalid').resetPassword(token, 'unused-password')).success, false)
      assert(crossed)
      // The owner is now locked before reading the reset, so an expired row
      // may be pruned by the normal initial-expiry path. Never change the
      // password or emit a successful-change notification at the deadline.
      assert.equal((await db.primary.selectFrom('users').where('id', '=', 1).selectAll().executeTakeFirstOrThrow()).password, 'original')
      assert.equal(sent.length, 0)
      const remaining = await db.primary.selectFrom('password_resets').where('email', '=', 'reset@example.invalid').selectAll().execute()
      assert(remaining.length === 0 || (remaining.length === 1 && remaining[0]?.token === hashedToken))
    }
    finally { stop(); setSystemTime(now) }
  })
  await check('modern schemas stamp UTC and legacy schemas already succeeded', async () => {
    await db.unsafe('ALTER TABLE users ADD COLUMN password_changed_at TIMESTAMP NULL').execute()
    // SELECT * prepared plans from the legacy-schema phase cannot be reused
    // after changing its result shape on Postgres. Start a fresh fixture pool.
    await closeDatabaseConnection()
    await seed()
    process.env.TZ = 'Pacific/Honolulu'
    assert.equal((await passwordResets('reset@example.invalid').resetPassword(token, 'new-stamped-password')).success, true)
    const user = await db.primary.selectFrom('users').where('id', '=', 1).selectAll().executeTakeFirstOrThrow()
    const stamp: unknown = user.password_changed_at
    assert.equal(stamp instanceof Date ? sqlDateTime(stamp) : stamp, sqlDateTime(now))
  })
  process.env.TZ = 'UTC'
  await check('outer reset without optional sessions table commits its password', async () => {
    await seed()
    await db.transaction(async () => {
      assert.equal((await passwordResets('reset@example.invalid').resetPassword(token, 'nested-without-sessions')).success, true)
      // A caught missing-table error must not poison this outer transaction.
      await db.primary.selectFrom('users').where('id', '=', 1).selectAll().executeTakeFirstOrThrow()
    })
    const user = await db.primary.selectFrom('users').where('id', '=', 1).selectAll().executeTakeFirstOrThrow()
    assert(await verifyHash('nested-without-sessions', String(user.password)))
    assert.equal(await db.primary.selectFrom('password_resets').where('email', '=', 'reset@example.invalid').selectAll().executeTakeFirst(), undefined)
    assert.equal(sent.length, 1)
  })
  await db.unsafe('CREATE TABLE sessions (id VARCHAR(255) PRIMARY KEY, user_id INTEGER, expires_at TIMESTAMP NULL)').execute()
  await check('outer rollback discards password-change notification', async () => {
    await seed()
    await db.insertInto('sessions').values({ id: 'synthetic-session', user_id: 1, expires_at: sqlDateTime(new Date(now.getTime() + 60_000)) } as never).execute()
    await assert.rejects(async () => db.transaction(async () => {
      assert.equal((await passwordResets('reset@example.invalid').resetPassword(token, 'nested-password')).success, true)
      await Promise.resolve()
      throw new Error('synthetic outer rollback')
    }), /synthetic outer rollback/)
    await assertUnchanged()
    assert(await db.primary.selectFrom('sessions').where('id', '=', 'synthetic-session').selectAll().executeTakeFirst())
  })
  await check('notification waits for the outer commit', async () => {
    await seed()
    await db.transaction(async () => {
      assert.equal((await passwordResets('reset@example.invalid').resetPassword(token, 'nested-committed-password')).success, true)
      await Promise.resolve()
      assert.equal(sent.length, 0, 'a savepoint release is not the outer commit')
    })
    assert.equal(sent.length, 1)
  })
  await check('missing trigger dependency is not mistaken for optional sessions', async () => {
    await db.insertInto('sessions').values({ id: 'must-not-survive-reported-success', user_id: 1 } as never).execute()
    if (dialect === 'postgres') {
      await db.unsafe('CREATE FUNCTION audit_session_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO audit_sessions (id) VALUES (OLD.id); RETURN OLD; END; $$').execute()
      await db.unsafe('CREATE TRIGGER audit_session_delete BEFORE DELETE ON sessions FOR EACH ROW EXECUTE FUNCTION audit_session_delete()').execute()
    }
    else if (dialect === 'mysql')
      await db.unsafe('CREATE TRIGGER audit_session_delete BEFORE DELETE ON sessions FOR EACH ROW INSERT INTO audit_sessions (id) VALUES (OLD.id)').execute()
    else
      await db.unsafe('CREATE TRIGGER audit_session_delete BEFORE DELETE ON sessions BEGIN INSERT INTO audit_sessions (id) VALUES (OLD.id); END').execute()
    try {
      await assert.rejects(async () => sessionDestroyAll(1), 'a failed revocation must reach its caller')
      assert(await db.primary.selectFrom('sessions').where('id', '=', 'must-not-survive-reported-success').selectAll().executeTakeFirst())
    }
    finally {
      await db.unsafe(`DROP TRIGGER audit_session_delete${dialect === 'postgres' ? ' ON sessions' : ''}`).execute()
      if (dialect === 'postgres') await db.unsafe('DROP FUNCTION audit_session_delete()').execute()
    }
  })
  if (dialect === 'mysql') {
    for (const temporalType of ['DATETIME', 'TIMESTAMP']) {
      for (const precision of [0, 6]) {
        await db.unsafe(`ALTER TABLE users MODIFY COLUMN password_changed_at ${temporalType}(${precision}) NULL`).execute()
        for (const truncate of [false, true]) {
          await check(`unchanged ${temporalType} credential stamp precision ${precision}, truncate ${truncate}`, async () => {
            await db.transaction(async () => {
              const modes = await db.primary.unsafe('SELECT @@SESSION.sql_mode AS mode').execute() as Array<{ mode: string }>
              const original = modes[0]!.mode
              const flags = original.split(',').filter(flag => flag && flag !== 'TIME_TRUNCATE_FRACTIONAL')
              if (truncate) flags.push('TIME_TRUNCATE_FRACTIONAL')
              await db.primary.unsafe('SET SESSION sql_mode = ?', [flags.join(',')]).execute()
              try {
                await seed()
                await db.primary.updateTable('users').set({ password_changed_at: sqlDateTime(now) } as never).where('id', '=', 1).execute()
                // Both modes exercise a real zero-change write at precision zero.
                const fraction = precision === 0 ? (truncate ? 900 : 490) : 0
                setSystemTime(new Date(now.getTime() + fraction))
                assert.equal((await passwordResets('reset@example.invalid').resetPassword(token, 'same-stamp-password')).success, true)
                assert.equal(sent.length, 0, 'the notification still waits for the outer commit')
              }
              finally {
                await db.primary.unsafe('SET SESSION sql_mode = ?', [original]).execute()
                setSystemTime(now)
              }
            })
            assert.equal(sent.length, 1)
          })
        }
      }
      await check(`${temporalType} microsecond stamp suppression rolls back the password and notification`, async () => {
        await seed()
        await db.unsafe("UPDATE users SET password_changed_at = '2030-01-02T03:04:05.123456' WHERE id = 1").execute()
        await db.unsafe('CREATE TRIGGER freeze_credential_stamp BEFORE UPDATE ON users FOR EACH ROW SET NEW.password_changed_at = OLD.password_changed_at').execute()
        try {
          setSystemTime(new Date(now.getTime() + 123))
          await assert.rejects(async () => passwordResets('reset@example.invalid').resetPassword(token, 'must-roll-back'), /could not stamp/)
          await assertUnchanged()
          const rows = await db.primary.unsafe("SELECT DATE_FORMAT(password_changed_at, '%f') AS fraction FROM users WHERE id = 1").execute() as Array<{ fraction: string }>
          assert.equal(rows[0]!.fraction, '123456')
        }
        finally {
          setSystemTime(now)
          await db.unsafe('DROP TRIGGER freeze_credential_stamp').execute()
        }
      })
    }
  }
  assert.deepEqual(failures, [])
  console.log('password reset drivers OK')
}
finally {
  setSystemTime()
  if (previousTimezone === undefined) delete process.env.TZ
  else process.env.TZ = previousTimezone
  mock.module('@stacksjs/email', () => realEmail)
  await closeDatabaseConnection()
}
