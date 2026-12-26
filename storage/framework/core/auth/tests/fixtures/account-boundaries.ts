import assert from 'node:assert/strict'

// Who a request may act as, over real tables: tenants by membership, posts by
// their author's account, a confirmed password by the session that typed it,
// remember-me tokens under parallel requests, and passkey sign-in options that
// say nothing about who has an account.
const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
config.app.key = 'account-boundaries-fixture-key'
config.app.url = 'https://app.example'
const { db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH } }, queryLogging: { enabled: false } } })
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const auth = await import('../../src/index')
const { makeHash } = await import('@stacksjs/security')

const failures: string[] = []
async function check(name: string, run: () => Promise<void>) {
  try { await run(); console.log(`PASS ${name}`) }
  catch (error) { failures.push(`${name}: ${error instanceof Error ? error.stack : error}`) }
}

await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, uuid TEXT, name TEXT, email VARCHAR(255) UNIQUE, password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
await ensureFrameworkAuthTables()
const password = await makeHash('right-password')
await db.insertInto('users').values([
  { id: 1, name: 'Sam', email: 'sam@example.invalid', password },
  { id: 2, name: 'Sam', email: 'other.sam@example.invalid', password },
  { id: 7, name: 'Kim', email: 'kim@example.invalid', password },
] as never).execute()

const { resolveTenantId } = await import('../../../../defaults/app/Middleware/ResolveTenant')
const at = (host: string, user: unknown, headers: Record<string, string> = {}) => resolveTenantId({
  url: `https://${host}/api/items`, headers: new Headers({ host, ...headers }), _authenticatedUser: user,
} as never)
const refused = (promise: Promise<unknown>) => assert.rejects(promise, (error: unknown) => (error as { status?: number }).status === 403)

await check('an app with no teams keeps resolving tenants by subdomain', async () => {
  assert.equal(await at('acme.example.com', { id: 1 }), 'acme')
})

