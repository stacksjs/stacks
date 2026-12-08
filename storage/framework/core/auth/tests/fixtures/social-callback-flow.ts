/**
 * The default social sign-in routes end to end, against real SQLite and the
 * real GitHub driver with the network stubbed: redirect, callback, handoff.
 * Spawned by social-callback-flow.test.ts so the config and fetch stubs stay
 * out of the shared test process.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { releaseOrm } from 'bun-query-builder'

const database = process.env.DB_DATABASE_PATH
assert(database)

const { closeDatabaseConnection, db, ensureDatabaseConfigLoaded, initializeDbConfig, migrateAuthTables, sqlDateTime } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({
  app: { env: 'test' },
  database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } },
})
const { configureOrm } = await import('bun-query-builder')
configureOrm({ database })
const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady.catch(() => undefined)
const { ormReady } = await import('@stacksjs/orm')
await ormReady

;(config as any).services = {
  github: { clientId: 'gh-client', clientSecret: 'gh-secret', redirectUrl: 'https://app.test/auth/github/callback', scopes: ['user:email'] },
}
;(config as any).auth = { ...(config as any).auth, registration: { ...(config as any).auth?.registration, personalTeams: true } }
;(config as any).app = { ...(config as any).app, key: 'base64:dGVzdC1rZXktdGVzdC1rZXktdGVzdC1rZXktMTIzNA==', url: 'https://app.test' }

let profile = { id: 4242, login: 'octo', name: 'Octo Cat', email: 'octo@example.com', verified: true }
let exchanges = 0
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: unknown) => {
  const url = String(input instanceof Request ? input.url : input)
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
  if (url.startsWith('https://github.com/login/oauth/access_token')) {
    exchanges++
    return json({ access_token: 'gh-access' })
  }
  if (url === 'https://api.github.com/user')
    return json({ id: profile.id, login: profile.login, name: profile.name, avatar_url: null, email: profile.email })
  if (url === 'https://api.github.com/user/emails')
    return json([{ email: profile.email, primary: true, verified: profile.verified }])
  return realFetch(input as Request)
}) as typeof fetch

const { default: SocialRedirectAction } = await import('../../../../defaults/app/Actions/Auth/SocialRedirectAction')
const { default: SocialCallbackAction } = await import('../../../../defaults/app/Actions/Auth/SocialCallbackAction')
const { default: SessionHandoffAction } = await import('../../../../defaults/app/Actions/Auth/SessionHandoffAction')
const { createSessionHandoff, redeemSessionHandoff } = await import('../../src/session-handoff')
const { readSessionHandoffCode } = await import('@stacksjs/composables')
const { listen } = await import('@stacksjs/events')
const registered: Array<Record<string, unknown>> = []
listen('user:registered', (payload: Record<string, unknown>) => {
  registered.push(payload)
})

interface FakeRequestInit { params?: Record<string, string>, query?: Record<string, string>, form?: Record<string, string>, body?: Record<string, unknown>, cookie?: string, method?: string }
function fakeRequest(init: FakeRequestInit): RequestInstance {
  const values: Record<string, unknown> = { ...init.query, ...init.body }
  return {
    // A routed request always has its URL, and the hand-off reads it to decide
    // whether the CSRF cookie it rotates is marked Secure.
    url: 'https://app.test/auth',
    method: init.method ?? 'GET',
    headers: new Headers(init.cookie ? { cookie: init.cookie } : {}),
    formBody: init.form,
    getParam: (name: string) => init.params?.[name],
    get: (name: string) => values[name],
  } as unknown as RequestInstance
}

/** `name=value` pairs from Set-Cookie headers, for the next request's Cookie header. */
function cookieJar(response: Response, existing = ''): string {
  const jar = new Map(existing.split('; ').filter(Boolean).map(pair => [pair.split('=')[0]!, pair] as const))
  for (const header of response.headers.getSetCookie()) {
    const pair = header.split(';')[0]!
    const [name, value] = [pair.split('=')[0]!, pair.slice(pair.indexOf('=') + 1)]
    if (value) jar.set(name, pair)
    else jar.delete(name)
  }
  return [...jar.values()].join('; ')
}

