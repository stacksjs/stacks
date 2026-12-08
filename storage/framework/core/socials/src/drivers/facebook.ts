import type { ProviderInterface, SocialUser } from '../types'
import { createHmac } from 'node:crypto'
import { fetcher } from '@stacksjs/api'
import { config } from '@stacksjs/config'
import { AbstractProvider } from '../abstract'
import { ConfigException } from '../exceptions'
import { META_GRAPH_VERSION } from '../meta-graph'

interface FacebookTokenResponse {
  access_token: string
  token_type: string
  expires_in: number
  error?: {
    message: string
    type: string
    code: number
  }
}

interface FacebookAppInfo {
  id?: string
  error?: {
    message?: string
  }
}

interface FacebookUser {
  id: string
  email?: string
  name: string
  picture?: {
    data: {
      url: string
    }
  }
  error?: {
    message?: string
  }
}

export class FacebookProvider extends AbstractProvider implements ProviderInterface {
  protected baseUrl = 'https://www.facebook.com'
  protected apiUrl = 'https://graph.facebook.com'

  /** The login dialog is versioned too, so both hosts use this. */
  protected get graphVersion(): string {
    return config.services.facebook?.graphVersion ?? META_GRAPH_VERSION
  }

  private getConfig() {
    const providerConfig = {
      clientId: this.clientId || (config.services.facebook?.clientId ?? ''),
      clientSecret: this.clientSecret || (config.services.facebook?.clientSecret ?? ''),
      // An instance redirect (setRedirectUrl) wins, as it does for Google and GitHub.
      redirectUrl: this.redirectUrl || (config.services.facebook?.redirectUrl ?? ''),
      scopes: this._scopes.length > 0
        ? this._scopes
        : (config.services.facebook?.scopes ?? ['email', 'public_profile']),
    }
    this.setScopes(providerConfig.scopes)
    return providerConfig
  }

  /**
   * Get the authentication URL for Facebook.
   */
  public async getAuthUrl(): Promise<string> {
    // withState() is how a caller persists the state it later checks; a
    // state minted here and dropped could never be validated.
    const state = this.resolveState()
    const { clientId, redirectUrl, scopes } = this.getConfig()
    this.validateConfig()

    return `${this.baseUrl}/${this.graphVersion}/dialog/oauth?${new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUrl,
      scope: scopes.join(','),
      response_type: 'code',
      ...await this.pkceFields(),
      ...this.parameters,
      state,
    }).toString()}`
  }

  /**
   * Get the access token from Facebook using the authorization code.
   */
  public async getAccessToken(code: string): Promise<string> {
    const { clientId, clientSecret, redirectUrl } = this.getConfig()
    this.validateConfig()

    const response = await fetcher
      .asForm()
      .post<FacebookTokenResponse>(`${this.apiUrl}/${this.graphVersion}/oauth/access_token`, {
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUrl,
        code,
        ...this.pkceTokenFields(),
      })

    if (response.data.error) {
      throw new Error(`Facebook OAuth error: ${response.data.error.message}`)
    }

    return response.data.access_token
  }

  /**
   * Compute Meta's `appsecret_proof` (`HMAC-SHA256(access_token, client_secret)`).
   * Binds Graph API calls to this app's secret without ever placing the token or
   * secret in any URL.
   */
  private appSecretProof(token: string, clientSecret: string): string {
    return createHmac('sha256', clientSecret).update(token).digest('hex')
  }

  /**
   * Get the user details from Facebook using the access token.
   * Maps the Facebook-specific user data to our normalized SocialUser type.
   *
   * Defends against OAuth confused-deputy token substitution by:
   * 1. Attaching `appsecret_proof` (`HMAC-SHA256(token, clientSecret)`) so Meta
   *    cryptographically verifies the token was minted by this app.
   * 2. Verifying `GET /{graphVersion}/app?fields=id` returns our configured
   *    `clientId` before accepting profile claims.
   */
  public async getUserByToken(token: string): Promise<SocialUser> {
    const { clientId, clientSecret } = this.getConfig()
    if (!clientId)
      throw new ConfigException('Facebook client ID not provided')
    if (!clientSecret)
      throw new ConfigException('Facebook client secret not provided')

    const proof = this.appSecretProof(token, clientSecret)
    const authHeaders = { Authorization: `Bearer ${token}` }

    const appResponse = await fetcher
      .withHeaders(authHeaders)
      .get<FacebookAppInfo>(`${this.apiUrl}/${this.graphVersion}/app?${new URLSearchParams({
        fields: 'id',
        appsecret_proof: proof,
      }).toString()}`)

    if (appResponse.data?.error) {
      throw new Error(`Facebook OAuth error: ${appResponse.data.error.message || 'token verification failed'}`)
    }
    if (!appResponse.data?.id || String(appResponse.data.id) !== String(clientId)) {
      throw new Error('Facebook OAuth error: access token was not issued to this application')
    }

    // The token goes in a header, not the query string. A URL is logged by
    // everything it passes through, and this driver was the only one of its
    // siblings still putting a credential in one - Google's reads the profile
    // exactly this way (stacksjs/stacks#2882).
    const response = await fetcher
      .withHeaders(authHeaders)
      .get<FacebookUser>(`${this.apiUrl}/${this.graphVersion}/me?${new URLSearchParams({
        fields: 'id,name,email,picture',
        appsecret_proof: proof,
      }).toString()}`)

    if (response.data?.error) {
      throw new Error(`Facebook OAuth error: ${response.data.error.message || 'could not fetch profile'}`)
    }

    return {
      id: response.data.id,
      nickname: null,
      name: response.data.name,
      email: response.data.email ?? null,
      avatar: response.data.picture?.data.url ?? null,
      token,
      raw: response.data,
    }
  }

  /**
   * Validate the provider configuration.
   */
  protected validateConfig(): void {
    const { clientId, clientSecret, redirectUrl } = this.getConfig()

    if (!clientId)
      throw new ConfigException('Facebook client ID not provided')

    if (!clientSecret)
      throw new ConfigException('Facebook client secret not provided')

    if (!redirectUrl)
      throw new ConfigException('Facebook redirect URL not provided')
  }

  protected getTokenUrl(): string {
    return `${this.apiUrl}/${this.graphVersion}/oauth/access_token`
  }
}
