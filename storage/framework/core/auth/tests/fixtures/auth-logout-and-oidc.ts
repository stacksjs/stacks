import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { basename, dirname } from 'node:path'

assert(process.env.DB_DATABASE_PATH && basename(dirname(process.env.DB_DATABASE_PATH)).startsWith('stacks-auth-parity-'))

const { overridesReady } = await import('@stacksjs/config')
await overridesReady

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection, sqlDateTime } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({
  app: { env: 'test' },
  database: {
    default: 'sqlite',
    connections: { sqlite: { database: process.env.DB_DATABASE_PATH } },
    queryLogging: { enabled: false },
  },
})

const { configureOrm, releaseOrm } = await import('bun-query-builder')
configureOrm({ database: process.env.DB_DATABASE_PATH })
const { ormReady } = await import('@stacksjs/orm')
await ormReady

const { makeHash } = await import('@stacksjs/security')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { createToken, findToken, validateRefreshToken } = await import('../../src/tokens')
const { Auth } = await import('../../src/authentication')
const { sessionCheck } = await import('../../src/session-auth')
const { resolveOAuthProviderConfig } = await import('../../src/oauth-provider')
const { createOAuthAuthorizationServer } = await import('../../src/oauth-server')
const { registerOAuthClient } = await import('../../src/oauth-client-registration')
const { createOAuthGrant } = await import('../../src/oauth-grants')
const { issueAuthorizationCode } = await import('../../src/oauth-authorization-codes')
const { generateOidcSigningKey, verifyIdToken } = await import('../../src/oauth-oidc')

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT, password TEXT, password_changed_at TIMESTAMP)').execute()
  await db.unsafe('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, ip_address TEXT, user_agent TEXT, payload TEXT, last_activity INTEGER, expires_at TIMESTAMP)').execute()
  await ensureFrameworkAuthTables()

  const passwordHash = await makeHash('correct-horse-battery')
  await db.insertInto('users').values([
    { id: 101, name: 'Alice', email: 'alice@example.test', password: passwordHash },
    { id: 102, name: 'Bob', email: 'bob@example.test', password: passwordHash },
  ]).execute()

  // -------------------------------------------------------------------------
  // 1. Auth.logoutOtherDevices
  // -------------------------------------------------------------------------
  const currentPair = await createToken(101, 'laptop', ['*'])
  const phonePair = await createToken(101, 'phone', ['*'])
  const tabletPair = await createToken(101, 'tablet', ['*'])
  const bobPair = await createToken(102, 'bob-laptop', ['*'])

  const future = sqlDateTime(new Date(Date.now() + 3_600_000))
  const nowSec = Math.floor(Date.now() / 1000)
  await db.insertInto('sessions').values([
    { id: 'sess-current', user_id: 101, payload: '{}', last_activity: nowSec, expires_at: future },
    { id: 'sess-other-1', user_id: 101, payload: '{}', last_activity: nowSec, expires_at: future },
    { id: 'sess-bob', user_id: 102, payload: '{}', last_activity: nowSec, expires_at: future },
  ]).execute()

  const aliceUser = { id: 101, email: 'alice@example.test', password: passwordHash } as never

  // Wrong password must reject without revoking anything
  await assert.rejects(
    Auth.logoutOtherDevices('wrong-password', {
      user: aliceUser,
      exceptTokenId: currentPair.accessToken.id,
      exceptSessionId: 'sess-current',
    }),
    /does not match/,
  )
  assert.ok(await findToken(phonePair.plainTextToken), 'Wrong password must not revoke other tokens')
  assert.equal(await sessionCheck('sess-other-1'), true, 'Wrong password must not destroy other sessions')

  // Correct password revokes all other tokens and sessions, keeping current token & session + Bob's
  const outcome = await Auth.logoutOtherDevices('correct-horse-battery', {
    user: aliceUser,
    exceptTokenId: currentPair.accessToken.id,
    exceptSessionId: 'sess-current',
  })
  assert.equal(outcome.keptTokenId, currentPair.accessToken.id)
  assert.equal(outcome.keptSessionId, 'sess-current')

  assert.ok(await findToken(currentPair.plainTextToken), 'Current access token preserved')
  assert.equal(await validateRefreshToken(currentPair.refreshToken!), true, 'Current refresh token preserved')
  assert.equal(await findToken(phonePair.plainTextToken), null, 'Other token revoked')
  assert.equal(await validateRefreshToken(phonePair.refreshToken!), false, 'Other refresh token revoked')
  assert.equal(await findToken(tabletPair.plainTextToken), null, 'Second other token revoked')
  assert.ok(await findToken(bobPair.plainTextToken), 'Unrelated user token untouched')

  assert.equal(await sessionCheck('sess-current'), true, 'Current session preserved')
  assert.equal(await sessionCheck('sess-other-1'), false, 'Other session destroyed')
  assert.equal(await sessionCheck('sess-bob'), true, 'Unrelated user session untouched')

  // -------------------------------------------------------------------------
  // 2. OIDC server discovery, JWKS, and id_token issuance on openid scope
  // -------------------------------------------------------------------------
  const signingKey = await generateOidcSigningKey('ES256')
  const provider = resolveOAuthProviderConfig({
    enabled: true,
    issuer: 'https://id.example.test',
    scopes: {
      openid: { description: 'OpenID Connect sign-in' },
      profile: { description: 'Read profile' },
      email: { description: 'Read email' },
    },
    subjectEligibility: async () => true,
  })!

  const server = createOAuthAuthorizationServer({
    provider,
    consentPage: '/oauth/consent',
    authenticate: async () => ({ type: 'users', id: 101, label: 'Alice' }),
    oidc: {
      signingKey,
      idTokenSigningAlgs: ['ES256'],
      resolveIdTokenClaims: async (token) => {
        if (token.subjectId === 101) {
          return { email: 'alice@example.test', emailVerified: true, name: 'Alice' }
        }
        return null
      },
    },
  })

  const discoveryRes = server.openidConfiguration()
  assert.equal(discoveryRes.status, 200)
  const discovery = await discoveryRes.json() as Record<string, unknown>
  assert.equal(discovery.issuer, 'https://id.example.test')
  assert.equal(discovery.jwks_uri, 'https://id.example.test/.well-known/jwks.json')
  assert.equal(discovery.userinfo_endpoint, 'https://id.example.test/oauth/userinfo')
  assert.deepEqual(discovery.id_token_signing_alg_values_supported, ['ES256'])

  const jwksRes = await server.jwks()
  assert.equal(jwksRes.status, 200)
  const jwks = await jwksRes.json() as { keys: Array<{ kid: string, alg: string, d?: string }> }
  assert.equal(jwks.keys.length, 1)
  assert.equal(jwks.keys[0]!.kid, signingKey.kid)
  assert.equal(jwks.keys[0]!.d, undefined)

  // Provision an OAuth client with openid scope and exchange an authorization code
  const { client } = await registerOAuthClient(provider, 101, {
    name: 'OIDC Relying Party',
    type: 'public',
    tokenEndpointAuthMethod: 'none',
    redirectUris: ['https://rp.example.test/callback'],
    grantTypes: ['authorization_code', 'refresh_token'],
    scopes: ['openid', 'profile', 'email'],
    resources: [],
  })

  const verifier = 'a'.repeat(64)
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url')
  const grant = await createOAuthGrant({
    clientId: Number(client.id),
    subjectType: 'users',
    subjectId: 101,
    scopes: ['openid', 'profile', 'email'],
    resources: [],
    audiences: [],
  })
  const authCode = await issueAuthorizationCode({
    grantId: grant.id,
    redirectUri: 'https://rp.example.test/callback',
    codeChallenge: challenge,
    lifetimeMs: 60_000,
  })

  const tokenRes = await server.token(new Request('https://id.example.test/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: String(client.id),
      code: authCode,
      redirect_uri: 'https://rp.example.test/callback',
      code_verifier: verifier,
    }).toString(),
  }))

  assert.equal(tokenRes.status, 200)
  const tokenJson = await tokenRes.json() as Record<string, unknown>
  assert.equal(typeof tokenJson.access_token, 'string')
  assert.equal(typeof tokenJson.id_token, 'string', 'Token endpoint must issue id_token when openid scope is granted')

  const verified = await verifyIdToken(tokenJson.id_token as string, {
    issuer: 'https://id.example.test',
    audience: String(client.id),
    keys: jwks.keys as never,
  })
  assert.equal(verified.payload.sub, '101')
  assert.equal(verified.payload.email, 'alice@example.test')
  assert.equal(verified.payload.email_verified, true)
  assert.equal(verified.payload.name, 'Alice')
  assert.equal(typeof verified.payload.at_hash, 'string')

  console.log('PASS auth logoutOtherDevices and OIDC token issuance')
}
finally {
  await releaseOrm()
  await resetDatabaseConnection()
}
