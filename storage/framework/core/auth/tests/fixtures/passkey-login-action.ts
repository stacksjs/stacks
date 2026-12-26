import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { setSystemTime } from 'bun:test'
import { authenticator } from '../helpers/webauthn-device'

// The email-first passkey routes, run end to end: the shipped actions, a real
// ES256 device, a real SQLite file, and JSON both ways as a browser sends it.
const database = process.env.DB_DATABASE_PATH
assert(database)

const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
config.app.url = 'https://example.com'
config.auth.passkeys = undefined
config.auth.browserSession = { baselineLifetime: 2 * 60 * 1000, rememberedLifetime: 5 * 60 * 1000, withRefreshToken: false }

const { closeDatabaseConnection, db, ensureDatabaseConfigLoaded, initializeDbConfig, parseSqlDateTime, sqlDateTime } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })
const { configureOrm, releaseOrm } = await import('bun-query-builder')
configureOrm({ database })
const { ormReady } = await import('@stacksjs/orm')
await ormReady
const { authenticationCredentialToJSON, registrationCredentialToJSON } = await import('@stacksjs/ts-auth')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { findToken } = await import('../../src/tokens')
const { getUserPasskeys } = await import('../../src/passkey')
const action = async (name: string) => (await import(`../../../../defaults/app/Actions/Auth/${name}Action`)).default
const [GenerateAuthentication, VerifyAuthentication, GenerateRegistration, VerifyRegistration] = await Promise.all(['GenerateAuthentication', 'VerifyAuthentication', 'GenerateRegistration', 'VerifyRegistration'].map(action))

const user = { id: 7, email: 'passkey@example.com', name: 'Passkey User' }
const loginEmail = 'PASSKEY@EXAMPLE.COM'
const wire = <T>(value: T): any => JSON.parse(JSON.stringify(value))

function request(body: Record<string, unknown>): any {
  const input = wire(body)
  return { headers: new Headers(), all: () => input, get: (key: string) => input[key], user: async () => user }
}
async function options(email = loginEmail): Promise<any> {
  return (await GenerateAuthentication.handle(request({ email }))).json()
}
function assertion(challenge: string, counter: number): any {
  device.useChallenge(Buffer.from(challenge, 'base64url'))
  return authenticationCredentialToJSON(device.assertion(counter) as never)
}
async function signIn(res: unknown, email = loginEmail): Promise<Response> {
  return VerifyAuthentication.handle(request({ email, res }))
}
async function lastLoginAt(): Promise<Date | null> {
  const row = await db.primary.selectFrom('users').where('id', '=', user.id).select(['last_login_at']).executeTakeFirst() as { last_login_at?: unknown } | undefined
  return parseSqlDateTime(row?.last_login_at ?? null)
}
async function accessTokenCount(): Promise<number> {
  return (await db.primary.selectFrom('oauth_access_tokens').select('id').execute()).length
}
async function refused(response: Response, why: string): Promise<void> {
  assert.equal(response.status, 401, why)
  assert.equal(response.headers.get('Set-Cookie'), null, why)
}

