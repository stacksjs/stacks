import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildJwksDocument,
  computeAtHash,
  createJwksResponse,
  generateOidcSigningKey,
  getDefaultOidcSigningKey,
  issueIdToken,
  loadOidcSigningKeyFromJwk,
  OidcTokenVerificationError,
  openidConfigurationMetadata,
  openidConfigurationMetadataPath,
  resetDefaultOidcSigningKey,
  setDefaultOidcSigningKey,
  verifyIdToken,
} from '../src/oauth-oidc'
import { resolveOAuthProviderConfig } from '../src/oauth-provider'
import { createOAuthAuthorizationServer } from '../src/oauth-server'

afterEach(() => {
  resetDefaultOidcSigningKey()
})

describe('OIDC discovery & JWKS', () => {
  const provider = resolveOAuthProviderConfig({
    enabled: true,
    issuer: 'https://id.example.com',
    scopes: {
      openid: { description: 'OpenID sign-in' },
      profile: { description: 'Profile info' },
    },
  })!

  test('openidConfigurationMetadataPath derives standard discovery paths', () => {
    expect(openidConfigurationMetadataPath('https://id.example.com')).toBe('/.well-known/openid-configuration')
    expect(openidConfigurationMetadataPath('https://id.example.com/tenant/acme'))
      .toBe('/tenant/acme/.well-known/openid-configuration')
  })

  test('openidConfigurationMetadata extends RFC 8414 metadata with OIDC fields', () => {
    const meta = openidConfigurationMetadata(provider, {
      idTokenSigningAlgs: ['RS256', 'ES256'],
      subjectTypes: ['public', 'pairwise'],
    })

    expect(meta.issuer).toBe('https://id.example.com')
    expect(meta.authorization_endpoint).toBe('https://id.example.com/oauth/authorize')
    expect(meta.token_endpoint).toBe('https://id.example.com/oauth/token')
    expect(meta.jwks_uri).toBe('https://id.example.com/.well-known/jwks.json')
    expect(meta.userinfo_endpoint).toBe('https://id.example.com/oauth/userinfo')
    expect(meta.id_token_signing_alg_values_supported).toEqual(['RS256', 'ES256'])
    expect(meta.subject_types_supported).toEqual(['public', 'pairwise'])
    expect(meta.claims_supported).toContain('sub')
    expect(meta.claims_supported).toContain('email')
    expect(meta.scopes_supported).toEqual(['openid', 'profile'])
  })

  test('generateOidcSigningKey produces stable kid and public-only JWK for RS256 and ES256', async () => {
    const rsaKey = await generateOidcSigningKey('RS256')
    expect(rsaKey.alg).toBe('RS256')
    expect(rsaKey.kid.length).toBeGreaterThan(10)
    expect(rsaKey.publicJwk.kty).toBe('RSA')
    expect(rsaKey.publicJwk.use).toBe('sig')
    expect(rsaKey.publicJwk.n).toBeDefined()
    expect(rsaKey.publicJwk.e).toBeDefined()
    expect('d' in rsaKey.publicJwk).toBe(false)

    const ecKey = await generateOidcSigningKey('ES256')
    expect(ecKey.alg).toBe('ES256')
    expect(ecKey.publicJwk.kty).toBe('EC')
    expect(ecKey.publicJwk.crv).toBe('P-256')
    expect(ecKey.publicJwk.x).toBeDefined()
    expect(ecKey.publicJwk.y).toBeDefined()
    expect('d' in ecKey.publicJwk).toBe(false)

    // Reloading exported private JWK reproduces the exact same thumbprint kid
    const exportedPrivate = await crypto.subtle.exportKey('jwk', ecKey.privateKey)
    const reloaded = await loadOidcSigningKeyFromJwk(exportedPrivate, { alg: 'ES256' })
    expect(reloaded.kid).toBe(ecKey.kid)
    expect(reloaded.publicJwk).toEqual(ecKey.publicJwk)
  })

  test('buildJwksDocument and createJwksResponse serve public keys only', async () => {
    const key1 = await generateOidcSigningKey('ES256', 'key-1')
    const key2 = await generateOidcSigningKey('RS256', 'key-2')

    const doc = buildJwksDocument([key1, key2])
    expect(doc.keys).toHaveLength(2)
    expect(doc.keys.map(k => k.kid)).toEqual(['key-1', 'key-2'])

    const res = await createJwksResponse([key1, key2])
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(await res.json()).toEqual(doc)
  })

  test('createOAuthAuthorizationServer wires openidConfiguration and jwks endpoints', async () => {
    const key = await generateOidcSigningKey('ES256', 'server-key-1')
    const server = createOAuthAuthorizationServer({
      provider,
      consentPage: '/consent',
      authenticate: async () => null,
      oidc: { signingKey: key, idTokenSigningAlgs: ['ES256'] },
    })

    const cfg = await server.openidConfiguration().json() as Record<string, unknown>
    expect(cfg.jwks_uri).toBe('https://id.example.com/.well-known/jwks.json')
    expect(cfg.id_token_signing_alg_values_supported).toEqual(['ES256'])

    const jwks = await (await server.jwks()).json() as { keys: Array<{ kid: string }> }
    expect(jwks.keys).toHaveLength(1)
    expect(jwks.keys[0]!.kid).toBe('server-key-1')
  })
})

