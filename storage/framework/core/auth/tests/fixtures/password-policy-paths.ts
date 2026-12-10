import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

// What a new password must meet (stacksjs/stacks#3604), on each path that
// sets one: registration, a reset link and a change. A compliance profile
// asks for 12 characters, a breach check and the last 5 passwords; without
// one, nothing changes. The breach check asks a range service this process
// runs itself, and the fixture refuses any request that would leave the
// machine.
const database = process.env.DB_DATABASE_PATH
assert(database)

// Set sections through `config` once the project's config has loaded, or the
// load replaces them. The fixture loads no .env, so it brings an app key.
const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
config.app.key = 'base64:c3RhY2tzLTM2MDQtcGFzc3dvcmQtcG9saWN5LWtleSE='
config.compliance.profile = false
config.auth.securityEvents = false
config.auth.mfa = { required: false }
;(config.auth as Record<string, unknown>).passwordPolicy = undefined
config.auth.registration = { ...config.auth.registration, rateLimit: { perIp: false, perEmail: false } }

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, closeDatabaseConnection, sqlDateTime, sqlHelpers } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })
const { configureOrm, releaseOrm } = await import('bun-query-builder')
configureOrm({ database })
const { ormReady } = await import('@stacksjs/orm')
await ormReady
const { ensureUsersAuthColumns, migrateTraitTables } = await import('@stacksjs/database')
const { makeHash, verifyHash } = await import('@stacksjs/security')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { register } = await import('../../src/register')
const { passwordResets } = await import('../../src/password/reset')
const { changePassword } = await import('../../src/password/credentials')
const RegisterAction = (await import('../../../../defaults/app/Actions/Auth/RegisterAction')).default
const PasswordResetAction = (await import('../../../../defaults/app/Actions/Password/PasswordResetAction')).default

const MIN_12 = 'Password must be at least 12 characters.'
const BREACHED = 'This password has appeared in a data breach, so it is easy to guess. Choose a different one.'
const REUSED_5 = 'Choose a password different from your last 5 passwords.'
const INVALID_TOKEN = 'Invalid or expired reset token'

// ── A range service on this machine, and nothing past it ───────────────
const sha1 = (value: string): string => createHash('sha1').update(value).digest('hex').toUpperCase()
const ranges = new Map<string, string>()
const lookups: string[] = []
const service = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    const prefix = new URL(request.url).pathname.split('/').pop() ?? ''
    lookups.push(prefix)
    return new Response(ranges.get(prefix) ?? '', { headers: { 'content-type': 'text/plain' } })
  },
})
const RANGE = `http://127.0.0.1:${service.port}/range/`
function breached(password: string): void {
  const digest = sha1(password)
  ranges.set(digest.slice(0, 5), `${ranges.get(digest.slice(0, 5)) ?? ''}${digest.slice(5)}:7\r\n`)
}

const realFetch = globalThis.fetch
const outside: string[] = []
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  if (url.hostname !== '127.0.0.1') {
    outside.push(url.href)
    throw new Error(`the fixture refuses ${url.hostname}`)
  }
  return realFetch(input, init)
}) as typeof fetch

// ── The three paths, as a caller sees them ─────────────────────────────
type Outcome = { ok: true } | { ok: false, status: number, message: string }

async function signUp(email: string, password: string): Promise<Outcome> {
  try {
    await register({ email, password, name: 'Fixture Person' } as never)
    return { ok: true }
  }
  catch (error) {
    const failure = error as { status?: number, message?: string }
    return { ok: false, status: Number(failure.status ?? 500), message: String(failure.message ?? error) }
  }
}

async function idOf(email: string): Promise<number> {
  const row = await db.selectFrom('users').select(['id']).where('email', '=', email).executeTakeFirst() as { id: number } | undefined
  assert(row, `${email} was not registered`)
  return Number(row.id)
}