const device = await authenticator()
try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255), password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await ensureFrameworkAuthTables()
  await db.insertInto('users').values({ ...user, password: 'unused', created_at: sqlDateTime() }).execute()
  await db.insertInto('users').values({ id: 8, email: 'other@example.com', name: 'Other', password: 'unused', created_at: sqlDateTime() }).execute()

  const enrolment = wire(await GenerateRegistration.handle(request({})))
  device.useChallenge(Buffer.from(enrolment.challenge, 'base64url'))
  const attResp = registrationCredentialToJSON(device.registration() as never)
  attResp.response.transports = ['usb', 'nfc', 'carrier-pigeon']
  assert.deepEqual(wire(await VerifyRegistration.handle(request({ attResp }))), { verified: true })
  const [stored] = await getUserPasskeys(user.id)
  assert.deepEqual(JSON.parse(stored!.transports!).sort(), ['nfc', 'usb'], 'the transports are the ones the browser reported')

  // The public answer has one shape, whoever is asked about.
  const known = await options()
  assert.deepEqual(known.allowCredentials, [{ id: stored!.id, type: 'public-key' }])
  for (const email of ['nobody@example.com', 'other@example.com']) {
    const unknown = await options(email)
    assert.deepEqual(Object.keys(unknown).sort(), Object.keys(known).sort())
    assert.deepEqual(unknown.allowCredentials.map((item: any) => [Object.keys(item), item.id.length]), [[['id', 'type'], stored!.id.length]])
    assert.deepEqual((await options(email)).allowCredentials, unknown.allowCredentials, 'asking twice gives the same answer')
    await refused(await signIn(assertion(unknown.challenge, 1), email), 'another address')
  }

  const issuedAt = new Date('2030-01-02T03:04:05.000Z')
  setSystemTime(issuedAt)
  const first = await options()
  // Anybody can ask for this person's options meanwhile.
  await options()
  const res = assertion(first.challenge, 2)
  const success = await signIn(res)
  assert.equal(success.status, 200, await success.clone().text())
  const body = await success.json() as Record<string, unknown>
  assert.equal(body.verified, true)
  assert.equal(body.access_token, body.token)
  assert.equal(body.token_type, 'Bearer')
  assert.equal(body.expires_in, 120)
  assert.equal(body.refresh_token, undefined)
  assert.deepEqual(body.user, user)
  const cookie = success.headers.get('Set-Cookie') ?? ''
  for (const part of [/^auth-token=/, /Max-Age=120/, /HttpOnly/, /SameSite=Lax/, /Secure/])
    assert.match(cookie, part)
  assert(await findToken(String(body.access_token)))
  const storedToken = await db.primary.selectFrom('oauth_access_tokens').select(['expires_at']).executeTakeFirstOrThrow()
  assert.equal(parseSqlDateTime(storedToken.expires_at)?.getTime(), issuedAt.getTime() + 120_000)
  assert.equal(await accessTokenCount(), 1)
  assert.equal((await db.primary.selectFrom('oauth_refresh_tokens').select('id').execute()).length, 0)
  assert.equal((await lastLoginAt())?.getTime(), issuedAt.getTime(), 'a passkey sign-in records users.last_login_at')
  // Cleared so a refused attempt below that stamped anyway would show.
  await db.updateTable('users').set({ last_login_at: null } as never).where('id', '=', user.id).execute()

  await refused(await signIn(res), 'a replay')
  await refused(await signIn(assertion(Buffer.alloc(32, 1).toString('base64url'), 3)), 'a challenge nobody issued')
  await refused(await signIn(assertion((await options()).challenge, 2)), 'a counter that did not advance')
  const tampered = assertion((await options()).challenge, 4)
  tampered.response.signature = `${tampered.response.signature.slice(0, -4)}AAAA`
  await refused(await signIn(tampered), 'a bad signature')
  await refused(await signIn({ id: stored!.id }), 'a credential without a response')
  setSystemTime(issuedAt)
  const late = assertion((await options()).challenge, 5)
  setSystemTime(new Date(issuedAt.getTime() + 6 * 60_000))
  await refused(await signIn(late), 'an expired challenge')
  assert.equal(await accessTokenCount(), 1)
  assert.equal(await lastLoginAt(), null, 'a refused passkey is not a sign-in')

  // Keys written before base64url, by this route itself, still sign in.
  setSystemTime(issuedAt)
  const bytes = [...Buffer.from(stored!.cred_public_key, 'base64url')]
  for (const [index, legacy] of [JSON.stringify(bytes), JSON.stringify({ ...bytes })].entries()) {
    await db.updateTable('passkeys').set({ cred_public_key: legacy } as never).where('id', '=', stored!.id).execute()
    assert.equal((await signIn(assertion((await options()).challenge, 10 + index))).status, 200)
  }

  console.log('passkey login action OK')
}
finally {
  setSystemTime()
  await releaseOrm()
  await closeDatabaseConnection()
}
