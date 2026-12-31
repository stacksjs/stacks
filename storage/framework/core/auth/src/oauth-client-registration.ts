import type { ResolvedOAuthProviderConfig } from './oauth-provider'
import type { OAuthAuthorizationClientRegistration } from './oauth-authorization'
import { randomBytes } from 'node:crypto'
import {
  db,
  getDatabaseDialect,
  markContextWrote,
  mutationCount,
  parseSqlDateTime,
  sqlDateTime,
  sqlHelpers,
} from '@stacksjs/database/runtime'
import { makeHash, verifyHash } from '@stacksjs/security'
import { isValidOAuthRedirectUri } from './oauth-authorization'
import {
  isInactiveOAuthFlag,
  oauthAuthorizationClientFromStored,
  type StoredOAuthAuthorizationClient,
  storedOAuthValues,
} from './oauth-client-policy'

export type OAuthTokenEndpointAuthMethod = 'client_secret_basic' | 'none'

export interface OAuthClientRegistrationInput {
  name: string
  type: 'confidential' | 'public'
  tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod
  redirectUris: readonly string[]
  grantTypes: readonly string[]
  scopes: readonly string[]
  resources: readonly string[]
}

export interface OAuthClientUpdateInput {
  name: string
  redirectUris: readonly string[]
  grantTypes: readonly string[]
  scopes: readonly string[]
  resources: readonly string[]
}

export interface ValidatedOAuthClientRegistration extends OAuthClientRegistrationInput {
  name: string
  redirectUris: string[]
  grantTypes: string[]
  scopes: string[]
  resources: string[]
  requiresSecret: boolean
}

export interface RegisteredOAuthClient {
  id: number
  ownerId: number | null
  name: string
  type: 'confidential' | 'public'
  tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod
  redirectUris: string[]
  grantTypes: string[]
  scopes: string[]
  resources: string[]
  revoked: false
  createdAt: Date
}

export interface RegisteredOAuthClientResult {
  client: RegisteredOAuthClient
  plainTextSecret?: string
}

export interface OAuthAuthorizationClientDetails extends OAuthAuthorizationClientRegistration {
  name: string
}

export interface ManagedOAuthClient {
  id: number
  ownerId: number
  name: string
  type: 'confidential' | 'public'
  tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod
  redirectUris: readonly string[]
  grantTypes: readonly string[]
  scopes: readonly string[]
  resources: readonly string[]
  revoked: boolean
  createdAt: Date
}

interface StoredOAuthClient extends StoredOAuthAuthorizationClient {
  user_id: number | string | null
  name: string
  created_at: string | Date
}

interface UnsafeTransaction {
  unsafe: (statement: string, params?: unknown[]) => Promise<unknown>
}

type OAuthSqlHelpers = ReturnType<typeof sqlHelpers>

export class OAuthClientRegistrationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OAuthClientRegistrationError'
  }
}

function reject(message: string): never {
  throw new OAuthClientRegistrationError(message)
}

function explicitUnique(name: string, values: readonly string[], options: { required?: boolean } = {}): string[] {
  if (options.required && values.length === 0)
    reject(`OAuth client must register at least one ${name}.`)
  if (values.some(value => !value))
    reject(`OAuth client ${name} entries must not be empty.`)
  if (new Set(values).size !== values.length)
    reject(`OAuth client ${name} contains a duplicate entry.`)
  return [...values]
}