/** A live reset link for `email`, as the reset mail would carry it. */
async function resetLink(email: string): Promise<string> {
  const token = `reset-${crypto.randomUUID()}`
  await db.deleteFrom('password_resets').where('email', '=', email).execute()
  await db.insertInto('password_resets').values({
    email,
    token: await makeHash(token, { algorithm: 'bcrypt' }),
    expires_at: sqlDateTime(new Date(Date.now() + 3_600_000)),
    created_at: sqlDateTime(),
  } as never).execute()
  return token
}

async function linkLeft(email: string): Promise<boolean> {
  return Boolean(await db.selectFrom('password_resets').select(['email']).where('email', '=', email).executeTakeFirst())
}

async function reset(email: string, token: string, password: string): Promise<Outcome> {
  const result = await passwordResets(email).resetPassword(token, password)
  return result.success ? { ok: true } : { ok: false, status: 0, message: String(result.message) }
}

async function change(id: number, current: string, next: string): Promise<Outcome & { reason?: string }> {
  const result = await changePassword(id, current, next, { notify: false })
  if (result.success)
    return { ok: true }
  return { ok: false, status: 0, message: String((result as { message?: string }).message ?? ''), reason: result.reason }
}

async function passwordIs(id: number, password: string): Promise<boolean> {
  const row = await db.selectFrom('users').select(['password']).where('id', '=', id).executeTakeFirst() as { password: string }
  return await verifyHash(password, row.password)
}

function refused(outcome: Outcome, message: string, what: string): void {
  assert.equal(outcome.ok, false, `${what} was accepted`)
  assert.equal((outcome as { message: string }).message, message, what)
}

function fields(values: Record<string, unknown>): any {
  return { get: (key: string) => values[key], all: () => ({ ...values }), headers: new Headers(), url: 'https://app.example/' }
}

