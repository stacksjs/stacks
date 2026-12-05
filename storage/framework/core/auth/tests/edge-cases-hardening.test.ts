import { afterEach, describe, expect, it } from 'bun:test'
import { createHmac } from 'node:crypto'
import { generateTOTP, verifyTOTP } from '@stacksjs/ts-auth'
import {
  authCookie,
  authCookieToken,
  buildJwksDocument,
  clearAuthCookie,
  computeAtHash,
  createS256CodeChallenge,
  generateOidcSigningKey,
  generatePkceVerifier,
  generateTwoFactorSecret,
  generateTwoFactorToken,
  generateTwoFactorUri,
  isValidOAuthRedirectUri,
  isValidOAuthState,
  isValidPkceVerifier,
  issueIdToken,
  OAuthTokenRequestError,
  OidcTokenVerificationError,
  parseOAuthAuthorizationRequest,
  parseOAuthIntrospectionRequest,
  parseOAuthRevocationRequest,
  parseOAuthTokenRequest,
  passkeyDescriptors,
  RateLimiter,
  resetDefaultOidcSigningKey,
  shouldSecureAuthCookie,
  twoFactorQrCode,
  verifyIdToken,
  verifyS256CodeChallenge,
  verifyTwoFactorCode,
} from '../src'
import { parseEnterpriseSamlXml, verifiedEnterpriseSamlResponse } from '../src/enterprise-saml-xml'
import { TokenManager } from '../src/token'

const prevAppKey = process.env.APP_KEY

afterEach(() => {
  RateLimiter.useMemoryStore()
  resetDefaultOidcSigningKey()
  if (prevAppKey === undefined) delete process.env.APP_KEY
  else process.env.APP_KEY = prevAppKey
})