/** Validate client-controlled metadata before any secret or database row exists. */
export function validateOAuthClientRegistration(
  provider: ResolvedOAuthProviderConfig,
  input: OAuthClientRegistrationInput,
): ValidatedOAuthClientRegistration {
  const name = input.name.trim()
  if (!name || name.length > 100 || /[\u0000-\u001F\u007F]/.test(name))
    reject('OAuth client name must be 1 to 100 characters without control characters.')

  if (!provider.clientTypes.includes(input.type))
    reject(`OAuth client type is not enabled by this provider: ${input.type}`)
  if (input.type === 'public' && input.tokenEndpointAuthMethod !== 'none')
    reject('Public OAuth clients must use token endpoint authentication method none.')
  if (input.type === 'confidential' && input.tokenEndpointAuthMethod !== 'client_secret_basic')
    reject('Confidential OAuth clients must use token endpoint authentication method client_secret_basic.')

  const grantTypes = explicitUnique('grant type', input.grantTypes, { required: true })
  const authorizationCode = grantTypes.includes('authorization_code')
  const clientCredentials = grantTypes.includes('client_credentials')
  if (!authorizationCode && !clientCredentials)
    reject('OAuth client grant types must include authorization_code or client_credentials.')
  if (clientCredentials && input.type !== 'confidential')
    reject('The client_credentials grant is available only to confidential OAuth clients.')
  if (grantTypes.includes('refresh_token') && !authorizationCode)
    reject('OAuth refresh_token requires the authorization_code grant.')

  const redirectUris = explicitUnique('redirect URI', input.redirectUris, { required: authorizationCode })
  if (!authorizationCode && redirectUris.length > 0)
    reject('OAuth client credentials clients must not register redirect URIs.')
  if (redirectUris.some(uri => !isValidOAuthRedirectUri(uri)))
    reject('OAuth client redirect URIs must be exact HTTPS URLs or exact loopback HTTP URLs, without credentials, fragments, or wildcards.')

  for (const grantType of grantTypes) {
    const supported = provider.grantTypes.includes(grantType as 'authorization_code' | 'refresh_token')
      || (grantType === 'client_credentials' && provider.clientCredentials)
    if (!supported)
      reject(`OAuth client requested an unsupported grant type: ${grantType}`)
  }

  const scopes = explicitUnique('scope', input.scopes, { required: true })

  for (const scope of scopes) {
    if (!provider.scopes[scope])
      reject(`OAuth client requested an unregistered scope: ${scope}`)
  }

  const resources = explicitUnique('resource', input.resources)

  for (const resource of resources) {
    if (!provider.resources[resource])
      reject(`OAuth client requested an unregistered resource: ${resource}`)
  }

  for (const scope of scopes) {
    const allowedResources = provider.scopes[scope]?.resources
    if (allowedResources?.length && !resources.some(resource => allowedResources.includes(resource)))
      reject(`OAuth client scope requires a registered resource: ${scope}`)
  }

  return {
    name,
    type: input.type,
    tokenEndpointAuthMethod: input.tokenEndpointAuthMethod,
    redirectUris,
    grantTypes,
    scopes,
    resources,
    requiresSecret: input.type === 'confidential',
  }
}

