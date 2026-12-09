import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

// Signing in under required MFA (stacksjs/stacks#3601). An account that must
// have a second factor and has none signs in, and the answer says it has to
// enroll one. An account whose only factor is a passkey signs in with the
// passkey: a password, a sign-in link or a provider proves one factor, and is
// refused for it. Without a requirement nothing changes.
const database = process.env.DB_DATABASE_PATH
assert(database)

const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
config.app.key = 'base64:c3RhY2tzLTM2MDEtcmVxdWlyZWQtbWZhLWtleS0zMiE='
config.compliance.profile = false
config.auth.securityEvents = false
config.auth.mfa = undefined
config.auth.magicLink = { ...config.auth.magicLink, enabled: true }
// Registering is limited per address by the hour; that is not what this tests.
config.auth.registration = { ...config.auth.registration, rateLimit: { perIp: false, perEmail: false } }

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, closeDatabaseConnection, sqlDateTime, sqlHelpers } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })
const { configureOrm, releaseOrm } = await import('bun-query-builder')
configureOrm({ database })
const { ormReady } = await import('@stacksjs/orm')
await ormReady
const { ensureUsersAuthColumns } = await import('@stacksjs/database')
const { makeHash } = await import('@stacksjs/security')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { sealTwoFactorSecret } = await import('../../src/two-factor')
const { createSessionHandoff } = await import('../../src/session-handoff')
const LoginAction = (await import('../../../../defaults/app/Actions/Auth/LoginAction')).default
const MagicLinkConsumeAction = (await import('../../../../defaults/app/Actions/Auth/MagicLinkConsumeAction')).default
const SessionHandoffAction = (await import('../../../../defaults/app/Actions/Auth/SessionHandoffAction')).default
const RegisterAction = (await import('../../../../defaults/app/Actions/Auth/RegisterAction')).default

const PASSWORD = 'correct-horse-battery'
const ADA = 1 // no second factor
const GRACE = 2 // an authenticator app
const LIN = 3 // a passkey, and nothing else
const NAMES: Record<number, string> = { [ADA]: 'ada', [GRACE]: 'grace', [LIN]: 'lin' }
const email = (id: number): string => `${NAMES[id]}@example.com`

/** What a request handler reads off a request: `get(key)` and `all()`. */
function fields(values: Record<string, unknown>): any {
  return { get: (key: string) => values[key], all: () => ({ ...values }), headers: new Headers() }
}

async function body(response: Response): Promise<Record<string, any>> {
  return await response.clone().json().catch(() => ({})) as Record<string, any>
}

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255), password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await db.unsafe('CREATE TABLE magic_link_tokens (id INTEGER PRIMARY KEY, email VARCHAR(255), user_id INTEGER, token VARCHAR(64) UNIQUE, expires_at TIMESTAMP, consumed_at TIMESTAMP, redirect_to TEXT, site_id INTEGER, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await ensureFrameworkAuthTables()
  await ensureUsersAuthColumns(sqlHelpers('sqlite'))
  const hash = await makeHash(PASSWORD)
  for (const id of [ADA, GRACE, LIN])
    await db.insertInto('users').values({ id, name: NAMES[id], email: email(id), password: hash } as never).execute()
  await db.updateTable('users').set({ two_factor_enabled: true, two_factor_secret: await sealTwoFactorSecret('JBSWY3DPEHPK3PXP') } as never).where('id', '=', GRACE).execute()
  await db.insertInto('passkeys').values({ id: 'lin-laptop', cred_public_key: 'fixture', user_id: LIN, webauthn_user_id: 'lin', counter: 0 } as never).execute()

  // ── Signing in ────────────────────────────────────────────────────────
  const signIn = async (id: number, password = PASSWORD) => {
    const response = await LoginAction.handle(fields({ email: email(id), password })) as Response
    return { status: response.status, body: await body(response) }
  }
  // Without a requirement a passkey account signs in with its password, as before.
  let answer = await signIn(LIN)
  assert.equal(answer.status, 200)
  assert.equal(typeof answer.body.token, 'string')
  assert.equal('mfa_enrollment_required' in answer.body, false)
  assert.equal('mfa_enrollment_required' in (await signIn(ADA)).body, false)

  config.auth.mfa = { required: true }
  // An account with no second factor signs in, and is told to enroll.
  answer = await signIn(ADA)
  assert.equal(answer.status, 200)
  assert.equal(typeof answer.body.token, 'string')
  assert.equal(answer.body.mfa_enrollment_required, true)
  // A passkey is a second factor only when it is used: a passkey account
  // signs in with it, not with its password alone.
  answer = await signIn(LIN)
  assert.equal(answer.status, 403)
  assert.equal(answer.body.requires_passkey, true)
  assert.equal(answer.body.token, undefined)
  // Said only to someone who knew the password.
  answer = await signIn(LIN, 'not-the-password')
  assert.equal(answer.body.requires_passkey, undefined)
  assert.equal(answer.body.token, undefined)
  // An authenticator app is asked for, as before.
  assert.equal((await signIn(GRACE)).body.requires_two_factor, true)

  // A sign-in link and a provider sign-in hold a passkey account to the same rule.
  const link = async (id: number) => {
    const raw = `fixture-link-${id}-${crypto.randomUUID()}`
    await db.insertInto('magic_link_tokens').values({
      email: email(id),
      user_id: id,
      token: createHash('sha256').update(raw).digest('hex'),
      expires_at: sqlDateTime(new Date(Date.now() + 15 * 60_000)),
      created_at: sqlDateTime(),
      updated_at: sqlDateTime(),
    } as never).execute()
    const response = await MagicLinkConsumeAction.handle(fields({ token: raw })) as Response
    return { status: response.status, body: await body(response) }
  }
  answer = await link(LIN)
  assert.equal(answer.status, 403)
  assert.equal(answer.body.requires_passkey, true)
  answer = await link(ADA)
  assert.equal(answer.status, 200)
  assert.equal(answer.body.mfa_enrollment_required, true)

  const handoff = async (id: number) => {
    const verifier = `fixture-verifier-${id}-${crypto.randomUUID()}`
    const started = await createSessionHandoff(id, { bindTo: { challenge: createHash('sha256').update(verifier).digest('hex') } })
    const response = await SessionHandoffAction.handle(Object.assign(fields({ code: started.code, verifier }), { url: 'https://app.example/auth/session-handoff', headers: new Headers() })) as Response
    return { status: response.status, body: await body(response) }
  }
  answer = await handoff(LIN)
  assert.equal(answer.status, 403)
  assert.equal(answer.body.requires_passkey, true)
  answer = await handoff(ADA)
  assert.equal(answer.status, 200)
  assert.equal(answer.body.mfa_enrollment_required, true)

  // Registering signs the new account in, and it has no second factor yet.
  const signUp = async (address: string) => {
    const response = await RegisterAction.handle(Object.assign(fields({ email: address, password: PASSWORD, name: 'New Person' }), { url: 'https://app.example/register', headers: new Headers() })) as Response
    return { status: response.status, body: await body(response) }
  }
  answer = await signUp('new@example.com')
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.equal(typeof answer.body.token, 'string')
  assert.equal(answer.body.mfa_enrollment_required, true)
  config.auth.mfa = undefined
  answer = await signUp('newer@example.com')
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.equal('mfa_enrollment_required' in answer.body, false)
  config.auth.mfa = { required: true }
  console.log('PASS signing in')

  console.log('signing in under required MFA OK')
}
finally {
  await releaseOrm()
  await closeDatabaseConnection()
}
