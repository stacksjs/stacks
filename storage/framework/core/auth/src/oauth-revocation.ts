import type { OAuthRevocationRequest } from './oauth-token-request'
import { createHash } from 'node:crypto'
import { db, getDatabaseDialect, sqlHelpers } from '@stacksjs/database/runtime'
import { withAuthenticatedOAuthTokenClient } from './oauth-client-registration'
import { disconnectOAuthGrant } from './oauth-grants'
import { OAuthTokenRequestError, parseOAuthRevocationRequest } from './oauth-token-request'
import { oauthTokenErrorResponse } from './oauth-token-response'
import { revokeTokenPair } from './token-revocation'

export interface OAuthRevocationEvent {
  kind: 'access_token' | 'refresh_token'
  clientId: string
  tokenId: number
  grantId: string | null
  subjectType: string | null
  subjectId: number | null
}

export interface OAuthRevocationEndpointRequest {
  body: string
  contentType?: string | null
  authorization?: string | null
  onRevoke?: (event: OAuthRevocationEvent) => Promise<void> | void
}

interface DelegatedTokenRow {
  id: number | string | bigint
  oauth_grant_id: string | null
  tokenable_type: string | null
  tokenable_id: number | string | bigint | null
}

const REVOCATION_HEADERS = {
  'Cache-Control': 'no-store',
  'Pragma': 'no-cache',
} as const

async function delegatedAccessToken(
  request: OAuthRevocationRequest,
  kind: 'access_token' | 'refresh_token',
): Promise<OAuthRevocationEvent | null> {
  if (!/^[a-f0-9]{80}$/.test(request.token))
    return null

  const sql = sqlHelpers(getDatabaseDialect())
  const hash = createHash('sha256').update(request.token).digest('hex')
  const lock = sql.isSqlite ? '' : ' FOR UPDATE'
  const rows = kind === 'access_token'
    ? await db.unsafe(`
        SELECT id, oauth_grant_id, tokenable_type, tokenable_id FROM oauth_access_tokens
        WHERE token = ${sql.param(1)} AND oauth_client_id = ${sql.param(2)}
          AND oauth_grant_id IS NOT NULL
        LIMIT 1${lock}
      `, [hash, request.clientId]) as unknown as DelegatedTokenRow[]
    : await db.unsafe(`
        SELECT a.id, a.oauth_grant_id, a.tokenable_type, a.tokenable_id
        FROM oauth_refresh_tokens r
        JOIN oauth_access_tokens a ON a.id = r.access_token_id
        WHERE r.token = ${sql.param(1)} AND a.oauth_client_id = ${sql.param(2)}
          AND a.oauth_grant_id IS NOT NULL
        LIMIT 1${lock}
      `, [hash, request.clientId]) as unknown as DelegatedTokenRow[]
  const row = rows[0]
  const id = Number(row?.id)
  if (!Number.isSafeInteger(id) || id <= 0)
    return null
  const subjectId = row?.tokenable_id == null ? null : Number(row.tokenable_id)
  return {
    kind,
    clientId: String(request.clientId),
    tokenId: id,
    grantId: typeof row?.oauth_grant_id === 'string' && row.oauth_grant_id ? row.oauth_grant_id : null,
    subjectType: typeof row?.tokenable_type === 'string' && row.tokenable_type ? row.tokenable_type : null,
    subjectId: subjectId != null && Number.isSafeInteger(subjectId) && subjectId > 0 ? subjectId : null,
  }
}

async function revokeOAuthClientToken(
  request: OAuthRevocationRequest,
  onRevoke?: (event: OAuthRevocationEvent) => Promise<void> | void,
): Promise<void> {
  const order: Array<'access_token' | 'refresh_token'> = request.tokenTypeHint === 'refresh_token'
    ? ['refresh_token', 'access_token']
    : ['access_token', 'refresh_token']

  for (const kind of order) {
    const found = await delegatedAccessToken(request, kind)
    if (!found)
      continue

    await revokeTokenPair({ id: found.tokenId })
    // Per RFC 7009 §2.1, revoking a refresh token revokes the underlying
    // authorization grant and all sibling tokens issued under it.
    if (kind === 'refresh_token' && found.grantId && found.subjectType && found.subjectId != null) {
      await disconnectOAuthGrant(found.subjectType, found.subjectId, found.grantId)
    }
    if (onRevoke)
      await onRevoke(found)
    return
  }
}

/** Execute one RFC 7009 revocation request without registering a route. */
export async function handleOAuthRevocationRequest(input: OAuthRevocationEndpointRequest): Promise<Response> {
  const basic = /^Basic\s/i.test(input.authorization ?? '')
  const responseOptions = { clientAuthenticatedWithBasic: basic, basicRealm: 'oauth-revoke' }
  const mediaType = input.contentType?.split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType !== 'application/x-www-form-urlencoded')
    return oauthTokenErrorResponse('invalid_request', responseOptions)

  try {
    const request = parseOAuthRevocationRequest(input.body, input.authorization)
    const authenticated = await withAuthenticatedOAuthTokenClient(
      String(request.clientId),
      request.clientSecret,
      async () => {
        await revokeOAuthClientToken(request, input.onRevoke)
        return true
      },
    )
    if (!authenticated)
      return oauthTokenErrorResponse('invalid_client', responseOptions)

    return new Response(null, { status: 200, headers: REVOCATION_HEADERS })
  }
  catch (error) {
    if (error instanceof OAuthTokenRequestError)
      return oauthTokenErrorResponse(error.error, responseOptions)

    throw error
  }
}