function sameValues(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

async function revokeOAuthClientAuthorizationState(
  trx: UnsafeTransaction,
  sql: OAuthSqlHelpers,
  clientId: number,
  now: string,
): Promise<void> {
  const revoked = sql.isPostgres ? true : 1
  await trx.unsafe(`
    UPDATE oauth_grants
    SET revoked_at = ${sql.param(1)}, updated_at = ${sql.param(2)}
    WHERE client_id = ${sql.param(3)} AND revoked_at IS NULL
  `, [now, now, clientId])
  await trx.unsafe(`
    UPDATE oauth_auth_codes
    SET consumed_at = ${sql.param(1)}
    WHERE client_id = ${sql.param(2)} AND consumed_at IS NULL
  `, [now, clientId])
  await trx.unsafe(`
    UPDATE oauth_authorization_requests
    SET consumed_at = ${sql.param(1)}
    WHERE client_id = ${sql.param(2)} AND consumed_at IS NULL
  `, [now, clientId])
  await trx.unsafe(`
    UPDATE oauth_refresh_tokens
    SET revoked = ${sql.param(1)}
    WHERE access_token_id IN (
      SELECT id FROM oauth_access_tokens WHERE oauth_client_id = ${sql.param(2)}
    )
  `, [revoked, clientId])
  await trx.unsafe(`
    UPDATE oauth_access_tokens
    SET revoked = ${sql.param(1)}, updated_at = ${sql.param(2)}
    WHERE oauth_client_id = ${sql.param(3)}
  `, [revoked, now, clientId])
}

async function storedAuthorizationClient(clientId: string): Promise<{
  client: OAuthAuthorizationClientRegistration
  row: StoredOAuthClient
} | null> {
  const id = Number(clientId)
  if (!Number.isSafeInteger(id) || id <= 0)
    return null

  const sql = sqlHelpers(getDatabaseDialect())
  const rows = await db.primary.unsafe(`
    SELECT id, name, secret, redirect, client_type, redirect_uris, grant_types,
      token_endpoint_auth_method, allowed_scopes, allowed_resources,
      personal_access_client, password_client, revoked
    FROM oauth_clients WHERE id = ${sql.param(1)} LIMIT 1
  `, [id]) as unknown as StoredOAuthClient[]
  const row = rows[0]
  const client = oauthAuthorizationClientFromStored(row, id)
  return row && client ? { client, row } : null
}

/** Load only complete provider registration metadata from authoritative storage. */
export async function loadOAuthAuthorizationClient(clientId: string): Promise<OAuthAuthorizationClientRegistration | null> {
  return (await storedAuthorizationClient(clientId))?.client ?? null
}

/** Load validated client policy plus the display name used during consent. */
export async function loadOAuthAuthorizationClientDetails(clientId: string): Promise<OAuthAuthorizationClientDetails | null> {
  const stored = await storedAuthorizationClient(clientId)
  const name = typeof stored?.row.name === 'string' ? stored.row.name.trim() : ''
  if (!stored || !name || name.length > 100 || /[\u0000-\u001F\u007F]/.test(name))
    return null

  return { ...stored.client, name }
}

/** List complete provider clients owned by one account without exposing secret hashes. */
export async function listOAuthClients(ownerId: number): Promise<ManagedOAuthClient[]> {
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0)
    return []

  const sql = sqlHelpers(getDatabaseDialect())
  const rows = await db.primary.unsafe(`
    SELECT id, user_id, name, secret, redirect, client_type, redirect_uris, grant_types,
      token_endpoint_auth_method, allowed_scopes, allowed_resources, personal_access_client,
      password_client, revoked, created_at
    FROM oauth_clients
    WHERE user_id = ${sql.param(1)}
    ORDER BY created_at DESC, id DESC
  `, [ownerId]) as unknown as StoredOAuthClient[]

  return rows.flatMap((row) => {
    const id = Number(row.id)
    const storedOwnerId = Number(row.user_id)
    const client = oauthAuthorizationClientFromStored(row, id)
    const createdAt = parseSqlDateTime(row.created_at)
    if (!client || !Number.isSafeInteger(storedOwnerId) || storedOwnerId !== ownerId || !createdAt)
      return []

    return [{
      id,
      ownerId,
      name: row.name,
      type: client.type,
      tokenEndpointAuthMethod: row.token_endpoint_auth_method as OAuthTokenEndpointAuthMethod,
      redirectUris: client.redirectUris,
      grantTypes: client.grantTypes,
      scopes: client.scopes,
      resources: client.resources,
      revoked: client.revoked,
      createdAt,
    }]
  })
}

