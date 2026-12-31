import type { ProviderConfig } from '../abstract'
import type { AppleIdTokenClaims, AppleTokenResponse, ProviderInterface, SocialUser } from '../types'
import { Buffer } from 'node:buffer'
import { createPrivateKey, sign } from 'node:crypto'
import { config } from '@stacksjs/config'
import { AbstractProvider } from '../abstract'
import { ConfigException } from '../exceptions'
import { verifyIdToken } from '../id-token'
import { assertSafePublicHttpsUrl } from '../url-guard'

/**
 * Apple replaces the static client secret with a signed JWT, so its
 * provider config carries the signing inputs instead of clientSecret
 * (which may be left '').
 */
export interface AppleProviderConfig extends ProviderConfig {
  teamId?: string
  keyId?: string
  privateKey?: string
  /**
   * Redeem codes from an app's own Sign in with Apple sheet
   * (ASAuthorizationController) rather than the web flow: `clientId` is the
   * app's bundle ID, there is no authorize URL, and the token request
   * carries no `redirect_uri`, since the app's request had none.
   */
  native?: boolean
}

/** Per-call expectations for {@link AppleProvider.getUserByToken}. */
export interface AppleIdentityOptions {
  /**
   * The nonce the flow started with. When supplied, a token whose `nonce`
   * claim does not match it is refused.
   */
  nonce?: string
}

/**
 * Sign in with Apple (OAuth2 / OIDC).
 *
 * Apple deviates from the other providers in three ways, all handled
 * here so callers keep the same getAuthUrl/getAccessToken/getUserByToken
 * contract:
 *
 * 1. There is no static client secret. Apple requires a short-lived JWT
 *    signed with an ES256 private key (.p8) issued in the developer
 *    portal, scoped by team ID and key ID. `generateClientSecret()`
 *    builds one per token exchange.
 * 2. There is no userinfo endpoint. Identity comes from the `id_token`
 *    returned by the token endpoint, so `getAccessToken()` returns the
 *    id_token (not the access token - there is nothing to spend it on),
 *    and `getUserByToken()` verifies it against Apple's published keys
 *    before reading a single claim. OIDC Core 3.1.3.7 would permit
 *    skipping that for a token this server just redeemed over TLS, and
 *    this driver does not take the exemption: `getUserByToken()` is a
 *    public method taking a string, so a token posted up by an app
 *    reaches it by the same door, and a payload nobody checked is a
 *    payload anybody can write (stacksjs/stacks#2907).
 * 3. When scopes are requested (they are by default: name + email),
 *    Apple mandates `response_mode=form_post` — the callback arrives as
 *    a cross-site POST, not a GET. Applications must register a POST
 *    callback route and use a cookie jar that survives cross-site POSTs
 *    (SameSite=None) if they carry state in cookies.
 *
 * Note that Apple only transmits the user's name (and only on the very
 * first authorization) as a `user` JSON field in the form_post body —
 * it is never part of the id_token. Reading it is the application's
 * job; `SocialUser.name` from this driver is therefore always ''.
 */
export class AppleProvider extends AbstractProvider implements ProviderInterface {
  protected baseUrl = 'https://appleid.apple.com'
  protected teamId: string = ''
  protected keyId: string = ''
  protected privateKey: string = ''
  protected native: boolean = false

  constructor(providerConfig: AppleProviderConfig) {
    super(providerConfig)
    this.teamId = providerConfig.teamId ?? ''
    this.keyId = providerConfig.keyId ?? ''
    this.privateKey = providerConfig.privateKey ?? ''
    this.native = providerConfig.native === true
  }

  private getConfig() {
    // Instance values (constructor args or set*() calls) win over the
    // global config — otherwise setRedirectUrl()/setScopes() are
    // silently ignored, which breaks per-request redirect URIs.
    const providerConfig = {
      clientId: this.clientId || (config.services.apple?.clientId ?? ''),
      teamId: this.teamId || (config.services.apple?.teamId ?? ''),
      keyId: this.keyId || (config.services.apple?.keyId ?? ''),
      // .p8 keys pasted into env files often arrive with literal \n —
      // normalize so createPrivateKey can parse the PEM.
      privateKey: (this.privateKey || (config.services.apple?.privateKey ?? '')).replace(/\\n/g, '\n'),
      // An app's code was issued without a redirect, so it is redeemed without one.
      redirectUrl: this.native ? '' : this.redirectUrl || (config.services.apple?.redirectUrl ?? ''),
      scopes: this._scopes.length > 0
        ? this._scopes
        : (config.services.apple?.scopes ?? ['name', 'email']),
    }
    this.setScopes(providerConfig.scopes)
    return providerConfig
  }

  /**
   * Get the authentication URL for Apple.
   */
  public async getAuthUrl(): Promise<string> {
    if (this.native)
      throw new ConfigException('A native Apple provider redeems the app\'s codes; the web flow needs the Service ID')

    const state = this.resolveState()
    const { clientId, redirectUrl, scopes } = this.getConfig()
    this.validateConfig()

    const fields: Record<string, string> = {
      client_id: clientId,
      redirect_uri: redirectUrl,
      scope: scopes.join(' '),
      state,
      response_type: 'code',
      ...this.parameters,
    }

    // Apple rejects the request outright when scopes are present without
    // form_post (the browser would leak name/email in a URL otherwise).
    if (scopes.length > 0)
      fields.response_mode = 'form_post'

    return `${this.baseUrl}/auth/authorize?${new URLSearchParams(fields).toString()}`
  }

