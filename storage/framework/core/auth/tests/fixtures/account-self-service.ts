import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { mock } from 'bun:test'

const directory = process.env.STACKS_ACCOUNT_DIRECTORY
assert(directory)
const dialect = process.env.DB_CONNECTION
assert(dialect === 'sqlite' || dialect === 'postgres')
const file = process.env.DB_DATABASE_PATH
if (dialect === 'sqlite') assert(file && resolve(file).startsWith(`${resolve(directory)}/`))
else {
  assert(['127.0.0.1', 'localhost', '::1'].includes(process.env.DB_HOST!))
  assert(process.env.DB_DATABASE?.startsWith('stacks_account_'))
}

const sent: Array<{ to: string, subject: string, text: string }> = []
const realEmail = { ...await import('@stacksjs/email') }
mock.module('@stacksjs/email', () => ({ ...realEmail, mail: { sendOrFail: async (message: { to: string, subject: string, text: string }) => { sent.push(message) } } }))

const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
config.app.key = 'account-self-service-fixture-key'
const { db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: {
  default: dialect, connections: dialect === 'sqlite' ? { sqlite: { database: file } } : {
    postgres: { name: process.env.DB_DATABASE!, host: process.env.DB_HOST!, port: Number(process.env.DB_PORT), username: process.env.DB_USERNAME!, password: process.env.DB_PASSWORD! },
  }, queryLogging: { enabled: false },
} })
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const auth = await import('../../src/index')
const { listen } = await import('@stacksjs/events')
const heard: Array<[string, Record<string, unknown>]> = []
for (const event of ['user:social-linked', 'user:social-unlinked'] as const)
  listen(event, ((payload: Record<string, unknown>) => { heard.push([event, payload]) }) as never)

const failures: string[] = []
async function check(name: string, run: () => Promise<void>) {
  try { await run(); console.log(`PASS ${name}`) }
  catch (error) { failures.push(`${name}: ${error instanceof Error ? error.stack : error}`) }
}
async function rejects(promise: Promise<unknown>, reason: string) {
  await assert.rejects(promise, (error: unknown) => (error as { reason?: string }).reason === reason)
}
const linkToken = () => /\/email\/change\/([^\s]+)/.exec(sent.at(-1)!.text)![1]!
const emailOf = async (id: number) => (await db.selectFrom('users').where('id', '=', id).select(['email']).executeTakeFirst() as { email: string }).email