/** Edit one active owner-managed client without changing its authentication class. */
export async function updateOAuthClient(
  provider: ResolvedOAuthProviderConfig,
  ownerId: number,
  clientId: number,
  input: OAuthClientUpdateInput,
): Promise<ManagedOAuthClient | null> {
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0 || !Number.isSafeInteger(clientId) || clientId <= 0)
    return null

  const sql = sqlHelpers(getDatabaseDialect())
  const lock = sql.isSqlite ? '' : ' FOR UPDATE'
  const result = await db.transaction(async (rawTrx) => {
    const trx = rawTrx as unknown as UnsafeTransaction
    const rows = await trx.unsafe(`
      SELECT id, user_id, name, secret, redirect, client_type, redirect_uris, grant_types,
        token_endpoint_auth_method, allowed_scopes, allowed_resources, personal_access_client,
        password_client, revoked, created_at
      FROM oauth_clients
      WHERE id = ${sql.param(1)} AND user_id = ${sql.param(2)}
      LIMIT 1${lock}
    `, [clientId, ownerId]) as unknown as StoredOAuthClient[]
    const row = rows[0]
    const current = oauthAuthorizationClientFromStored(row, clientId)
    const createdAt = row ? parseSqlDateTime(row.created_at) : null
    if (!row || !current || current.revoked || !createdAt)
      return null

    const validated = validateOAuthClientRegistration(provider, {
      ...input,
      type: current.type,
      tokenEndpointAuthMethod: row.token_endpoint_auth_method as OAuthTokenEndpointAuthMethod,
    })
    const policyChanged = !sameValues(current.redirectUris, validated.redirectUris)
      || !sameValues(current.grantTypes, validated.grantTypes)
      || !sameValues(current.scopes, validated.scopes)
      || !sameValues(current.resources, validated.resources)
    const changed = policyChanged || row.name !== validated.name
    const client: ManagedOAuthClient = {
      id: clientId,
      ownerId,
      name: validated.name,
      type: current.type,
      tokenEndpointAuthMethod: validated.tokenEndpointAuthMethod,
      redirectUris: validated.redirectUris,
      grantTypes: validated.grantTypes,
      scopes: validated.scopes,
      resources: validated.resources,
      revoked: false,
      createdAt,
    }
    if (!changed)
      return { changed: false, client }

    const active = sql.isPostgres ? false : 0
    const now = sqlDateTime(new Date())
    const updated = await trx.unsafe(`
      UPDATE oauth_clients
      SET name = ${sql.param(1)}, redirect = ${sql.param(2)}, redirect_uris = ${sql.param(3)},
        grant_types = ${sql.param(4)}, allowed_scopes = ${sql.param(5)}, allowed_resources = ${sql.param(6)},
        updated_at = ${sql.param(7)}
      WHERE id = ${sql.param(8)} AND user_id = ${sql.param(9)} AND revoked = ${sql.param(10)}
    `, [
      validated.name,
      validated.redirectUris[0] ?? '',
      JSON.stringify(validated.redirectUris),
      JSON.stringify(validated.grantTypes),
      JSON.stringify(validated.scopes),
      JSON.stringify(validated.resources),
      now,
      clientId,
      ownerId,
      active,
    ])
    if (mutationCount(updated) !== 1)
      return null

    if (policyChanged)
      await revokeOAuthClientAuthorizationState(trx, sql, clientId, now)
    return { changed: true, client }
  })
  if (!result)
    return null

  if (result.changed)
    markContextWrote()
  return result.client
}

