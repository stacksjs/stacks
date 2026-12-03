// Passkey re-authentication for a signed-in user (stacksjs/stacks#3590).
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { authenticator } from '../helpers/webauthn-device'

const database = process.env.DB_DATABASE_PATH!
const { db, ensureDatabaseConfigLoaded, initializeDbConfig, closeDatabaseConnection } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })
const { configureOrm, releaseOrm } = await import('bun-query-builder')
configureOrm({ database })
const { ormReady } = await import('@stacksjs/orm')
await ormReady
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { beginPasskeyRegistration, finishPasskeyRegistration, beginPasskeyAuthentication, beginPasskeyConfirmation, finishPasskeyConfirmation, PasskeyError } = await import('../../src/passkeys')
const { registrationCredentialToJSON, authenticationCredentialToJSON } = await import('@stacksjs/ts-auth')
const party = { origin: 'https://example.com', name: 'Example' }
try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, password TEXT)').execute()
  await db.insertInto('users').values([{ id: 1, email: 'one@example.com', password: null }, { id: 2, email: 'two@example.com', password: null }] as never).execute()
  await ensureFrameworkAuthTables()
  const one = await authenticator()
  const two = await authenticator()
  for (const [id, device] of [[1, one], [2, two]] as const) {
    const registration = await beginPasskeyRegistration({ id, email: `${id}@example.com` }, party)
    device.useChallenge(Buffer.from(registration.options.challenge, 'base64url'))
    await finishPasskeyRegistration(id, registration.ceremony, registrationCredentialToJSON(device.registration()), party)
  }
  let counter = 1

  // A user with no passkey cannot start one.
  await db.insertInto('users').values({ id: 3, email: 'three@example.com', password: null } as never).execute()
  await assert.rejects(beginPasskeyConfirmation(3, party), PasskeyError)

  // The options list only the user's own passkeys.
  const confirmation = await beginPasskeyConfirmation(1, party)
  assert.equal(confirmation.options.allowCredentials?.length, 1)

  // Bound to the user: another user's ceremony is refused, and so is the right one by the wrong user.
  one.useChallenge(Buffer.from(confirmation.options.challenge, 'base64url'))
  const assertion = authenticationCredentialToJSON(one.assertion(counter++))
  await assert.rejects(finishPasskeyConfirmation(2, confirmation.ceremony, assertion, party), PasskeyError)
  // The refusal above did not consume it: ceremonies are claimed only by their own user.
  await finishPasskeyConfirmation(1, confirmation.ceremony, assertion, party)
  // One use.
  await assert.rejects(finishPasskeyConfirmation(1, confirmation.ceremony, assertion, party), PasskeyError)

  // Another user's passkey answering user 1's ceremony is refused.
  const borrowed = await beginPasskeyConfirmation(1, party)
  two.useChallenge(Buffer.from(borrowed.options.challenge, 'base64url'))
  await assert.rejects(finishPasskeyConfirmation(1, borrowed.ceremony, authenticationCredentialToJSON(two.assertion(1)), party), PasskeyError)

  // A sign-in ceremony cannot stand in for a confirmation.
  const signIn = await beginPasskeyAuthentication(party)
  one.useChallenge(Buffer.from(signIn.options.challenge, 'base64url'))
  await assert.rejects(finishPasskeyConfirmation(1, signIn.ceremony, authenticationCredentialToJSON(one.assertion(counter++)), party), PasskeyError)

  console.log('passkey confirmation OK')
}
finally {
  await closeDatabaseConnection()
  await releaseOrm()
}