async function startFlow(query: Record<string, string> = {}) {
  const redirect = await SocialRedirectAction.handle(fakeRequest({ params: { provider: 'github' }, query })) as Response
  assert.equal(redirect.status, 302)
  const location = new URL(redirect.headers.get('Location')!)
  const state = location.searchParams.get('state')!
  assert.match(state, /^[a-f0-9]{64}$/)
  return { state, cookie: cookieJar(redirect), redirect }
}

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, name TEXT, email VARCHAR(255) UNIQUE, password TEXT, email_verified_at TIMESTAMP, password_changed_at TIMESTAMP, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await db.unsafe('CREATE TABLE social_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, provider_user_id TEXT NOT NULL, provider_email TEXT, user_id INTEGER, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await db.unsafe('CREATE TABLE teams (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, name TEXT, member_count INTEGER, status TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  await db.unsafe('CREATE TABLE team_members (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, team_id INTEGER, user_id INTEGER, role TEXT, status TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()
  const migrated = await migrateAuthTables()
  assert.ok(migrated.success, migrated.error)

  // 1. The redirect stores digests only and binds the flow to this browser.
  const flow = await startFlow({ redirect_to: '/account?tab=1' })
  assert.match(flow.redirect.headers.getSetCookie()[0]!, /HttpOnly; SameSite=Lax/)
  const stored = await db.selectFrom('oauth_flows').selectAll().execute()
  assert.equal(stored.length, 1)
  assert.equal(stored[0]!.state_digest, createHash('sha256').update(flow.state).digest('hex'))
  assert.equal(stored[0]!.purpose, 'social:github')

  // 2. Login CSRF: the attacker's state and code, in a browser without the
  //    flow cookie, is refused before the code is exchanged.
  const forged = await SocialCallbackAction.handle(fakeRequest({ params: { provider: 'github' }, query: { state: flow.state, code: 'attacker-code' } })) as Response
  assert.equal(forged.status, 302)
  assert.match(forged.headers.get('Location')!, /^\/login\?social_error=/)
  assert.equal(exchanges, 0, 'a forged callback never reaches the token endpoint')

  // A state that was never issued is refused the same way.
  const unknown = await SocialCallbackAction.handle(fakeRequest({ params: { provider: 'github' }, query: { state: 'b'.repeat(64), code: 'x' }, cookie: flow.cookie })) as Response
  assert.match(unknown.headers.get('Location')!, /social_error=/)

  // 3. The real browser completes, and gets a one-use code, not tokens, on
  //    the login page, which redeems it and then goes on to `redirect_to`.
  const callback = await SocialCallbackAction.handle(fakeRequest({ params: { provider: 'github' }, query: { state: flow.state, code: 'real-code' }, cookie: flow.cookie })) as Response
  assert.equal(callback.status, 302)
  assert.equal(exchanges, 1)
  const landing = callback.headers.get('Location')!
  assert.ok(landing.startsWith('/login?redirect=%2Faccount%3Ftab%3D1#stx_handoff='), landing)
  assert.ok(!/stx_auth|access|refresh/.test(landing), 'no bearer credential in the URL')
  const code = readSessionHandoffCode(landing.slice(landing.indexOf('#')))!
  assert.match(code, /^[a-f0-9]{64}$/)
  const browser = cookieJar(callback, flow.cookie)

  // The flow state is spent: replaying the callback fails.
  const replay = await SocialCallbackAction.handle(fakeRequest({ params: { provider: 'github' }, query: { state: flow.state, code: 'real-code' }, cookie: flow.cookie })) as Response
  assert.match(replay.headers.get('Location')!, /social_error=/)
  assert.equal(exchanges, 1)

  // 4. Another browser holding the code cannot redeem it.
  const stolen = await SessionHandoffAction.handle(fakeRequest({ method: 'POST', body: { code } })) as Response
  assert.equal(stolen.status, 401)
  // The callback created the account and the stolen code bought nothing, so
  // there is no sign-in yet for an access review to see (stacksjs/stacks#3606).
  const beforeRedeem = await db.selectFrom('users').select(['last_login_at']).where('email', '=', 'octo@example.com').executeTakeFirstOrThrow() as { last_login_at: unknown }
  assert.equal(beforeRedeem.last_login_at, null, 'a provider callback without a redeemed handoff is not a sign-in')

  // 5. The browser that holds the binding cookie can, once.
  const redeemed = await SessionHandoffAction.handle(fakeRequest({ method: 'POST', body: { code }, cookie: browser })) as Response
  assert.equal(redeemed.status, 200, await redeemed.clone().text())
  const session = await redeemed.json() as Record<string, any>
  assert.ok(session.access_token)
  assert.equal(session.user.email, 'octo@example.com')
  assert.ok(redeemed.headers.getSetCookie().some(header => /HttpOnly/.test(header) && !header.startsWith('stacks_oauth_')), 'auth cookie set')
  // The spent binding cookie is cleared in the same answer, so every cookie the
  // action set has to reach the browser, not only the last one.
  assert.ok(redeemed.headers.getSetCookie().some(header => header.startsWith('stacks_oauth_') && /Max-Age=0/.test(header)), 'the spent hand-off cookie is cleared')
  // Signing in rotates the CSRF token, as password sign-in does, so a token
  // planted before the sign-in is not the one the session goes on to trust.
  const rotatedCsrf = redeemed.headers.getSetCookie().filter(header => header.startsWith('X-CSRF-Token='))
  assert.equal(rotatedCsrf.length, 1, 'the redeemed hand-off issues one fresh CSRF cookie')
  assert.match(rotatedCsrf[0]!, /^X-CSRF-Token=[a-f0-9]{64}; /)
  assert.ok(/; Secure$/.test(rotatedCsrf[0]!), 'an HTTPS request gets a Secure CSRF cookie')
  const user = await db.selectFrom('users').selectAll().where('email', '=', 'octo@example.com').executeTakeFirstOrThrow()
  assert.ok(user.email_verified_at, 'a provider-verified sign-up starts verified')

  // A sign-up through a provider is a registration like a password one: the
  // personal team (`auth.registration.personalTeams`) and `user:registered`.
  const memberships = await db.selectFrom('team_members').selectAll().where('user_id', '=', Number(user.id)).execute() as Array<{ team_id: number, role: string }>
  assert.equal(memberships.length, 1, 'a social sign-up gets its personal team')
  assert.equal(memberships[0]!.role, 'owner')
  const team = await db.selectFrom('teams').selectAll().where('id', '=', memberships[0]!.team_id).executeTakeFirstOrThrow() as { name: string }
  assert.equal(team.name, "Octo Cat's Team")
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(registered.length, 1, 'user:registered fires once for the created account')
  assert.deepEqual(registered[0], { id: Number(user.id), email: 'octo@example.com', name: 'Octo', to: 'octo@example.com', provider: 'github' })
  assert.ok(user.last_login_at, 'the redeemed handoff records the sign-in')

  const again = await SessionHandoffAction.handle(fakeRequest({ method: 'POST', body: { code }, cookie: browser })) as Response
  assert.equal(again.status, 401)

  // 6. An unverified local account with the same address is not linked onto.
  await db.insertInto('users').values({ name: 'Squatter', email: 'victim@example.com', password: 'x', created_at: sqlDateTime() } as never).execute()
  profile = { id: 777, login: 'victim', name: 'Victim', email: 'victim@example.com', verified: true }
  const squat = await startFlow()
  const refused = await SocialCallbackAction.handle(fakeRequest({ params: { provider: 'github' }, query: { state: squat.state, code: 'c' }, cookie: squat.cookie })) as Response
  assert.match(decodeURIComponent(refused.headers.get('Location')!), /has not been verified/)
  assert.equal((await db.selectFrom('social_accounts').selectAll().where('provider_user_id', '=', '777').execute()).length, 0)

  // 7. A provider error (the user cancelled) clears the flow too.
  const cancelled = await startFlow()
  const cancel = await SocialCallbackAction.handle(fakeRequest({ params: { provider: 'github' }, query: { state: cancelled.state, error: 'access_denied' }, cookie: cancelled.cookie })) as Response
  assert.match(decodeURIComponent(cancel.headers.get('Location')!), /cancelled/)
  assert.ok(cancel.headers.getSetCookie().some(header => header.includes('Max-Age=0')))

  // 8. An off-site redirect_to is dropped.
  const offsite = await startFlow({ redirect_to: '//evil.example/x' })
  const offsiteCallback = await SocialCallbackAction.handle(fakeRequest({ params: { provider: 'github' }, query: { state: offsite.state, code: 'c' }, cookie: offsite.cookie })) as Response
  profile = { id: 4242, login: 'octo', name: 'Octo Cat', email: 'octo@example.com', verified: true }
  assert.ok(offsiteCallback.headers.get('Location')!.startsWith('/login#stx_handoff=') || /social_error/.test(offsiteCallback.headers.get('Location')!))

  // 9. A PKCE-style handoff for a native client redeems with its verifier only.
  const verifier = 'native-verifier-'.padEnd(64, 'x')
  const native = await createSessionHandoff(Number(user.id), { bindTo: { challenge: createHash('sha256').update(verifier).digest('hex') } })
  assert.equal(native.cookie, null)
  assert.equal(await redeemSessionHandoff(native.code, 'wrong'), null)
  assert.deepEqual(await redeemSessionHandoff(native.code, verifier), { userId: Number(user.id), data: null })
  assert.equal(await redeemSessionHandoff(native.code, verifier), null)

  // 10. An account with 2FA on stops at the challenge password sign-in
  //     returns. Redeeming the handoff mints no session until a code is
  //     verified, so a linked provider is not a way around the second factor
  //     (stacksjs/stacks#3596).
  const { generateTwoFactorSecret, generateTwoFactorToken } = await import('../../src/authenticator')
  const { stashPendingTwoFactorSecret } = await import('../../src/two-factor')
  const { confirmTwoFactorSetup } = await import('../../src/two-factor-recovery-codes')
  const { default: VerifyTwoFactorLoginAction } = await import('../../../../defaults/app/Actions/Auth/VerifyTwoFactorLoginAction')
  const totp = generateTwoFactorSecret()
  await stashPendingTwoFactorSecret(Number(user.id), totp)
  const setup = await confirmTwoFactorSetup(Number(user.id), await generateTwoFactorToken(totp))
  if (!setup.enabled)
    throw new Error(`2FA setup did not complete: ${setup.reason}`)

  const guarded = await startFlow()
  const guardedCallback = await SocialCallbackAction.handle(fakeRequest({ params: { provider: 'github' }, query: { state: guarded.state, code: 'c' }, cookie: guarded.cookie })) as Response
  const guardedLanding = guardedCallback.headers.get('Location')!
  const guardedCode = readSessionHandoffCode(guardedLanding.slice(guardedLanding.indexOf('#')))!
  assert.match(guardedCode, /^[a-f0-9]{64}$/, guardedLanding)
  const challenged = await SessionHandoffAction.handle(fakeRequest({ method: 'POST', body: { code: guardedCode }, cookie: cookieJar(guardedCallback, guarded.cookie) })) as Response
  assert.equal(challenged.status, 200, await challenged.clone().text())
  const challenge = await challenged.json() as Record<string, any>
  assert.equal(challenge.requires_two_factor, true, 'a 2FA account is asked for its second factor')
  assert.match(String(challenge.challenge_token), /\S{16,}/)
  assert.equal(challenge.access_token, undefined, 'no session before the second factor')
  assert.equal(challenge.token, undefined)
  assert.equal(challenge.refresh_token, undefined)
  assert.ok(challenged.headers.getSetCookie().every(header => header.startsWith('stacks_oauth_')), 'only the spent handoff cookie is cleared; no auth cookie')

  // The code is spent either way: it cannot be redeemed again for a session.
  const retried = await SessionHandoffAction.handle(fakeRequest({ method: 'POST', body: { code: guardedCode }, cookie: cookieJar(guardedCallback, guarded.cookie) })) as Response
  assert.equal(retried.status, 401)

  // A wrong code is refused, and the challenge is single use.
  const wrong = await VerifyTwoFactorLoginAction.handle(fakeRequest({ method: 'POST', body: { challenge_token: challenge.challenge_token, code: '000000' } })) as Response
  assert.equal(wrong.status, 401)

  // A fresh sign-in with a right code (here a recovery code) gets the session.
  const second = await startFlow()
  const secondCallback = await SocialCallbackAction.handle(fakeRequest({ params: { provider: 'github' }, query: { state: second.state, code: 'c' }, cookie: second.cookie })) as Response
  const secondLanding = secondCallback.headers.get('Location')!
  const secondCode = readSessionHandoffCode(secondLanding.slice(secondLanding.indexOf('#')))!
  const secondChallenge = await (await SessionHandoffAction.handle(fakeRequest({ method: 'POST', body: { code: secondCode }, cookie: cookieJar(secondCallback, second.cookie) })) as Response).json() as Record<string, any>
  assert.equal(secondChallenge.requires_two_factor, true)
  const verified = await VerifyTwoFactorLoginAction.handle(fakeRequest({ method: 'POST', body: { challenge_token: secondChallenge.challenge_token, code: setup.recoveryCodes[0] } })) as Response
  assert.equal(verified.status, 200, await verified.clone().text())
  const verifiedSession = await verified.json() as Record<string, any>
  assert.ok(verifiedSession.access_token)
  assert.equal(verifiedSession.user.email, 'octo@example.com')

  // Signing in again through a linked provider is not a registration.
  assert.equal(registered.length, 1, 'later sign-ins do not fire user:registered')
  assert.equal((await db.selectFrom('team_members').selectAll().where('user_id', '=', Number(user.id)).execute()).length, 1, 'and create no further team')

  console.log('social callback flow OK')
}
finally {
  globalThis.fetch = realFetch
  releaseOrm()
  await closeDatabaseConnection()
}