/** Authenticate one provider client and hold its policy stable through completion. */
export async function withAuthenticatedOAuthTokenClient<T>(
  clientId: string,
  clientSecret: string | undefined,
  complete: (client: OAuthAuthorizationClientRegistration) => Promise<T>,
): Promise<T | null> {
  const id = Number(clientId)
  if (!Number.isSafeInteger(id) || id <= 0 || (clientSecret != null && clientSecret.length > 4096))
    return null

  const sql = sqlHelpers(getDatabaseDialect())
  const DUMMY_CLIENT_SECRET_HASH = '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy'
  const verifyClientSecretHash = async (secret: string, storedHash: string): Promise<boolean> => {
    if (storedHash.startsWith('$2') && Buffer.byteLength(secret, 'utf8') > 72) {
      await verifyHash(secret.slice(0, 32), DUMMY_CLIENT_SECRET_HASH).catch(() => false)
      return false
    }

    return verifyHash(secret, storedHash)
  }
  const lock = sql.isPostgres ? ' FOR SHARE' : sql.isMysql ? ' LOCK IN SHARE MODE' : ''
  return db.transaction(async (rawTrx) => {
    const trx = rawTrx as unknown as UnsafeTransaction
    const rows = await trx.unsafe(`
      SELECT id, secret, redirect, client_type, redirect_uris, grant_types,
        token_endpoint_auth_method, allowed_scopes, allowed_resources,
        personal_access_client, password_client, revoked
      FROM oauth_clients WHERE id = ${sql.param(1)} LIMIT 1${lock}
    `, [id]) as unknown as StoredOAuthClient[]
    const row = rows[0]
    const client = oauthAuthorizationClientFromStored(row, id)

    if (!row || !client || client.revoked) {
      if (clientSecret)
        await verifyHash(clientSecret.slice(0, 72), DUMMY_CLIENT_SECRET_HASH).catch(() => false)
      return null
    }

    if (client.type === 'public') {
      if (clientSecret !== undefined) {
        await verifyHash(clientSecret.slice(0, 72), DUMMY_CLIENT_SECRET_HASH).catch(() => false)
        return null
      }

      return complete(client)
    }

    if (!clientSecret || !row.secret) {
      if (clientSecret)
        await verifyHash(clientSecret.slice(0, 72), DUMMY_CLIENT_SECRET_HASH).catch(() => false)
      return null
    }

    let verified = false
    try { verified = await verifyClientSecretHash(clientSecret, row.secret) }
    catch {
      return null
    }

    return verified ? complete(client) : null
  })
}

/** Validate and persist one owner-managed provider client. */
export async function registerOAuthClient(
  provider: ResolvedOAuthProviderConfig,
  ownerId: number,
  input: OAuthClientRegistrationInput,
): Promise<RegisteredOAuthClientResult> {
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0)
    throw new TypeError('OAuth client owner identifier must be a positive safe integer.')

  return persistOAuthClient(provider, ownerId, input)
}

/** Provider-controlled anonymous clients cannot acquire owner-management authority. */
export async function registerDynamicOAuthClient(provider: ResolvedOAuthProviderConfig, input: OAuthClientRegistrationInput): Promise<RegisteredOAuthClientResult> {
  input = validateOAuthClientRegistration(provider, input)

  if (!provider.dynamicRegistration || input.grantTypes.some(grant => !['authorization_code', 'refresh_token'].includes(grant))
    || !input.redirectUris.length || input.redirectUris.some(uri => !provider.dynamicRegistration!.allowedRedirectOrigins.includes(new URL(uri).origin)))
    throw new OAuthClientRegistrationError('Dynamic client registration is not allowed for this client.')

  return persistOAuthClient(provider, null, input)
}