try {
  const id = dialect === 'sqlite' ? 'INTEGER' : 'BIGINT'
  await db.unsafe(`CREATE TABLE users (id ${id} PRIMARY KEY, name TEXT, email VARCHAR(255) UNIQUE, password TEXT, email_verified_at TIMESTAMP, created_at TIMESTAMP, updated_at TIMESTAMP)`).execute()
  await db.unsafe(`CREATE TABLE social_accounts (id ${dialect === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : 'BIGSERIAL PRIMARY KEY'}, user_id ${id}, provider TEXT, provider_user_id TEXT, provider_email TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)`).execute()
  await ensureFrameworkAuthTables()
  await db.insertInto('users').values([
    { id: 1, name: 'Ada', email: 'ada@example.invalid', password: 'x' },
    { id: 2, name: 'Bo', email: 'bo@example.invalid', password: 'x' },
  ] as never).execute()

  await check('a change is sent to the new address and changes nothing yet', async () => {
    const request = await auth.requestEmailChange(1, ' Ada.New@Example.invalid ')
    assert.equal(request.email, 'ada.new@example.invalid')
    assert.equal(sent.at(-1)!.to, 'ada.new@example.invalid')
    assert.equal(await emailOf(1), 'ada@example.invalid')
  })

  await check('following the link changes and verifies the address, and tells the old one', async () => {
    await db.insertInto('email_verifications').values({ user_id: 1, token: 'stale', expires_at: '2099-01-01 00:00:00' } as never).execute()
    const changed = await auth.confirmEmailChange(linkToken())
    assert.deepEqual(changed, { userId: 1, previousEmail: 'ada@example.invalid', email: 'ada.new@example.invalid' })
    const user = await db.selectFrom('users').where('id', '=', 1).select(['email', 'email_verified_at']).executeTakeFirst() as { email: string, email_verified_at: unknown }
    assert.equal(user.email, 'ada.new@example.invalid')
    assert(user.email_verified_at)
    assert.equal((await db.selectFrom('email_verifications').where('user_id', '=', 1).selectAll().execute()).length, 0)
    await new Promise(resolve => setTimeout(resolve, 10))
    assert(sent.some(message => message.to === 'ada@example.invalid' && /was changed/.test(message.subject)))
  })

  await check('a link works once, and using one spends the others', async () => {
    await auth.requestEmailChange(1, 'first@example.invalid')
    const first = linkToken()
    await auth.requestEmailChange(1, 'second@example.invalid')
    const second = linkToken()
    await auth.confirmEmailChange(second)
    await rejects(auth.confirmEmailChange(first), 'invalid-link')
    await rejects(auth.confirmEmailChange(second), 'invalid-link')
    assert.equal(await emailOf(1), 'second@example.invalid')
  })

  await check('a forged, tampered or expired link is refused', async () => {
    await auth.requestEmailChange(1, 'third@example.invalid')
    const [body, signature] = linkToken().split('.')
    const claim = JSON.parse(Buffer.from(body!, 'base64url').toString())
    const forged = Buffer.from(JSON.stringify({ ...claim, e: 'attacker@example.invalid' })).toString('base64url')
    await rejects(auth.confirmEmailChange(`${forged}.${signature}`), 'invalid-link')
    await rejects(auth.confirmEmailChange('not-a-token'), 'invalid-link')
    const expired = auth.issueEmailChangeToken(1, 'second@example.invalid', 'late@example.invalid', new Date(Date.now() - 1000))
    await rejects(auth.confirmEmailChange(expired), 'expired')
    assert.equal(await emailOf(1), 'second@example.invalid')
  })

  await check('an address another account uses is refused, at request and at confirmation', async () => {
    await rejects(auth.requestEmailChange(1, 'BO@example.invalid'), 'taken')
    await rejects(auth.requestEmailChange(1, 'second@example.invalid'), 'same-email')
    await rejects(auth.requestEmailChange(1, 'not an address'), 'invalid-email')
    await auth.requestEmailChange(1, 'contested@example.invalid')
    const token = linkToken()
    await db.updateTable('users').set({ email: 'contested@example.invalid' } as never).where('id', '=', 2).execute()
    await rejects(auth.confirmEmailChange(token), 'taken')
  })

  await check('provider accounts are listed, connected and kept to one account', async () => {
    const linked = await auth.linkSocialAccount(1, 'github', { id: '42', email: 'Ada@GitHub.invalid' } as never)
    assert.equal(linked.email, 'ada@github.invalid')
    assert.deepEqual((await auth.socialAccounts(1)).map(a => a.provider), ['github'])
    await rejects(auth.linkSocialAccount(1, 'github', { id: '42' } as never), 'already-linked')
    await rejects(auth.linkSocialAccount(2, 'github', { id: '42' } as never), 'linked-elsewhere')
    assert.deepEqual(await auth.socialAccounts(2), [])
    // One announcement, for the link made; none for the two refused.
    assert.deepEqual(heard.splice(0), [['user:social-linked', { id: 1, email: await emailOf(1), provider: 'github', providerEmail: 'ada@github.invalid', automatic: false }]])
  })

  await check('the only way back in cannot be disconnected; with a verified address it can', async () => {
    await db.updateTable('users').set({ email_verified_at: null } as never).where('id', '=', 1).execute()
    const [account] = await auth.socialAccounts(1)
    await rejects(auth.unlinkSocialAccount(1, account!.id), 'last-sign-in-method')
    await rejects(auth.unlinkSocialAccount(2, account!.id), 'not-found')
    await db.updateTable('users').set({ email_verified_at: '2030-01-01 00:00:00' } as never).where('id', '=', 1).execute()
    assert.equal((await auth.unlinkSocialAccount(1, account!.id)).provider, 'github')
    assert.deepEqual(await auth.socialAccounts(1), [])
    assert.deepEqual(heard.splice(0), [['user:social-unlinked', { id: 1, email: await emailOf(1), provider: 'github', providerEmail: 'ada@github.invalid', automatic: false }]])
  })
}
finally {
  if (failures.length) {
    console.error(failures.join('\n'))
    process.exitCode = 1
  }
  else {
    console.log('account self-service OK')
  }
}