describe('@stacksjs/auth — security & protocol hardening', () => {
  it('verifies TOTP RFC 6238 vectors, window skew, and authenticator URI/QR generation', async () => {
    // RFC 6238 SHA-1 test secret ASCII "12345678901234567890" -> Base32 "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
    const rfcSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
    const realNow = Date.now
    try {
      const vectors: Array<[number, string]> = [
        [59_000, '94287082'],
        [1_111_111_109_000, '07081804'],
        [1_234_567_890_000, '89005924'],
        [2_000_000_000_000, '69279037'],
      ]
      for (const [tsMs, expected] of vectors) {
        Date.now = () => tsMs
        expect(await generateTOTP({ secret: rfcSecret, digits: 8, step: 30 })).toBe(expected)
        expect(await verifyTOTP(expected, { secret: rfcSecret, digits: 8, step: 30, window: 0 })).toBe(true)
      }

      // Clock skew window check: token from T=59s fails at T=119s with window=0, passes at T=89s with window=1
      Date.now = () => 119_000
      expect(await verifyTOTP('94287082', { secret: rfcSecret, digits: 8, step: 30, window: 0 })).toBe(false)
      Date.now = () => 89_000
      expect(await verifyTOTP('94287082', { secret: rfcSecret, digits: 8, step: 30, window: 1 })).toBe(true)
    }
    finally {
      Date.now = realNow
    }

    // Wrapper round-trip
    const secret = generateTwoFactorSecret()
    const token = await generateTwoFactorToken(secret)
    expect(token).toMatch(/^\d{6}$/)
    expect(await verifyTwoFactorCode(token, secret)).toBe(true)
    expect(await verifyTwoFactorCode('000000', secret) && await verifyTwoFactorCode('999999', secret)).toBe(false)

    const uri = generateTwoFactorUri('ada@example.com', 'StacksApp', secret)
    expect(uri).toStartWith('otpauth://totp/')
    expect(uri).toContain(`secret=${secret}`)
    const svg = twoFactorQrCode(uri, 200)
    expect(svg).toContain('<svg')
  })

  it('hardens OIDC JWT verification against alg:none, HS256, RS256/ES256 confusion, non-object JSON, tampering, and NaN skew/nbf', async () => {
    const rsaKey = await generateOidcSigningKey('RS256', 'rsa-k1')
    const ecKey = await generateOidcSigningKey('ES256', 'ec-k1')
    const jwks = buildJwksDocument([rsaKey, ecKey])
    expect(jwks.keys).toHaveLength(2)
    expect((jwks.keys[0] as unknown as Record<string, unknown>).d).toBeUndefined()

    const now = 1_750_000_000
    const idToken = await issueIdToken({
      sub: 'user-42',
      iss: 'https://auth.example.com',
      aud: ['client-a', 'client-b'],
      azp: 'client-b',
      nonce: 'n-123',
      atHash: computeAtHash('access-token-xyz'),
      issuedAt: now,
      expiresInSeconds: 600,
      claims: { nbf: now },
    }, rsaKey)

    const verified = await verifyIdToken(idToken, {
      keys: [rsaKey.publicJwk],
      issuer: 'https://auth.example.com',
      audience: 'client-b',
      nonce: 'n-123',
      nowSeconds: now,
    })
    expect(verified.payload.sub).toBe('user-42')
    expect(verified.payload.at_hash).toBe(computeAtHash('access-token-xyz'))

    // 1. alg: none and HS256 rejected
    const payloadB64 = idToken.split('.')[1]!
    const algNone = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${payloadB64}.`
    await expect(verifyIdToken(algNone, { keys: [rsaKey] })).rejects.toBeInstanceOf(OidcTokenVerificationError)

    const hs256Header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: 'rsa-k1' })).toString('base64url')
    const hs256Sig = createHmac('sha256', 'secret').update(`${hs256Header}.${payloadB64}`).digest('base64url')
    await expect(verifyIdToken(`${hs256Header}.${payloadB64}.${hs256Sig}`, { keys: [rsaKey] })).rejects.toBeInstanceOf(OidcTokenVerificationError)

    // 2. Algorithm confusion: ES256 token with omitted kid against single RS256 key MUST be rejected
    const esNoKidHeader = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT' })).toString('base64url')
    await expect(verifyIdToken(`${esNoKidHeader}.${payloadB64}.AAAA`, { keys: [rsaKey.publicJwk] }))
      .rejects.toThrow(/No matching signing key/i)

    // 3. Non-object JSON header / payload (`null`, `[]`) throw OidcTokenVerificationError (not raw TypeError)
    const nullB64 = Buffer.from('null').toString('base64url')
    const arrB64 = Buffer.from('[]').toString('base64url')
    await expect(verifyIdToken(`${nullB64}.${payloadB64}.AAAA`, { keys: [rsaKey] })).rejects.toBeInstanceOf(OidcTokenVerificationError)
    await expect(verifyIdToken(`${idToken.split('.')[0]}.${arrB64}.AAAA`, { keys: [rsaKey] })).rejects.toBeInstanceOf(OidcTokenVerificationError)

    // 4. Payload tampering invalidates signature
    const tamperedPayload = Buffer.from(JSON.stringify({ ...verified.payload, sub: 'admin' })).toString('base64url')
    await expect(verifyIdToken(`${idToken.split('.')[0]}.${tamperedPayload}.${idToken.split('.')[2]}`, { keys: [rsaKey], nowSeconds: now }))
      .rejects.toThrow(/Invalid JWT signature/)

    // 5. Expiry, nbf, issuer, audience, nonce checks
    await expect(verifyIdToken(idToken, { keys: [rsaKey], nowSeconds: now + 600 })).rejects.toThrow(/expired/i)
    await expect(verifyIdToken(idToken, { keys: [rsaKey], nowSeconds: now - 1 })).rejects.toThrow(/not yet valid/i)
    await expect(verifyIdToken(idToken, { keys: [rsaKey], nowSeconds: now, issuer: 'https://evil.test' })).rejects.toThrow(/Issuer mismatch/)
    await expect(verifyIdToken(idToken, { keys: [rsaKey], nowSeconds: now, audience: 'wrong-aud' })).rejects.toThrow(/Audience mismatch/)
    await expect(verifyIdToken(idToken, { keys: [rsaKey], nowSeconds: now, nonce: 'wrong-nonce' })).rejects.toThrow(/Nonce mismatch/)

    // 6. Malformed string nbf claim must be rejected (not silently ignored)
    const badNbfToken = await issueIdToken({
      sub: 'user-42',
      iss: 'https://auth.example.com',
      aud: 'client-a',
      issuedAt: now,
      expiresInSeconds: 600,
      claims: { nbf: 'tomorrow' },
    }, ecKey)
    await expect(verifyIdToken(badNbfToken, { keys: [ecKey], nowSeconds: now })).rejects.toThrow(/not yet valid/i)

    // 7. NaN / negative clockToleranceSeconds must throw RangeError (never bypass exp/nbf)
    await expect(verifyIdToken(idToken, { keys: [rsaKey], nowSeconds: now + 9999, clockToleranceSeconds: Number.NaN })).rejects.toThrow(RangeError)
    await expect(verifyIdToken(idToken, { keys: [rsaKey], nowSeconds: now, clockToleranceSeconds: -5 })).rejects.toThrow(RangeError)
  })

  it('validates TokenManager.generateJWT expiry bounds and requires APP_KEY', () => {
    delete process.env.APP_KEY
    expect(() => TokenManager.generateJWT(1)).toThrow(/APP_KEY/)

    process.env.APP_KEY = '0123456789abcdef0123456789abcdef'
    expect(() => TokenManager.generateJWT(1, 0)).toThrow(RangeError)
    expect(() => TokenManager.generateJWT(1, -60)).toThrow(RangeError)
    expect(() => TokenManager.generateJWT(1, Number.NaN)).toThrow(RangeError)
    expect(() => TokenManager.generateJWT(1, Number.POSITIVE_INFINITY)).toThrow(RangeError)

    const jwt1 = TokenManager.generateJWT(42, 300)
    const jwt2 = TokenManager.generateJWT(42, 300)
    expect(jwt1).not.toBe(jwt2) // unique jti
    const [, pB64] = jwt1.split('.')
    const payload = JSON.parse(Buffer.from(pB64!, 'base64url').toString('utf8')) as { sub: number, exp: number, iat: number, jti: string }
    expect(payload.sub).toBe(42)
    expect(payload.exp - payload.iat).toBe(300)
    expect(payload.jti).toHaveLength(32)
  })

  it('enforces RFC 7636 PKCE test vectors, verifier bounds, and OAuth request/redirect validation', async () => {
    // RFC 7636 Appendix B test vector
    const rfcVerifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
    const rfcChallenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
    expect(await createS256CodeChallenge(rfcVerifier)).toBe(rfcChallenge)
    expect(await verifyS256CodeChallenge(rfcVerifier, rfcChallenge)).toBe(true)
    expect(await verifyS256CodeChallenge(generatePkceVerifier(), rfcChallenge)).toBe(false)

    // Length & character boundaries
    expect(isValidPkceVerifier('a'.repeat(42))).toBe(false)
    expect(isValidPkceVerifier('a'.repeat(43))).toBe(true)
    expect(isValidPkceVerifier('a'.repeat(128))).toBe(true)
    expect(isValidPkceVerifier('a'.repeat(129))).toBe(false)
    expect(isValidPkceVerifier(`${'a'.repeat(42)} `)).toBe(false)
    await expect(createS256CodeChallenge('short')).rejects.toThrow(TypeError)

    // OAuth redirect URI hardening (blocks CRLF/tab/wildcard/creds/hash/remote http)
    expect(isValidOAuthRedirectUri('https://app.example.com/callback')).toBe(true)
    expect(isValidOAuthRedirectUri('http://127.0.0.1:8080/cb')).toBe(true)
    expect(isValidOAuthRedirectUri('http://[::1]:8080/cb')).toBe(true)
    expect(isValidOAuthRedirectUri('http://example.com/cb')).toBe(false)
    expect(isValidOAuthRedirectUri('https://app.example.com/cb\r\n')).toBe(false)
    expect(isValidOAuthRedirectUri('https://app.example.com/\tcb')).toBe(false)
    expect(isValidOAuthRedirectUri('https://app.example.com/*')).toBe(false)
    expect(isValidOAuthRedirectUri('https://user:pass@app.example.com/cb')).toBe(false)
    expect(isValidOAuthRedirectUri('https://app.example.com/cb#frag')).toBe(false)
    expect(isValidOAuthState('valid-state-123')).toBe(true)
    expect(isValidOAuthState('bad\r\nstate')).toBe(false)
    expect(isValidOAuthState('')).toBe(false)

    // Duplicate query params in authorization request rejected
    expect(() => parseOAuthAuthorizationRequest('response_type=code&response_type=token&client_id=1&redirect_uri=https://a.test/cb&code_challenge=a&code_challenge_method=S256'))
      .toThrow(/must not be repeated/)

    // Token request rejects combined Basic + body client_id, body client_secret, and non-Basic client_credentials
    const basic = `Basic ${Buffer.from('12:super-secret').toString('base64')}`
    expect(() => parseOAuthTokenRequest('grant_type=client_credentials&client_id=12', basic)).toThrow(OAuthTokenRequestError)
    expect(() => parseOAuthTokenRequest('grant_type=client_credentials&client_id=12&client_secret=super-secret')).toThrow(OAuthTokenRequestError)
    expect(() => parseOAuthTokenRequest('grant_type=client_credentials&client_id=12')).toThrow(OAuthTokenRequestError)
    const okCc = parseOAuthTokenRequest('grant_type=client_credentials&scope=read%20write', basic)
    expect(okCc).toEqual({ grantType: 'client_credentials', clientId: 12, clientSecret: 'super-secret', scopes: ['read', 'write'] })

    // Revocation & introspection reject unsupported token_type_hint & missing Basic auth
    expect(() => parseOAuthRevocationRequest('token=abc&token_type_hint=jwt', basic)).toThrow(OAuthTokenRequestError)
    expect(() => parseOAuthIntrospectionRequest('token=abc')).toThrow(OAuthTokenRequestError)
  })

  it('blocks XXE/DTD entities and XML Signature Wrapping (duplicate IDs / missing signature) in SAML XML parser', () => {
    // XXE & Billion Laughs rejected before DOM parsing
    expect(() => parseEnterpriseSamlXml('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><Response/>'))
      .toThrow(/entities are not allowed/i)
    expect(() => parseEnterpriseSamlXml('<!entity a "lol"><Response/>')).toThrow(/entities are not allowed/i)

    // Duplicate IDs (including case-variant id/ID) rejected to block XSW attacks
    const dupIdXml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_resp1"><saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" id="_resp1"/></samlp:Response>`
    expect(() => verifiedEnterpriseSamlResponse(dupIdXml, '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----'))
      .toThrow(/IDs must be unique/i)

    // Unsigned root Response rejected
    const unsignedXml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_resp1"/>`
    expect(() => verifiedEnterpriseSamlResponse(unsignedXml, '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----'))
      .toThrow(/One signed root Response is required/i)
  })

  it('hardens auth cookies against attribute/CRLF injection, enforces Secure heuristics, and isolates passkey descriptors', () => {
    expect(() => authCookie('tok', { name: 'bad; HttpOnly=false' })).toThrow(TypeError)
    expect(() => authCookie('tok', { name: 'bad\r\nX-Evil: 1' })).toThrow(TypeError)
    expect(() => authCookie('tok', { path: '/; Domain=evil.com' })).toThrow(TypeError)
    expect(() => authCookie('tok', { domain: 'evil.com\r\nSet-Cookie: a=1' })).toThrow(TypeError)
    expect(() => authCookie('tok', { maxAge: Number.NaN })).toThrow(RangeError)
    expect(() => authCookie('tok', { maxAge: -10 })).toThrow(RangeError)
    expect(() => authCookie('tok', { sameSite: 'Evil' as any })).toThrow(TypeError)

    const validCookie = authCookie('tok+1/2', { name: 'auth-token', maxAge: 120.9, secure: true, sameSite: 'Strict' })
    expect(validCookie).toContain('auth-token=tok%2B1%2F2')
    expect(validCookie).toContain('Max-Age=120')
    expect(validCookie).toContain('HttpOnly')
    expect(validCookie).toContain('SameSite=Strict')
    expect(validCookie).toContain('Secure')

    expect(clearAuthCookie({ name: 'auth-token', secure: true })).toContain('Max-Age=0')

    // shouldSecureAuthCookie: HTTPS always true, non-loopback HTTP true, loopback HTTP false, 'development' fails closed (true)
    expect(shouldSecureAuthCookie({ url: 'https://localhost:3000' })).toBe(true)
    expect(shouldSecureAuthCookie({ url: 'http://app.example.com' })).toBe(true)
    expect(shouldSecureAuthCookie({ url: 'http://localhost:3000' })).toBe(false)
    expect(shouldSecureAuthCookie({ url: 'http://127.0.0.1:3000' })).toBe(false)
    expect(shouldSecureAuthCookie({ url: '', env: 'development' })).toBe(true)
    expect(shouldSecureAuthCookie({ url: '', env: 'local' })).toBe(false)

    // Malformed first matching auth cookie must NOT fall through to an attacker's second duplicate cookie
    const dupReq = new Request('https://app.test/', {
      headers: { Cookie: 'auth-token=%E0%A4%A; auth-token=attacker-token' },
    })
    expect(authCookieToken(dupReq, { name: 'auth-token' })).toBeUndefined()

    // passkeyDescriptors filters unknown transports safely
    const descs = passkeyDescriptors([{
      id: 'cred-1',
      cred_public_key: 'pk',
      user_id: 1,
      webauthn_user_id: 'u1',
      counter: 0,
      credential_type: 'public-key',
      device_type: 'singleDevice',
      backup_eligible: false,
      backup_status: false,
      transports: JSON.stringify(['internal', 'usb', 'invalid-transport']),
      last_used_at: null,
    }])
    expect(descs).toEqual([{ id: 'cred-1', type: 'public-key', transports: ['internal', 'usb'] }])
  })

  it('enforces case-insensitive login lockout, key isolation, and reset on Auth RateLimiter', async () => {
    RateLimiter.useMemoryStore()
    const victim = `Victim.${Date.now()}@Example.com`
    const other = `Other.${Date.now()}@Example.com`

    for (let i = 0; i < 4; i++) {
      await RateLimiter.recordFailedAttempt(victim)
      expect(await RateLimiter.isRateLimited(victim.toLowerCase())).toBe(false)
    }

    // 5th failure locks account (case-insensitively) and validateAttempt throws 429
    await RateLimiter.recordFailedAttempt(victim.toUpperCase())
    expect(await RateLimiter.isRateLimited(victim.toLowerCase())).toBe(true)
    expect(await RateLimiter.isRateLimited(other)).toBe(false)

    let caught: unknown
    try {
      await RateLimiter.validateAttempt(victim.toLowerCase())
    }
    catch (err) {
      caught = err
    }
    expect((caught as { status?: number })?.status).toBe(429)

    await RateLimiter.resetAttempts(victim)
    expect(await RateLimiter.isRateLimited(victim)).toBe(false)
  })
})