async function persistOAuthClient(provider: ResolvedOAuthProviderConfig, ownerId: number | null, input: OAuthClientRegistrationInput): Promise<RegisteredOAuthClientResult> {
  const client = validateOAuthClientRegistration(provider, input)
  const plainTextSecret = client.requiresSecret ? randomBytes(32).toString('hex') : undefined
  const storedSecret = plainTextSecret ? await makeHash(plainTextSecret, { algorithm: 'bcrypt' }) : null
  const sql = sqlHelpers(getDatabaseDialect())
  const createdAt = new Date()
  if (sql.isMysql) createdAt.setUTCMilliseconds(0)
  const disabled = sql.isPostgres ? false : 0

  const stored = await db.transaction(async (rawTrx) => {
    const trx = rawTrx as unknown as UnsafeTransaction
    const values = sql.params(
      ownerId,
      client.name,
      storedSecret,
      'local',
      client.redirectUris[0] ?? '',
      client.type,
      JSON.stringify(client.redirectUris),
      JSON.stringify(client.grantTypes),
      client.tokenEndpointAuthMethod,
      JSON.stringify(client.scopes),
      JSON.stringify(client.resources),
      disabled,
      disabled,
      disabled,
      sqlDateTime(createdAt),
    )
    const returning = sql.isMysql ? '' : ' RETURNING id'
    const inserted = await trx.unsafe(`
      INSERT INTO oauth_clients (
        user_id, name, secret, provider, redirect, client_type, redirect_uris, grant_types,
        token_endpoint_auth_method, allowed_scopes, allowed_resources, personal_access_client,
        password_client, revoked, created_at
      ) VALUES (${values.sql})${returning}
    `, values.values) as Array<{ id: number | string }>
    const idRows = sql.isMysql
      ? await trx.unsafe('SELECT LAST_INSERT_ID() AS id') as Array<{ id: number | string }>
      : inserted
    const id = Number(idRows[0]?.id)
    if (!Number.isSafeInteger(id) || id <= 0)
      throw new Error('Failed to resolve the registered OAuth client identifier.')

    const rows = await trx.unsafe(`
      SELECT id, user_id, name, secret, redirect, client_type, redirect_uris,
        grant_types, token_endpoint_auth_method, allowed_scopes, allowed_resources,
        personal_access_client, password_client, revoked, created_at
      FROM oauth_clients WHERE id = ${sql.param(1)} LIMIT 1
    `, [id]) as StoredOAuthClient[]

    const row = rows[0]

    if (!row
      || String(row.user_id) !== String(ownerId)
      || row.name !== client.name
      || row.secret !== storedSecret
      || row.redirect !== (client.redirectUris[0] ?? '')
      || row.client_type !== client.type
      || JSON.stringify(storedOAuthValues(row.redirect_uris)) !== JSON.stringify(client.redirectUris)
      || JSON.stringify(storedOAuthValues(row.grant_types)) !== JSON.stringify(client.grantTypes)
      || row.token_endpoint_auth_method !== client.tokenEndpointAuthMethod
      || JSON.stringify(storedOAuthValues(row.allowed_scopes)) !== JSON.stringify(client.scopes)
      || JSON.stringify(storedOAuthValues(row.allowed_resources)) !== JSON.stringify(client.resources)
      || !isInactiveOAuthFlag(row.personal_access_client)
      || !isInactiveOAuthFlag(row.password_client)
      || !isInactiveOAuthFlag(row.revoked))
      throw new Error('Failed to persist the registered OAuth client policy.')

    return { id, createdAt: parseSqlDateTime(row.created_at) ?? createdAt }
  })
  markContextWrote()

  return {
    client: {
      id: stored.id,
      ownerId,
      name: client.name,
      type: client.type,
      tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
      redirectUris: client.redirectUris,
      grantTypes: client.grantTypes,
      scopes: client.scopes,
      resources: client.resources,
      revoked: false,
      createdAt: stored.createdAt,
    },
    ...(plainTextSecret === undefined ? {} : { plainTextSecret }),
  }
}

/** Rotate one active confidential client's secret and reveal the replacement once. */
export async function rotateOAuthClientSecret(ownerId: number, clientId: number): Promise<string | null> {
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0 || !Number.isSafeInteger(clientId) || clientId <= 0)
    return null

  const plainTextSecret = randomBytes(32).toString('hex')
  const storedSecret = await makeHash(plainTextSecret, { algorithm: 'bcrypt' })
  const sql = sqlHelpers(getDatabaseDialect())
  const lock = sql.isSqlite ? '' : ' FOR UPDATE'
  const rotated = await db.transaction(async (rawTrx) => {
    const trx = rawTrx as unknown as { unsafe: (statement: string, params?: unknown[]) => Promise<unknown> }
    const rows = await trx.unsafe(`
      SELECT client_type, token_endpoint_auth_method, revoked
      FROM oauth_clients
      WHERE id = ${sql.param(1)} AND user_id = ${sql.param(2)}
      LIMIT 1${lock}
    `, [clientId, ownerId]) as unknown as Array<{
      client_type: string | null
      token_endpoint_auth_method: string | null
      revoked: boolean | number
    }>
    const client = rows[0]

    if (!client
      || client.client_type !== 'confidential'
      || client.token_endpoint_auth_method !== 'client_secret_basic'
      || !isInactiveOAuthFlag(client.revoked))
      return false

    const active = sql.isPostgres ? false : 0
    const now = sqlDateTime(new Date())
    const changed = await trx.unsafe(`
      UPDATE oauth_clients
      SET secret = ${sql.param(1)}, updated_at = ${sql.param(2)}
      WHERE id = ${sql.param(3)} AND user_id = ${sql.param(4)}
        AND client_type = ${sql.param(5)} AND token_endpoint_auth_method = ${sql.param(6)}
        AND revoked = ${sql.param(7)}
    `, [storedSecret, now, clientId, ownerId, 'confidential', 'client_secret_basic', active])
    if (mutationCount(changed) !== 1)
      return false

    await revokeOAuthClientAuthorizationState(trx, sql, clientId, now)
    return true
  })
  if (!rotated)
    return null

  markContextWrote()
  return plainTextSecret
}