  /**
   * Exchange the authorization code. Returns the id_token — Apple's only
   * identity credential (see class docblock) — for use with
   * getUserByToken().
   */
  public async getAccessToken(code: string): Promise<string> {
    const { clientId, redirectUrl } = this.getConfig()
    this.validateConfig()

    assertSafePublicHttpsUrl(this.baseUrl, 'Apple base URL')

    // Apple's token endpoint only accepts application/x-www-form-urlencoded,
    // so this deliberately bypasses the JSON-bodied fetcher.
    const response = await fetch(`${this.baseUrl}/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        ...(this.native ? {} : { redirect_uri: redirectUrl }),
        client_id: clientId,
        client_secret: this.generateClientSecret(),
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })

    const data = await response.json() as AppleTokenResponse

    if (!response.ok || data.error)
      throw new Error(`Apple OAuth error: ${data.error_description ?? data.error ?? `HTTP ${response.status}`}`)

    if (!data.id_token)
      throw new Error('Apple OAuth error: token response contained no id_token')

    return data.id_token
  }

  /**
   * Build the SocialUser from a verified id_token (Apple has no user API
   * to call).
   *
   * The signature is checked against Apple's JWKS first, then iss, aud,
   * exp, iat/nbf and - when the caller supplies one - nonce.
   *
   * Pass `nonce` whenever the flow had one. An app's Sign in with Apple
   * sheet takes the SHA-256 of a nonce it generated, and Apple echoes the
   * original into the token; checking it is what stops a token captured
   * from one sign-in being replayed into another.
   */
  public async getUserByToken(token: string, options: AppleIdentityOptions = {}): Promise<SocialUser> {
    const { clientId } = this.getConfig()

    assertSafePublicHttpsUrl(this.baseUrl, 'Apple base URL')

    let claims: AppleIdTokenClaims

    try {
      claims = await verifyIdToken(token, {
        jwksUrl: `${this.baseUrl}/auth/keys`,
        issuer: this.baseUrl,
        audience: clientId,
        nonce: options.nonce,
      }) as AppleIdTokenClaims
    }
    catch (error) {
      // Keep the provider-prefixed shape the rest of this driver throws,
      // without losing which check failed.
      throw new Error(`Apple OAuth error: ${error instanceof Error ? error.message : String(error)}`)
    }

    const email = typeof claims.email === 'string' ? claims.email : null

    // email_verified arrives as a boolean or the string "true"/"false"
    // depending on the API era.
    let emailVerified: boolean | null = null
    if (claims.email_verified === true || claims.email_verified === 'true')
      emailVerified = true
    else if (claims.email_verified === false || claims.email_verified === 'false')
      emailVerified = false

    return {
      id: String(claims.sub),
      nickname: null,
      name: '', // only ever sent in the first-auth form_post `user` field
      email,
      emailVerified,
      avatar: null,
      token,
      raw: claims,
    }
  }

  /**
   * Build the short-lived ES256 client-secret JWT Apple requires in
   * place of a static secret (max lifetime 6 months; 1 hour is plenty
   * since one is minted per exchange).
   */
  protected generateClientSecret(): string {
    const { clientId, teamId, keyId, privateKey } = this.getConfig()

    const now = Math.floor(Date.now() / 1000)
    const header = { alg: 'ES256', kid: keyId, typ: 'JWT' }
    const payload = {
      iss: teamId,
      iat: now,
      exp: now + 3600,
      aud: this.baseUrl,
      sub: clientId,
    }

    const input = `${this.base64urlJson(header)}.${this.base64urlJson(payload)}`

    let key: ReturnType<typeof createPrivateKey>

    try {
      key = createPrivateKey(privateKey)
    }
    catch (error) {
      throw new ConfigException(`Apple private key could not be parsed: ${error instanceof Error ? error.message : String(error)}`)
    }

    // JWTs need the raw r||s signature (IEEE P1363), not ASN.1/DER,
    // which is node's default for ECDSA.
    const signature = sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' })
    return `${input}.${signature.toString('base64url')}`
  }

  private base64urlJson(value: unknown): string {
    return Buffer.from(JSON.stringify(value)).toString('base64url')
  }

  /**
   * Validate the provider configuration.
   */
  protected validateConfig(): void {
    const { clientId, teamId, keyId, privateKey, redirectUrl } = this.getConfig()

    if (!clientId)
      throw new ConfigException(this.native ? 'Apple client ID (the app\'s bundle ID) not provided' : 'Apple client ID (Service ID) not provided')

    if (!teamId)
      throw new ConfigException('Apple team ID not provided')

    if (!keyId)
      throw new ConfigException('Apple key ID not provided')

    if (!privateKey)
      throw new ConfigException('Apple private key not provided')

    if (!redirectUrl && !this.native)
      throw new ConfigException('Apple redirect URL not provided')
  }

  protected getTokenUrl(): string {
    return `${this.baseUrl}/auth/token`
  }
}
