import type { IssueIdTokenInput, OidcSigningKey } from './oauth-oidc'
import type { ResolvedOAuthProviderConfig } from './oauth-provider'
import type { DelegatedTokenPair, OAuthSubjectEligibility } from './oauth-token-exchange'
import { computeAtHash, issueIdToken } from './oauth-oidc'
import {
  exchangeOAuthClientCredentials,
  exchangeOAuthAuthorizationCode,
  refreshOAuthDelegatedToken,
} from './oauth-token-exchange'
import {
  OAuthTokenRequestError,
  parseOAuthTokenRequest,
} from './oauth-token-request'
import {
  oauthTokenErrorResponse,
  oauthTokenExchangeResponse,
} from './oauth-token-response'

export interface OAuthTokenEndpointRequest {
  body: string
  contentType?: string | null
  authorization?: string | null
}

export interface OAuthTokenOidcOptions {
  signingKey?: OidcSigningKey | (() => Promise<OidcSigningKey>)
  resolveIdTokenClaims?: (
    token: DelegatedTokenPair,
  ) => Promise<Partial<IssueIdTokenInput> | null> | Partial<IssueIdTokenInput> | null
  idTokenLifetimeSeconds?: number
}

export interface OAuthTokenEndpointDependencies {
  isSubjectEligible: OAuthSubjectEligibility
  oidc?: OAuthTokenOidcOptions
}

async function maybeIssueIdToken(
  provider: ResolvedOAuthProviderConfig,
  token: DelegatedTokenPair,
  oidc?: OAuthTokenOidcOptions,
): Promise<string | undefined> {
  if (!token.scopes.includes('openid')) {
    return undefined
  }

  const extra = oidc?.resolveIdTokenClaims ? await oidc.resolveIdTokenClaims(token) : null
  const signingKey = typeof oidc?.signingKey === 'function'
    ? await oidc.signingKey()
    : oidc?.signingKey

  return await issueIdToken(
    {
      ...extra,
      iss: extra?.iss ?? provider.issuer,
      sub: extra?.sub ?? String(token.subjectId),
      aud: extra?.aud ?? String(token.clientId),
      atHash: extra?.atHash ?? computeAtHash(token.accessToken),
      expiresInSeconds: extra?.expiresInSeconds ?? oidc?.idTokenLifetimeSeconds ?? token.expiresIn,
    },
    signingKey,
  )
}

/** Execute one token request against the resolved provider without registering a route. */
export async function handleOAuthTokenRequest(
  provider: ResolvedOAuthProviderConfig,
  input: OAuthTokenEndpointRequest,
  dependencies: OAuthTokenEndpointDependencies,
): Promise<Response> {
  const basic = /^Basic\s/i.test(input.authorization ?? '')
  const responseOptions = { clientAuthenticatedWithBasic: basic }
  const mediaType = input.contentType?.split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType !== 'application/x-www-form-urlencoded')
    return oauthTokenErrorResponse('invalid_request', responseOptions)

  try {
    const request = parseOAuthTokenRequest(input.body, input.authorization)

    if (request.grantType === 'authorization_code') {
      const result = await exchangeOAuthAuthorizationCode({
        code: request.code,
        audiences: request.audiences,
        clientId: request.clientId,
        clientSecret: request.clientSecret,
        redirectUri: request.redirectUri,
        codeVerifier: request.codeVerifier,
        accessTokenLifetimeMs: provider.lifetimes.accessToken,
        refreshTokenLifetimeMs: provider.lifetimes.refreshToken,
        isSubjectEligible: dependencies.isSubjectEligible,
      })
      const idToken = result.ok
        ? await maybeIssueIdToken(provider, result.value, dependencies.oidc)
        : undefined
      return oauthTokenExchangeResponse(result, { ...responseOptions, ...(idToken ? { idToken } : {}) })
    }

    if (request.grantType === 'client_credentials') {
      const result = await exchangeOAuthClientCredentials({
        provider,
        audiences: request.audiences,
        clientId: request.clientId,
        clientSecret: request.clientSecret,
        scopes: request.scopes,
        accessTokenLifetimeMs: provider.lifetimes.accessToken,
      })
      return oauthTokenExchangeResponse(result, responseOptions)
    }

    const result = await refreshOAuthDelegatedToken({
      refreshToken: request.refreshToken,
      audiences: request.audiences,
      clientId: request.clientId,
      clientSecret: request.clientSecret,
      scopes: request.scopes,
      accessTokenLifetimeMs: provider.lifetimes.accessToken,
      refreshTokenLifetimeMs: provider.lifetimes.refreshToken,
      isSubjectEligible: dependencies.isSubjectEligible,
    })
    const idToken = result.ok
      ? await maybeIssueIdToken(provider, result.value, dependencies.oidc)
      : undefined
    return oauthTokenExchangeResponse(result, { ...responseOptions, ...(idToken ? { idToken } : {}) })
  }
  catch (error) {
    if (error instanceof OAuthTokenRequestError)
      return oauthTokenErrorResponse(error.error, responseOptions)

    throw error
  }
}