/**
 * Revoke a client and everything it was issued, whoever owns it.
 *
 * The administrative counterpart of {@link disableOAuthClient}, and the same
 * cascade: grants, codes, pending requests, refresh and access tokens. The
 * exported `revokeClient()` used to flip only `oauth_clients.revoked`, so the
 * client's access tokens kept authenticating until they expired - a revoked
 * third party went on acting as its users - while their refresh, which does
 * check the client, failed. Returns whether a client by that id existed.
 */
export async function revokeOAuthClient(clientId: number): Promise<boolean> {
  if (!Number.isSafeInteger(clientId) || clientId <= 0)
    return false

  const sql = sqlHelpers(getDatabaseDialect())
  const found = await db.transaction(async (rawTrx) => {
    const trx = rawTrx as unknown as { unsafe: (statement: string, params?: unknown[]) => Promise<unknown> }
    const now = sqlDateTime(new Date())
    const revoked = sql.isPostgres ? true : 1
    const changed = await trx.unsafe(`
      UPDATE oauth_clients
      SET revoked = ${sql.param(1)}, updated_at = ${sql.param(2)}
      WHERE id = ${sql.param(3)}
    `, [revoked, now, clientId])
    if (mutationCount(changed) !== 1)
      return false

    await revokeOAuthClientAuthorizationState(trx, sql, clientId, now)
    return true
  })
  markContextWrote()
  return found
}

/** Disable one owner-managed client and revoke every credential it issued. */
export async function disableOAuthClient(ownerId: number, clientId: number): Promise<boolean> {
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0 || !Number.isSafeInteger(clientId) || clientId <= 0)
    return false

  const sql = sqlHelpers(getDatabaseDialect())
  const lock = sql.isSqlite ? '' : ' FOR UPDATE'
  const disabled = await db.transaction(async (rawTrx) => {
    const trx = rawTrx as unknown as { unsafe: (statement: string, params?: unknown[]) => Promise<unknown> }
    const rows = await trx.unsafe(`
      SELECT id, revoked FROM oauth_clients
      WHERE id = ${sql.param(1)} AND user_id = ${sql.param(2)}
      LIMIT 1${lock}
    `, [clientId, ownerId]) as unknown as Array<{ id: number | string, revoked: boolean | number }>
    if (!rows[0] || !isInactiveOAuthFlag(rows[0].revoked))
      return false

    const now = sqlDateTime(new Date())
    const revoked = sql.isPostgres ? true : 1
    const active = sql.isPostgres ? false : 0
    const changed = await trx.unsafe(`
      UPDATE oauth_clients
      SET revoked = ${sql.param(1)}, updated_at = ${sql.param(2)}
      WHERE id = ${sql.param(3)} AND user_id = ${sql.param(4)} AND revoked = ${sql.param(5)}
    `, [revoked, now, clientId, ownerId, active])
    if (mutationCount(changed) !== 1)
      return false

    await revokeOAuthClientAuthorizationState(trx, sql, clientId, now)
    return true
  })
  if (disabled)
    markContextWrote()
  return disabled
}