describe('OIDC ID token issuance & verification', () => {
  test('issueIdToken and verifyIdToken round-trip with RS256 and ES256', async () => {
    for (const alg of ['RS256', 'ES256'] as const) {
      const key = await generateOidcSigningKey(alg)
      const now = 1_700_000_000
      const jwt = await issueIdToken({
        sub: 42,
        aud: 'client-123',
        iss: 'https://id.example.com',
        nonce: 'nonce-xyz',
        authTime: now - 30,
        email: 'jane@example.com',
        emailVerified: true,
        name: 'Jane Doe',
        atHash: computeAtHash('access-token-value'),
        issuedAt: now,
        expiresInSeconds: 3600,
      }, key)

      // Verify using signing key AND using public JWK alone
      for (const keys of [[key], [key.publicJwk]]) {
        const verified = await verifyIdToken(jwt, {
          issuer: 'https://id.example.com',
          audience: 'client-123',
          nonce: 'nonce-xyz',
          keys,
          nowSeconds: now + 60,
        })
        expect(verified.header).toEqual({ alg, typ: 'JWT', kid: key.kid })
        expect(verified.payload.sub).toBe('42')
        expect(verified.payload.email).toBe('jane@example.com')
        expect(verified.payload.email_verified).toBe(true)
        expect(verified.payload.name).toBe('Jane Doe')
        expect(verified.payload.auth_time).toBe(now - 30)
        expect(verified.payload.at_hash).toBe(computeAtHash('access-token-value'))
      }
    }
  })

  test('verifyIdToken rejects tampered signatures, expired tokens, wrong iss/aud/nonce, and alg=none', async () => {
    const key = await generateOidcSigningKey('ES256')
    const now = 1_700_000_000
    const jwt = await issueIdToken({
      sub: 'user-1',
      aud: 'client-a',
      iss: 'https://id.example.com',
      nonce: 'n1',
      issuedAt: now,
      expiresInSeconds: 60,
    }, key)

    // Tampered payload
    const [h, p, s] = jwt.split('.')
    const tamperedPayload = Buffer.from(JSON.stringify({ sub: 'admin', iss: 'https://id.example.com', aud: 'client-a', exp: now + 60, iat: now })).toString('base64url')
    await expect(verifyIdToken(`${h}.${tamperedPayload}.${s}`, { keys: [key], nowSeconds: now + 10 }))
      .rejects.toThrow(OidcTokenVerificationError)

    // Expired
    await expect(verifyIdToken(jwt, { keys: [key], nowSeconds: now + 61 }))
      .rejects.toThrow(/expired/i)

    // Wrong issuer
    await expect(verifyIdToken(jwt, { keys: [key], issuer: 'https://evil.example', nowSeconds: now + 10 }))
      .rejects.toThrow(/issuer/i)

    // Wrong audience
    await expect(verifyIdToken(jwt, { keys: [key], audience: 'client-b', nowSeconds: now + 10 }))
      .rejects.toThrow(/audience/i)

    // Wrong nonce
    await expect(verifyIdToken(jwt, { keys: [key], nonce: 'wrong', nowSeconds: now + 10 }))
      .rejects.toThrow(/nonce/i)

    // Disallowed alg=none
    const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT', kid: key.kid })).toString('base64url')
    await expect(verifyIdToken(`${noneHeader}.${p}.`, { keys: [key], nowSeconds: now + 10 }))
      .rejects.toThrow(/algorithm/i)
  })

  test('default signing key caches a stable kid across calls', async () => {
    const k1 = await getDefaultOidcSigningKey('ES256')
    const k2 = await getDefaultOidcSigningKey('ES256')
    expect(k1.kid).toBe(k2.kid)

    const custom = await generateOidcSigningKey('ES256', 'custom-default')
    setDefaultOidcSigningKey(custom)
    expect((await getDefaultOidcSigningKey('ES256')).kid).toBe('custom-default')
  })
})

describe('Auth.logoutOtherDevices and OIDC token endpoint integration (SQLite)', () => {
  test('verifies password, revokes other tokens/sessions, and issues id_token on openid scope', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stacks-auth-parity-'))
    const configPath = join(directory, 'bunfig.toml')
    await writeFile(configPath, 'preload = []\n')

    try {
      const child = Bun.spawn(
        [process.execPath, `--config=${configPath}`, '--no-env-file', `${import.meta.dir}/fixtures/auth-logout-and-oidc.ts`],
        {
          env: {
            ...process.env,
            APP_ENV: 'test',
            APP_KEY: 'base64:c3RhY2tzLTM1OTgtdHdvLWZhY3Rvci1zZWFsLWtleSE=',
            DB_CONNECTION: 'sqlite',
            DB_DATABASE_PATH: join(directory, 'auth.sqlite'),
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )

      const watchdog = setTimeout(() => child.kill(), 30_000)
      try {
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        expect(code, `${stdout}\n${stderr}`).toBe(0)
        expect(stdout).toContain('PASS auth logoutOtherDevices and OIDC token issuance')
      }
      finally {
        clearTimeout(watchdog)
        child.kill()
      }
    }
    finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 45_000)
})
