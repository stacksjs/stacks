import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { setSystemTime } from 'bun:test'
import { authenticator } from '../helpers/webauthn-device'

// POST /auth/passkeys/authentication, the discoverable passkey sign-in, run
// end to end: a real ES256 assertion, the shipped action, a real SQLite file.
const database = process.env.DB_DATABASE_PATH
assert(database)

const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
config.auth.passkeys = { ...config.auth.passkeys, enabled: true, origin: 'https://example.com', name: 'Example' }

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, closeDatabaseConnection, parseSqlDateTime } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })
const { configureOrm, releaseOrm } = await import('bun-query-builder')
configureOrm({ database })
const { ormReady } = await import('@stacksjs/orm')
await ormReady
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { beginPasskeyAuthentication, beginPasskeyRegistration, finishPasskeyRegistration } = await import('../../src/passkeys')
const { findToken } = await import('../../src/tokens')
const { authenticationCredentialToJSON, registrationCredentialToJSON } = await import('@stacksjs/ts-auth')
const PasskeyAuthenticationAction = (await import('../../../../defaults/app/Actions/Auth/PasskeyAuthenticationAction')).default

const party = { origin: 'https://example.com', name: 'Example' }
const user = { id: 1, name: 'Passkey Only', email: 'passkey-only@example.com' }

function request(body: Record<string, unknown>, origin = party.origin): any {
  return { headers: new Headers({ origin }), all: () => body, get: (key: string) => body[key] }
}

// users.last_login_at feeds access reviews (stacksjs/stacks#3606).
async function lastLoginAt(): Promise<number | null> {
  const row = await db.primary.selectFrom('users').where('id', '=', user.id).select(['last_login_at']).executeTakeFirst() as { last_login_at?: unknown } | undefined
  return parseSqlDateTime(row?.last_login_at ?? null)?.getTime() ?? null
}

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255), password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await ensureFrameworkAuthTables()
  await db.insertInto('users').values({ ...user, password: null } as never).execute()

  const device = await authenticator()
  const enrolment = await beginPasskeyRegistration(user, party)
  device.useChallenge(Buffer.from(enrolment.options.challenge, 'base64url'))
  await finishPasskeyRegistration(user.id, enrolment.ceremony, registrationCredentialToJSON(device.registration()), party)

  // A page on another origin is refused before the assertion is looked at.
  const elsewhere = await beginPasskeyAuthentication(party)
  device.useChallenge(Buffer.from(elsewhere.options.challenge, 'base64url'))
  const foreign = await PasskeyAuthenticationAction.handle(request({ ceremony: elsewhere.ceremony, credential: authenticationCredentialToJSON(device.assertion(1)) }, 'https://evil.example')) as Response
  assert.equal(foreign.status, 403)
  assert.equal(await lastLoginAt(), null, 'a refused origin is not a sign-in')

  const signedIn = new Date('2030-03-04T05:06:07.000Z')
  setSystemTime(signedIn)
  const ceremony = await beginPasskeyAuthentication(party)
  device.useChallenge(Buffer.from(ceremony.options.challenge, 'base64url'))
  const body = { ceremony: ceremony.ceremony, credential: authenticationCredentialToJSON(device.assertion(2)) }
  const success = await PasskeyAuthenticationAction.handle(request(body)) as Response
  assert.equal(success.status, 200, await success.clone().text())
  const session = await success.json() as { token: string, user: { id: number, email: string } }
  assert.equal(Number(session.user.id), user.id)
  assert.match(success.headers.get('Set-Cookie') ?? '', /^auth-token=.*HttpOnly/)
  assert(await findToken(session.token))
  assert.equal(await lastLoginAt(), signedIn.getTime(), 'a passkey sign-in records users.last_login_at')

  // A replayed ceremony is refused and records nothing.
  await db.updateTable('users').set({ last_login_at: null } as never).execute()
  const replay = await PasskeyAuthenticationAction.handle(request(body)) as Response
  assert.equal(replay.status, 400)
  assert.equal(replay.headers.get('Set-Cookie'), null)
  assert.equal(await lastLoginAt(), null, 'a replayed passkey ceremony is not a sign-in')

  console.log('passkey authentication action OK')
}
finally {
  setSystemTime()
  await releaseOrm()
  await closeDatabaseConnection()
}