await db.unsafe('CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT)').execute()
await db.unsafe('CREATE TABLE team_members (id INTEGER PRIMARY KEY, team_id INTEGER, user_id INTEGER, role TEXT, status TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
await db.insertInto('teams' as never).values([{ id: 10, name: 'Acme' }, { id: 20, name: 'Globex' }] as never).execute()
await db.insertInto('team_members' as never).values([
  { team_id: 10, user_id: 1, role: 'owner', status: 'active' },
  { team_id: 20, user_id: 1, role: 'member', status: 'invited' },
] as never).execute()

await check('a team id is open to its active members only', async () => {
  assert.equal(await at('app.example.com', { id: 1 }, { 'x-tenant-id': '10' }), '10')
  await refused(at('app.example.com', { id: 1 }, { 'x-tenant-id': '20' }))
  await refused(at('app.example.com', { id: 7 }, { 'x-tenant-id': '10' }))
})

await check('with no tenant named, the team the user works in', async () => {
  assert.equal(await at('app.example.com', { id: 1 }), 10)
  assert.equal(await at('app.example.com', { id: 7 }), null)
})

await db.unsafe('ALTER TABLE teams ADD COLUMN slug TEXT').execute()
await db.unsafe('UPDATE teams SET slug = \'acme\' WHERE id = 10').execute()
await db.unsafe('UPDATE teams SET slug = \'globex\' WHERE id = 20').execute()

await check('a tenant subdomain is open to its members only', async () => {
  assert.equal(await at('acme.example.com', { id: 1 }), 'acme')
  await refused(at('globex.example.com', { id: 1 }))
  await refused(at('acme.example.com', { id: 7 }))
  assert.equal(await at('globex.example.com', { id: 7, role: 'superadmin' }), 'globex')
  assert.equal(await at('acme.example.com', undefined), 'acme')
})

await db.unsafe('CREATE TABLE authors (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, user_id INTEGER, name TEXT, email TEXT UNIQUE, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
await db.unsafe('CREATE TABLE post_revisions (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, post_id INTEGER, author_id INTEGER, revision INTEGER, title TEXT, content TEXT, excerpt TEXT, slug TEXT, meta_description TEXT, note TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
await db.unsafe('CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, author_id INTEGER, title TEXT, excerpt TEXT, content TEXT, poster TEXT, slug TEXT, status TEXT, views INTEGER, is_featured INTEGER, published_at TIMESTAMP, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()

await check('two people with one name are two authors', async () => {
  const { authors } = await import('@stacksjs/cms')
  // Takes id 1, so the ids of authors and of users no longer line up.
  await authors.findOrCreate({ name: 'Kim', email: 'kim@example.invalid' })
  const first = await authors.findOrCreate({ name: 'Sam', email: 'sam@example.invalid' })
  const second = await authors.findOrCreate({ name: 'Sam', email: 'other.sam@example.invalid' })
  assert.notEqual(first.id, second.id)
  assert.equal((await authors.findOrCreate({ name: 'Renamed', email: 'sam@example.invalid' })).id, first.id)
})

await check('a post is edited and deleted by whoever wrote it', async () => {
  const PostUpdate = (await import('../../../../defaults/app/Actions/Cms/PostUpdateAction')).default
  const PostDestroy = (await import('../../../../defaults/app/Actions/Cms/PostDestroyAction')).default
  // Kim's account is 7 and author 1. Account 1 is somebody else.
  await db.insertInto('posts').values({ id: 1, author_id: 1, title: 'Before', content: 'x', status: 'draft' } as never).execute()
  const request = (id: number, data: Record<string, unknown> = {}) => ({
    getParam: () => '1',
    get: (field: string) => data[field],
    only: (fields: string[]) => Object.fromEntries(Object.entries(data).filter(([field]) => fields.includes(field))),
    validate: async () => {},
    user: async () => ({ id }),
  }) as never
  assert.equal((await PostUpdate.handle(request(1, { title: 'Taken' })) as Response).status, 403)
  assert.equal((await PostDestroy.handle(request(1)) as Response).status, 403)
  assert.equal((await PostUpdate.handle(request(7, { title: 'After' })) as Response).status, 200)
  assert.equal((await db.selectFrom('posts').select(['title']).executeTakeFirst() as { title: string }).title, 'After')
  assert.equal((await PostDestroy.handle(request(7)) as Response).status, 200)
})

await check('requests sent together with one remember-me cookie are all signed in, and one rotates it', async () => {
  const store = new auth.DatabaseRememberTokenStore()
  await store.ensureSchema()
  const created = await auth.createRememberToken(1, { store })
  const verify = () => auth.verifyRememberCookie(created.cookie, store, { graceSeconds: auth.REMEMBER_ROTATION_GRACE_SECONDS })
  const results = await Promise.all([verify(), verify(), verify()])
  assert.deepEqual(results.map(result => result.valid), [true, true, true])
  const rotated = results.flatMap(result => result.rotated ? [result.rotated] : [])
  assert.equal(rotated.length, 1)
  assert.equal((await auth.verifyRememberCookie(rotated[0]!.cookie, store, { rotate: false })).valid, true)
  const late = Date.now() + (auth.REMEMBER_ROTATION_GRACE_SECONDS + 1) * 1000
  assert.equal((await auth.verifyRememberCookie(created.cookie, store, { graceSeconds: 30, now: late })).valid, false)
  await auth.revokeRememberTokens(1, store)
  assert.equal((await verify()).valid, false)
})

await check('a password confirmation covers the session that made it', async () => {
  const ConfirmPassword = (await import('../../../../defaults/app/Actions/Password/ConfirmPasswordAction')).default
  const middleware = auth.createPasswordConfirmMiddleware()
  const signedIn = async () => (await auth.Auth.loginUsingId(1))!.token
  const [laptop, phone] = [await signedIn(), await signedIn()]
  const protectedPage = async (token: string) => {
    const request = Object.assign(new Request('https://app.example/api/keys', { headers: { authorization: `Bearer ${token}` } }), { _authenticatedUser: { id: 1 } })
    return (await middleware(request, () => new Response('ok'))).status
  }
  const { enhanceRequest, runWithRequest } = await import('@stacksjs/router')
  const confirm = (token: string, typed: string) => {
    const request = enhanceRequest(new Request('https://app.example/confirm-password', { method: 'POST', headers: { authorization: `Bearer ${token}` } }) as never) as any
    request.user = async () => ({ id: 1, email: 'sam@example.invalid' })
    request.get = (field: string) => field === 'password' ? typed : undefined
    return runWithRequest(request, () => ConfirmPassword.handle(request)) as Promise<Response>
  }

  assert.equal(await protectedPage(laptop), 423)
  assert.equal((await confirm(laptop, 'wrong-password')).status, 422)
  assert.equal(await protectedPage(laptop), 423)
  const confirmed = await confirm(laptop, 'right-password')
  assert.equal(confirmed.status, 200)
  assert.deepEqual(await confirmed.json(), { confirmed: true, expires_in: auth.DEFAULT_PASSWORD_CONFIRM_TIMEOUT_SECONDS })
  assert.equal(await protectedPage(laptop), 200)
  assert.equal(await protectedPage(phone), 423)
})

await check('passkey sign-in options look the same with and without an account', async () => {
  const Options = (await import('../../../../defaults/app/Actions/Auth/GenerateAuthenticationAction')).default
  await db.insertInto('passkeys').values({
    id: 'a-real-credential', cred_public_key: '{}', user_id: 7, webauthn_user_id: 'kim', counter: 1, credential_type: 'public-key',
    device_type: 'singleDevice', backup_eligible: false, backup_status: false, transports: '["internal"]',
  } as never).execute()
  const ask = async (email: string) => await (await Options.handle({ get: () => email } as never) as Response).json() as { allowCredentials: Array<{ id: string }> }
  const [real, noPasskey, nobody] = [await ask('kim@example.invalid'), await ask('sam@example.invalid'), await ask('nobody@example.invalid')]
  assert.equal(real.allowCredentials[0]!.id, 'a-real-credential')
  for (const answer of [noPasskey, nobody]) {
    assert.deepEqual(Object.keys(answer).sort(), Object.keys(real).sort())
    assert.equal(answer.allowCredentials.length, 1)
    assert.deepEqual(Object.keys(answer.allowCredentials[0]!), Object.keys(real.allowCredentials[0]!))
  }
  assert.deepEqual((await ask('Nobody@example.invalid')).allowCredentials, nobody.allowCredentials)
  assert.notDeepEqual(nobody.allowCredentials, noPasskey.allowCredentials)
})

if (failures.length) {
  console.error(failures.join('\n\n'))
  process.exit(1)
}
console.log('account boundaries OK')
process.exit(0)