async function body(response: Response): Promise<Record<string, any>> {
  return await response.clone().json().catch(() => ({})) as Record<string, any>
}

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255) UNIQUE, password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  // A change and a reset revoke the account's sign-in links.
  await db.unsafe('CREATE TABLE magic_link_tokens (id INTEGER PRIMARY KEY, email VARCHAR(255), user_id INTEGER, token VARCHAR(64) UNIQUE, expires_at TIMESTAMP, consumed_at TIMESTAMP, redirect_to TEXT, site_id INTEGER, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await ensureFrameworkAuthTables()
  assert((await migrateTraitTables()).success)
  await ensureUsersAuthColumns(sqlHelpers('sqlite'))
  breached('password1234')

  // ── Without a profile: as before ───────────────────────────────────────
  assert.deepEqual(await signUp('ada@example.com', 'eight-ch'), { ok: true })
  assert.deepEqual(await signUp('bea@example.com', 'password1234'), { ok: true }, 'a breached password was refused with no breach check')
  const ada = await idOf('ada@example.com')
  assert.deepEqual(await change(ada, 'eight-ch', 'second-pass'), { ok: true })
  assert.deepEqual(await change(ada, 'second-pass', 'eight-ch'), { ok: true }, 'an earlier password was refused with no history')
  assert.deepEqual(await reset('ada@example.com', await resetLink('ada@example.com'), 'eight-ch'), { ok: true }, 'the current password was refused with no history')
  assert.equal(await passwordIs(ada, 'eight-ch'), true)
  assert.equal(lookups.length, 0, 'the breach check ran without being asked for')
  console.log('PASS with no profile, the rules are as they were')

  // Eight characters is the framework's floor on every path, as the forms
  // always said. A change used to take anything that was not empty.
  for (const [what, outcome] of [
    ['a change', await change(ada, 'eight-ch', 'seven-c')],
    ['a reset', await reset('ada@example.com', await resetLink('ada@example.com'), 'seven-c')],
    ['registration', await signUp('cy@example.com', 'seven-c')],
  ] as const)
    refused(outcome, 'Password must be at least 8 characters.', what)
  assert.equal(await passwordIs(ada, 'eight-ch'), true)
  console.log('PASS fewer than 8 characters is refused on every path')

  // ── Under a profile ────────────────────────────────────────────────────
  config.compliance.profile = 'soc2'
  ;(config.auth as Record<string, unknown>).passwordPolicy = { breached: { endpoint: RANGE } }

  // Registration.
  refused(await signUp('grace@example.com', 'eleven-char'), MIN_12, 'registration with 11 characters')
  refused(await signUp('grace@example.com', 'password1234'), BREACHED, 'registration with a breached password')
  assert.equal(lookups.length, 1)
  assert.match(lookups[0]!, /^[0-9A-F]{5}$/)
  assert.deepEqual(await signUp('grace@example.com', 'first-passphrase'), { ok: true })
  const grace = await idOf('grace@example.com')
  const registrationAudit = await db.selectFrom('model_audits').select(['event', 'new_values'])
    .where('auditable_type', '=', 'User').where('auditable_id', '=', String(grace)).executeTakeFirst()
  assert.equal(registrationAudit?.event, 'created')
  assert.deepEqual(JSON.parse(String(registrationAudit?.new_values)), {
    email: 'grace@example.com', name: 'Fixture Person',
  })
  await db.unsafe(`
    CREATE TRIGGER reject_registration_audit BEFORE INSERT ON model_audits
    WHEN NEW.auditable_type = 'User'
    BEGIN SELECT RAISE(ABORT, 'audit is unavailable'); END
  `).execute()
  refused(await signUp('rollback@example.com', 'first-passphrase'), 'audit is unavailable', 'registration without an audit')
  assert.equal(await db.selectFrom('users').where('email', '=', 'rollback@example.com').executeTakeFirst(), undefined)
  await db.unsafe('DROP TRIGGER reject_registration_audit').execute()
  console.log('PASS registration refuses a short or breached password')

  // A change.
  refused(await change(grace, 'first-passphrase', 'eleven-char'), MIN_12, 'a change to 11 characters')
  refused(await change(grace, 'first-passphrase', 'password1234'), BREACHED, 'a change to a breached password')
  refused(await change(grace, 'first-passphrase', 'first-passphrase'), REUSED_5, 'a change to the current password')
  assert.deepEqual(await change(grace, 'first-passphrase', 'second-passphrase'), { ok: true })
  refused(await change(grace, 'second-passphrase', 'first-passphrase'), REUSED_5, 'a change back to the previous password')
  // Said only to someone who knows the current password.
  const guessed = await change(grace, 'not-her-password', 'first-passphrase')
  assert.equal(guessed.ok, false)
  assert.equal(guessed.reason, 'invalid-current-password')
  assert.equal(await passwordIs(grace, 'second-passphrase'), true)
  console.log('PASS a change refuses a short, breached or recent password')

  // A reset link. A refused password leaves the link usable.
  let link = await resetLink('grace@example.com')
  refused(await reset('grace@example.com', link, 'eleven-char'), MIN_12, 'a reset to 11 characters')
  refused(await reset('grace@example.com', link, 'password1234'), BREACHED, 'a reset to a breached password')
  refused(await reset('grace@example.com', link, 'second-passphrase'), REUSED_5, 'a reset to the current password')
  refused(await reset('grace@example.com', link, 'first-passphrase'), REUSED_5, 'a reset to the previous password')
  assert.equal(await linkLeft('grace@example.com'), true, 'a refused password used up the link')
  // Without the link, nothing is said about the account's passwords.
  refused(await reset('grace@example.com', 'not-the-link', 'second-passphrase'), INVALID_TOKEN, 'a reset with a wrong link')
  assert.deepEqual(await reset('grace@example.com', link, 'third-passphrase'), { ok: true })
  assert.equal(await linkLeft('grace@example.com'), false)
  assert.equal(await passwordIs(grace, 'third-passphrase'), true)
  console.log('PASS a reset refuses a short, breached or recent password, and keeps the link')

  // The last five, the current one included: the sixth back is free again.
  for (const [current, next] of [['third-passphrase', 'fourth-passphrase'], ['fourth-passphrase', 'fifth-passphrase'], ['fifth-passphrase', 'sixth-passphrase'], ['sixth-passphrase', 'seventh-passphrase']])
    assert.deepEqual(await change(grace, current, next), { ok: true }, `${current} to ${next}`)
  for (const recent of ['third-passphrase', 'fourth-passphrase', 'fifth-passphrase', 'sixth-passphrase', 'seventh-passphrase'])
    refused(await change(grace, 'seventh-passphrase', recent), REUSED_5, `a change back to ${recent}`)
  const kept = await db.unsafe('SELECT password FROM password_histories WHERE user_id = ? ORDER BY id', [grace]).execute() as Array<{ password: string }>
  assert.equal(kept.length, 4, 'the history keeps the four before the current one')
  for (const [index, password] of ['third-passphrase', 'fourth-passphrase', 'fifth-passphrase', 'sixth-passphrase'].entries())
    assert.equal(await verifyHash(password, kept[index]!.password), true, `history row ${index} is ${password}`)
  assert.deepEqual(await change(grace, 'seventh-passphrase', 'second-passphrase'), { ok: true })
  console.log('PASS the history is the last 5 passwords, the current one included')

  // An app that sets no history under a profile keeps none, and the rows go.
  ;(config.auth as Record<string, unknown>).passwordPolicy = { breached: { endpoint: RANGE }, history: 0 }
  assert.deepEqual(await change(grace, 'second-passphrase', 'seventh-passphrase'), { ok: true })
  const left = await db.unsafe('SELECT COUNT(*) AS n FROM password_histories WHERE user_id = ?', [grace]).execute() as Array<{ n: number }>
  assert.equal(Number(left[0]!.n), 0)
  const none = await db.unsafe('SELECT COUNT(*) AS n FROM password_histories WHERE user_id = ?', [ada]).execute() as Array<{ n: number }>
  assert.equal(Number(none[0]!.n), 0, 'passwords changed with no history were kept')
  console.log('PASS with no history, none is kept')
  ;(config.auth as Record<string, unknown>).passwordPolicy = { breached: { endpoint: RANGE } }

  // ── The actions answer with the policy's words ─────────────────────────
  let status = 0
  let message = ''
  try {
    await RegisterAction.handle(fields({ email: 'hedy@example.com', password: 'eleven-char', name: 'Hedy' }))
  }
  catch (error) {
    status = Number((error as { status?: number }).status)
    message = String((error as Error).message)
  }
  assert.equal(status, 422)
  assert.equal(message, MIN_12)

  link = await resetLink('grace@example.com')
  // More refusals than the reset limiter allows failures: a password the
  // policy refuses is not a wrong link, so it does not count as one.
  for (let attempt = 0; attempt < 6; attempt++) {
    const response = await PasswordResetAction.handle(fields({ email: 'grace@example.com', token: link, password: 'password1234', password_confirmation: 'password1234' })) as Response
    assert.equal(response.status, 422, `attempt ${attempt}`)
    const answer = await body(response)
    assert.equal(answer.message, BREACHED)
    assert.deepEqual(answer.errors, { password: [BREACHED] })
  }
  const done = await PasswordResetAction.handle(fields({ email: 'grace@example.com', token: link, password: 'eighth-passphrase', password_confirmation: 'eighth-passphrase' })) as Response
  assert.equal(done.status, 200, JSON.stringify(await body(done)))
  console.log('PASS the register and reset actions answer 422 with the policy\'s message')

  // ── A range service that cannot answer ─────────────────────────────────
  ;(config.auth as Record<string, unknown>).passwordPolicy = { breached: { endpoint: 'http://127.0.0.1:1/range/', timeout: 1000 } }
  assert.deepEqual(await signUp('ida@example.com', 'password1234'), { ok: true })
  console.log('PASS a range service that cannot answer lets the password through')

  assert.deepEqual(outside, [], 'a request left the machine')
  console.log('password policy paths OK')
}
finally {
  globalThis.fetch = realFetch
  service.stop(true)
  await releaseOrm()
  await closeDatabaseConnection()
}
