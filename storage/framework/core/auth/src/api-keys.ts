import { BlockList, isIP } from 'node:net'
import { randomUUID } from 'node:crypto'
import { config } from '@stacksjs/config'
import { APP_CLAIMABLE_AUTH_TABLES, appOwnedAuthTables, db, enqueueAfterCommit, getDatabaseDialect, lockRow, sqlDateTime, tableExists, tableHasColumn } from '@stacksjs/database/runtime'
import { recordModelAudit } from '@stacksjs/orm/traits/audit'
import { clientAddress } from '@stacksjs/router'
import { generateApiKey, hashApiKey } from '@stacksjs/security'
import { apiKeyExpiryLimit, apiKeyMaxLifetimeMs, describeLifetime } from './api-key-policy'
import { isDisabledAccount } from './credential-user'
import { identityAuditEnabled, withIdentityAudit } from './identity-audit'
import { announceSecurityEvent } from './security-events'

/**
 * First-party API keys (stacksjs/stacks#3555).
 *
 * A key is `prefix + 32 random bytes`, shown to its owner once and stored only
 * as a SHA-256 digest in `api_keys` (created by `migrateAuthTables`). Unlike a
 * personal access token it belongs to anything (a team, a project, a user),
 * needs no refresh token, and is checked with one indexed lookup that is then
 * cached in process. It never expires unless told to, or unless
 * `auth.apiKeys.maxLifetime` sets the longest a key may live: 90 days under a
 * compliance profile (stacksjs/stacks#3607).
 *
 * - `publishable` keys are meant for browsers and only work from the origins
 *   they list.
 * - `secret` keys are for servers.
 * - Either may be limited to IP addresses or CIDR ranges, to scopes, and to an
 *   expiry.
 */

export type ApiKeyKind = 'publishable' | 'secret'

/** An `api_keys` row, decoded. */
export interface ApiKeyRecord {
  id: number
  uuid: string | null
  ownerType: string
  ownerId: string
  name: string
  kind: ApiKeyKind
  prefix: string
  hint: string
  scopes: string[]
  allowedOrigins: string[]
  allowedIps: string[]
  expiresAt: Date | null
  lastUsedAt: Date | null
  revokedAt: Date | null
  /** Set while the key is suspended: refused, but reinstatable with `unsuspendApiKey`. */
  suspendedAt: Date | null
  createdAt: Date | null
}

/** `config.auth.apiKeys`. */
export interface ApiKeysConfig {
  /** The header a key is read from, besides `Authorization: Bearer`. @default 'X-Api-Key' */
  header?: string
  /** The prefix each kind of key starts with. @default { publishable: 'pk_', secret: 'sk_' } */
  prefixes?: Partial<Record<ApiKeyKind, string>>
  /** How long a verified key is trusted without asking the database again. @default 30 */
  cacheTtlSeconds?: number
  /** How long an unknown key is remembered as unknown. @default 5 */
  negativeCacheTtlSeconds?: number
  /** How long `last_used_at` updates are gathered before they are written. @default 60 */
  usageFlushSeconds?: number
  /**
   * The longest a key may live from when it is made, in milliseconds
   * (stacksjs/stacks#3607). A key made without an expiry is given one that
   * far ahead, and no key may be made or changed to outlive it. `false` or
   * `0` for no maximum. Read through `apiKeyMaxLifetimeMs()`.
   * @default 90 days under a compliance profile, else no maximum
   */
  maxLifetime?: number | false
}

function settings(): Required<Omit<ApiKeysConfig, 'prefixes' | 'maxLifetime'>> & { prefixes: Record<ApiKeyKind, string> } {
  const configured = ((config.auth as { apiKeys?: ApiKeysConfig } | undefined)?.apiKeys) ?? {}
  return {
    header: configured.header ?? 'X-Api-Key',
    prefixes: { publishable: configured.prefixes?.publishable ?? 'pk_', secret: configured.prefixes?.secret ?? 'sk_' },
    cacheTtlSeconds: configured.cacheTtlSeconds ?? 30,
    negativeCacheTtlSeconds: configured.negativeCacheTtlSeconds ?? 5,
    usageFlushSeconds: configured.usageFlushSeconds ?? 60,
  }
}

const TABLE = 'api_keys'

/**
 * `api_keys` is this app's own table, not the framework's.
 *
 * An app can model a table of that name with columns of its own, and then
 * `migrateAuthTables` leaves it alone (`appOwnedAuthTables`). These functions
 * read and write the framework's columns, so on that table they would fail
 * with an SQL error about `key_hash` or `owner_id`, or, where the table still
 * has the framework's shape, quietly use a table the app's model now owns.
 * This says why instead. `reason` is what makes it the app's.
 */
export class ApiKeysTableClashError extends Error {
  constructor(reason = 'it has no key_hash column') {
    super(`[api-keys] The api_keys table belongs to this app (${reason}), so the framework's API keys `
      + '(@stacksjs/auth createApiKey, verifyApiKey, the `api` middleware) cannot use it. Use the app\'s own key functions, '
      + 'or give the app\'s model a different table so the framework can create its own api_keys.')
    this.name = 'ApiKeysTableClashError'
  }
}

/**
 * A key would live longer than `auth.apiKeys.maxLifetime` allows
 * (stacksjs/stacks#3607): made with an expiry past the maximum, or changed to
 * expire later than the maximum after it was made, or to never expire.
 */
export class ApiKeyLifetimeError extends Error {
  constructor(maxLifetimeMs: number, what: string) {
    super(`[api-keys] An API key may live at most ${describeLifetime(maxLifetimeMs)} from when it is made (auth.apiKeys.maxLifetime), so ${what}`)
    this.name = 'ApiKeyLifetimeError'
  }
}

/**
 * The columns only the framework's `api_keys` has, the list
 * `migrateAuthTables` also decides by (`APP_CLAIMABLE_AUTH_TABLES`).
 * `key_hash` alone is not enough: an app's own keys table may well have one.
 */
const FRAMEWORK_COLUMNS = APP_CLAIMABLE_AUTH_TABLES[TABLE] ?? []

let frameworkTableConfirmed = false
let appModelOwner: string | null | undefined

/**
 * The app model that owns `api_keys`, if one does: the same answer
 * `migrateAuthTables` acts on (`appOwnedAuthTables`). It reads the app's model
 * files from source and comes from the request-time entry, so the first key
 * checked in a process (or the first account disabled, inside its transaction)
 * loads no migration tooling. Model files do not change under a running
 * process, so the answer is kept until `clearApiKeyCache`.
 */
function appApiKeysModel(): string | null {
  if (appModelOwner === undefined)
    appModelOwner = appOwnedAuthTables().get(TABLE) ?? null
  return appModelOwner
}

/**
 * Why `api_keys` is the app's rather than the framework's, or null when it is
 * the framework's or does not exist yet. Remembered once the table is
 * confirmed to be the framework's.
 *
 * The table is the app's when it lacks one of the framework's columns, or when
 * an app model declares it (the model wins over the live shape, as it does in
 * `migrateAuthTables`: an app that used the framework's keys and then modelled
 * its own `api_keys` has handed the table to its own migrations).
 */
async function apiKeysTableClash(): Promise<string | null> {
  if (frameworkTableConfirmed)
    return null

  const exists = await tableExists(TABLE)

  if (exists) {
    for (const column of FRAMEWORK_COLUMNS) {
      if (!await tableHasColumn(TABLE, column))
        return `it has no ${column} column`
    }
  }

  const model = appApiKeysModel()
  if (model)
    return `the app model ${model} declares it`
  // Absent altogether, with no app model, is a database that has not been
  // migrated: the query that follows reports that itself.
  if (exists)
    frameworkTableConfirmed = true
  return null
}

async function assertFrameworkApiKeysTable(): Promise<void> {
  const reason = await apiKeysTableClash()
  if (reason)
    throw new ApiKeysTableClashError(reason)
}

function parseList(value: unknown): string[] {
  if (Array.isArray(value))
    return value.map(String)
  if (typeof value !== 'string' || value === '')
    return []

  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.map(String) : []
  }
  catch {
    return []
  }
}

function parseDate(value: unknown): Date | null {
  if (value === null || value === undefined || value === '')
    return null
  if (value instanceof Date)
    return value

  const text = String(value)
  // `YYYY-MM-DD HH:MM:SS`, as sqlDateTime() writes it, is UTC.
  const date = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(text) ? `${text.replace(' ', 'T')}Z` : text)
  return Number.isNaN(date.getTime()) ? null : date
}

function decode(row: Record<string, unknown>): ApiKeyRecord {
  return {
    id: Number(row.id),
    uuid: row.uuid == null ? null : String(row.uuid),
    ownerType: String(row.owner_type),
    ownerId: String(row.owner_id),
    name: String(row.name),
    kind: row.kind === 'publishable' ? 'publishable' : 'secret',
    prefix: String(row.prefix ?? ''),
    hint: String(row.hint ?? ''),
    scopes: parseList(row.scopes),
    allowedOrigins: parseList(row.allowed_origins),
    allowedIps: parseList(row.allowed_ips),
    expiresAt: parseDate(row.expires_at),
    lastUsedAt: parseDate(row.last_used_at),
    revokedAt: parseDate(row.revoked_at),
    suspendedAt: parseDate(row.suspended_at),
    createdAt: parseDate(row.created_at),
  }
}

/* -------------------------------------------------------------------------- */
/* Lifecycle                                                                   */
/* -------------------------------------------------------------------------- */

export interface CreateApiKeyOptions {
  /** What the key belongs to: `{ type: 'Team', id: 7 }`. */
  owner: { type: string, id: number | string }
  name: string
  /** @default 'secret' */
  kind?: ApiKeyKind
  /** What the key may do; `['*']` for everything. Empty means no scoped route accepts it. */
  scopes?: string[]
  /** Origins a publishable key works from: `https://example.com`, `https://*.example.com`. */
  allowedOrigins?: string[]
  /** IP addresses or CIDR ranges the key works from. Empty allows any. */
  allowedIps?: string[]
  /**
   * When the key stops working. Left out or null, it never does, unless
   * `auth.apiKeys.maxLifetime` sets a maximum: then it expires that long
   * after it is made, and a later expiry is refused with `ApiKeyLifetimeError`.
   */
  expiresAt?: Date | null
}

/** A created key: the plaintext, shown once, and the stored record. */
export interface CreatedApiKey {
  plaintext: string
  key: ApiKeyRecord
}

function validateIps(ips: readonly string[]): void {
  for (const entry of ips) {
    const [address, bits] = entry.split('/')
    const family = isIP(address ?? '')
    const width = family === 4 ? 32 : 128
    if (!family || (bits !== undefined && (!/^\d+$/.test(bits) || Number(bits) > width)))
      throw new Error(`[api-keys] "${entry}" is not an IP address or CIDR range.`)
  }
}

/**
 * A key a user owns, as the security log reads an owner: the type is `User`,
 * in any case. Disabling the account revokes these (stacksjs/stacks#3605).
 */
function userOwned(ownerType: string): boolean {
  return ownerType.toLowerCase() === 'user'
}

interface ApiKeySelectBuilder {
  where: (column: string, op: string, value: unknown) => ApiKeySelectBuilder
  whereNull: (column: string) => ApiKeySelectBuilder
  orderBy: (column: string, direction: 'asc' | 'desc') => ApiKeySelectBuilder
  select: (columns: string[]) => ApiKeySelectBuilder
  selectAll: () => ApiKeySelectBuilder
  lockForUpdate?: () => ApiKeySelectBuilder
  execute: () => Promise<Array<Record<string, unknown>>>
  executeTakeFirst: () => Promise<Record<string, unknown> | undefined>
}

interface ApiKeyInsertBuilder {
  values: (row: Record<string, unknown>) => ApiKeyInsertBuilder
  execute: () => Promise<unknown>
}

interface ApiKeyUpdateBuilder {
  set: (values: Record<string, unknown>) => ApiKeyUpdateBuilder
  where: (column: string, op: string, value: unknown) => ApiKeyUpdateBuilder
  execute: () => Promise<unknown>
}

interface ApiKeyQueryExecutor {
  selectFrom: (table: string) => ApiKeySelectBuilder
  insertInto: (table: string) => ApiKeyInsertBuilder
  updateTable: (table: string) => ApiKeyUpdateBuilder
}

function asApiKeyExecutor(conn: unknown): ApiKeyQueryExecutor {
  return conn as ApiKeyQueryExecutor
}

/**
 * Whether the user a key belongs to is disabled. Every column is read, so a
 * schema without `users.disabled_at` reads as enabled rather than failing.
 * An owner id that is not a number names no `users` row.
 */
async function ownerAccountDisabled(executor: ApiKeyQueryExecutor, ownerId: number | string): Promise<boolean> {
  const id = String(ownerId)
  if (!/^\d+$/.test(id))
    return false

  try {
    const row = await executor.selectFrom('users').where('id', '=', Number(id)).selectAll().executeTakeFirst()
    return isDisabledAccount(row)
  }
  catch (error) {
    // An app with no users table has no accounts to disable. Anything else
    // is not evidence that the owner may use the key.
    const message = error instanceof Error ? error.message : String(error)
    if (/^(?:no such table: (?:main\.)?users|relation "users" does not exist|Table '(?:[^'.]+\.)?users' doesn't exist)$/i.test(message))
      return false

    throw error
  }
}

async function createApiKeyWithExecutor(executor: ApiKeyQueryExecutor, options: CreateApiKeyOptions, audit: boolean): Promise<CreatedApiKey> {
  const kind = options.kind ?? 'secret'
  if (!options.name?.trim())
    throw new Error('[api-keys] A key needs a name.')
  if (kind === 'publishable' && !(options.allowedOrigins?.length))
    throw new Error('[api-keys] A publishable key needs the origins it may be used from (allowedOrigins).')

  validateIps(options.allowedIps ?? [])
  // The longest a key may live (stacksjs/stacks#3607): a key made without an
  // expiry is given the maximum, and one asked to outlive it is refused.
  const made = new Date()
  const maxLifetime = apiKeyMaxLifetimeMs()
  const limit = apiKeyExpiryLimit(made, maxLifetime)
  if (limit && options.expiresAt && options.expiresAt.getTime() > limit.getTime())
    throw new ApiKeyLifetimeError(maxLifetime, `it cannot expire on ${options.expiresAt.toISOString()}. Leave the expiry out to give it the longest allowed, or choose an earlier one.`)

  const expiresAt = options.expiresAt ?? limit
  // It would be refused wherever it was used.
  if (userOwned(options.owner.type) && await ownerAccountDisabled(executor, options.owner.id))
    throw new Error(`[api-keys] User ${options.owner.id} is disabled. Enable the account before giving it a key.`)

  const prefix = settings().prefixes[kind]
  const generated = generateApiKey(prefix)
  const uuid = randomUUID()
  const now = sqlDateTime(made)
  await executor.insertInto(TABLE).values({
    uuid,
    owner_type: options.owner.type,
    owner_id: String(options.owner.id),
    name: options.name.trim(),
    kind,
    prefix,
    key_hash: generated.hash,
    hint: generated.hint,
    scopes: JSON.stringify(options.scopes ?? []),
    allowed_origins: JSON.stringify(options.allowedOrigins ?? []),
    allowed_ips: JSON.stringify(options.allowedIps ?? []),
    expires_at: expiresAt ? sqlDateTime(expiresAt) : null,
    created_at: now,
    updated_at: now,
  }).execute()
  const row = await executor.selectFrom(TABLE).where('uuid', '=', uuid).selectAll().executeTakeFirst()
  if (!row)
    throw new Error('[api-keys] The created key could not be read back.')

  const key = decode(row)
  if (audit)
    await recordModelAudit('ApiKey', key.id, null, row)
  // For the security log (stacksjs/stacks#3608); after the commit when the
  // key is created in a transaction, as a rotation's replacement is.
  announceSecurityEvent('api-key:created', { keyId: key.id, name: key.name, owner: { type: options.owner.type, id: options.owner.id } })
  return { plaintext: generated.key, key }
}

/** Create a key. The plaintext is in the result and nowhere else: store only what `key` holds. */
export async function createApiKey(options: CreateApiKeyOptions): Promise<CreatedApiKey> {
  await assertFrameworkApiKeysTable()
  return withIdentityAudit(audit => createApiKeyWithExecutor(asApiKeyExecutor(db), options, audit))
}

/** Keys an owner holds, newest first. Revoked keys included; their `revokedAt` says so. */
export async function listApiKeys(owner: { type: string, id: number | string }): Promise<ApiKeyRecord[]> {
  await assertFrameworkApiKeysTable()
  const rows = await asApiKeyExecutor(db).selectFrom(TABLE)
    .where('owner_type', '=', owner.type)
    .where('owner_id', '=', String(owner.id))
    .orderBy('id', 'desc')
    .selectAll()
    .execute()
  return rows.map(decode)
}

/** Revoke a key. Other processes stop accepting it within `cacheTtlSeconds`. */
function forgetCachedAfterCommit(hash: string): void {
  if (!enqueueAfterCommit(() => forgetCached(hash)))
    forgetCached(hash)
}

export async function revokeApiKey(id: number): Promise<boolean> {
  await assertFrameworkApiKeysTable()
  return withIdentityAudit(async (audit) => {
    const row = audit
      ? await lockRow(db, TABLE, { id })
      : await asApiKeyExecutor(db).selectFrom(TABLE).where('id', '=', id).select(['key_hash', 'revoked_at', 'name', 'owner_type', 'owner_id']).executeTakeFirst()
    if (!row)
      return false

    if (!row.revoked_at) {
      const now = sqlDateTime()
      const changes = { revoked_at: now, updated_at: now }
      await asApiKeyExecutor(db).updateTable(TABLE).set(changes).where('id', '=', id).execute()
      if (audit)
        await recordModelAudit('ApiKey', id, row, { ...row, ...changes })
      announceSecurityEvent('api-key:revoked', { keyId: id, name: String(row.name), owner: { type: String(row.owner_type), id: String(row.owner_id) } })
    }

    forgetCachedAfterCommit(String(row.key_hash))
    return true
  })
}

/**
 * Revoke every key an owner holds that is not revoked already, as
 * `revokeApiKey` revokes one, and return how many it revoked. The owner's
 * type is matched without regard to case, so `User` and `user` are one
 * owner. In a transaction it is part of it: the keys are announced, and
 * forgotten by this process's cache, once it commits; other processes stop
 * accepting them within `cacheTtlSeconds`. Disabling an account revokes the
 * keys it owns this way (stacksjs/stacks#3605).
 */
export async function revokeOwnerApiKeys(owner: { type: string, id: number | string }): Promise<number> {
  // An app that owns `api_keys` holds no framework keys, so there are none to
  // revoke. Refusing instead would roll back the disable that called this.
  if (await apiKeysTableClash())
    return 0

  const wanted = owner.type.toLowerCase()
  const audit = identityAuditEnabled()
  const revoked = await db.transaction(async () => {
    let query = asApiKeyExecutor(db).selectFrom(TABLE)
      .where('owner_id', '=', String(owner.id))
      .whereNull('revoked_at')
      .select(['id', 'key_hash', 'name', 'owner_type', 'owner_id', 'revoked_at', 'updated_at'])
    if (getDatabaseDialect() !== 'sqlite' && typeof query.lockForUpdate === 'function')
      query = query.lockForUpdate()
    const rows = await query.execute()
    const live = rows.filter(row => String(row.owner_type).toLowerCase() === wanted)
    if (!live.length)
      return []

    const now = sqlDateTime()
    await asApiKeyExecutor(db).updateTable(TABLE).set({ revoked_at: now, updated_at: now }).where('id', 'in', live.map(row => Number(row.id))).execute()

    for (const row of live) {
      if (audit)
        await recordModelAudit('ApiKey', Number(row.id), row, { ...row, revoked_at: now, updated_at: now })
      announceSecurityEvent('api-key:revoked', { keyId: Number(row.id), name: String(row.name), owner: { type: String(row.owner_type), id: String(row.owner_id) } })
    }

    return live
  })
  if (!revoked.length)
    return 0

  const forget = (): void => {
    for (const row of revoked)
      forgetCached(String(row.key_hash))
  }

  if (!enqueueAfterCommit(forget))
    forget()
  return revoked.length
}

/**
 * Suspend a key: it is refused (403, reason `suspended`) until
 * `unsuspendApiKey` reinstates it. Unlike revoking, nothing is lost: the key,
 * its settings and its plaintext in the client stay as they are. Use it for
 * abuse holds and unpaid accounts. Other processes stop accepting it within
 * `cacheTtlSeconds`. Returns false when there is no such key.
 */
export async function suspendApiKey(id: number): Promise<boolean> {
  return setSuspended(id, true)
}

/** Lift a suspension. A key that is also revoked or expired stays refused. */
export async function unsuspendApiKey(id: number): Promise<boolean> {
  return setSuspended(id, false)
}

async function setSuspended(id: number, suspended: boolean): Promise<boolean> {
  await assertFrameworkApiKeysTable()
  return withIdentityAudit(async (audit) => {
    const row = audit
      ? await lockRow(db, TABLE, { id })
      : await asApiKeyExecutor(db).selectFrom(TABLE).where('id', '=', id).select(['key_hash', 'suspended_at']).executeTakeFirst()
    if (!row)
      return false

    if (Boolean(row.suspended_at) !== suspended) {
      const now = sqlDateTime()
      const changes = { suspended_at: suspended ? now : null, updated_at: now }
      await asApiKeyExecutor(db).updateTable(TABLE).set(changes).where('id', '=', id).execute()
      if (audit)
        await recordModelAudit('ApiKey', id, row, { ...row, ...changes })
    }

    forgetCachedAfterCommit(String(row.key_hash))
    return true
  })
}

/** What `updateApiKey` may change. The key itself, its owner and its kind never change. */
export interface UpdateApiKeyOptions {
  name?: string
  scopes?: string[]
  allowedOrigins?: string[]
  allowedIps?: string[]
  expiresAt?: Date | null
}

/**
 * Change a key's name, scopes or restrictions. The cached lookup of the key is
 * dropped in this process at once; other processes see the change once their
 * cached entry expires (`cacheTtlSeconds`). Returns the updated record, or
 * null when there is no such key.
 *
 * Under a maximum lifetime (`auth.apiKeys.maxLifetime`) the expiry can be
 * brought forward, but not removed or moved past the maximum from when the
 * key was made: that throws `ApiKeyLifetimeError`.
 */
export async function updateApiKey(id: number, changes: UpdateApiKeyOptions): Promise<ApiKeyRecord | null> {
  await assertFrameworkApiKeysTable()
  return withIdentityAudit(async (audit) => {
    const row = audit
      ? await lockRow(db, TABLE, { id })
      : await asApiKeyExecutor(db).selectFrom(TABLE).where('id', '=', id).selectAll().executeTakeFirst()
    if (!row)
      return null

    const set: Record<string, unknown> = { updated_at: sqlDateTime() }

    if (changes.name !== undefined) {
      if (!changes.name.trim()) throw new Error('[api-keys] An API key needs a name.')

      set.name = changes.name.trim()
    }

    if (changes.scopes !== undefined) set.scopes = JSON.stringify(changes.scopes)

    if (changes.allowedOrigins !== undefined) {
      if (String(row.kind) === 'publishable' && changes.allowedOrigins.length === 0)
        throw new Error('[api-keys] A publishable API key must keep at least one allowed origin.')

      set.allowed_origins = JSON.stringify(changes.allowedOrigins)
    }

    if (changes.allowedIps !== undefined) {
      validateIps(changes.allowedIps)
      set.allowed_ips = JSON.stringify(changes.allowedIps)
    }

    if (changes.expiresAt !== undefined) {
      // Within the maximum lifetime, counted from when the key was made
      // (stacksjs/stacks#3607). A key that should live longer is rotated.
      const maxLifetime = apiKeyMaxLifetimeMs()
      const limit = apiKeyExpiryLimit(parseDate(row.created_at) ?? new Date(), maxLifetime)
      if (limit && changes.expiresAt === null)
        throw new ApiKeyLifetimeError(maxLifetime, 'its expiry cannot be removed.')
      if (limit && changes.expiresAt && changes.expiresAt.getTime() > limit.getTime())
        throw new ApiKeyLifetimeError(maxLifetime, `this one cannot expire after ${limit.toISOString()}. Rotate it for a key with a lifetime of its own.`)

      set.expires_at = changes.expiresAt ? sqlDateTime(changes.expiresAt) : null
    }

    await asApiKeyExecutor(db).updateTable(TABLE).set(set).where('id', '=', id).execute()
    const updated = await asApiKeyExecutor(db).selectFrom(TABLE).where('id', '=', id).selectAll().executeTakeFirst()
    if (audit && updated)
      await recordModelAudit('ApiKey', id, row, updated)
    forgetCachedAfterCommit(String(row.key_hash))
    return updated ? decode(updated) : null
  })
}

/**
 * Replace a key with a new one holding the same name, owner, kind, scopes and
 * restrictions. Returns the new plaintext, once.
 *
 * By default the old key is revoked at once. With `overlapSeconds`, it stays
 * valid that long (its expiry is brought forward to then, never pushed back),
 * so clients can be moved to the new key without an outage.
 *
 * The replacement keeps the old key's expiry. Under a maximum lifetime it
 * expires no later than the maximum from now, which is how a key made before
 * the maximum, or one that never expires, is brought within it.
 */
export async function rotateApiKey(id: number, options: { overlapSeconds?: number } = {}): Promise<CreatedApiKey> {
  await assertFrameworkApiKeysTable()
  let oldKeyHash: string | null = null
  const audit = identityAuditEnabled()
  const created = await db.transaction(async (rawTrx) => {
    const trx = asApiKeyExecutor(rawTrx)
    let query = trx.selectFrom(TABLE).where('id', '=', id).selectAll()

    if (getDatabaseDialect() !== 'sqlite' && typeof query.lockForUpdate === 'function') {
      query = query.lockForUpdate()
    }

    const row = await query.executeTakeFirst()
    if (!row)
      throw new Error(`[api-keys] No API key ${id}.`)

    const old = decode(row)
    if (old.revokedAt)
      throw new Error(`[api-keys] API key ${id} is revoked; create a new one instead.`)
    // A replacement would not carry the suspension, so rotating would lift it.
    if (old.suspendedAt)
      throw new Error(`[api-keys] API key ${id} is suspended; unsuspend it before rotating.`)

    // The replacement keeps the old key's expiry, within the maximum lifetime
    // (stacksjs/stacks#3607): a key that never expires, or one made to outlive
    // the maximum before there was one, is replaced by one that lives the
    // maximum from now.
    const limit = apiKeyExpiryLimit(new Date())
    const expiresAt = limit && (!old.expiresAt || old.expiresAt.getTime() > limit.getTime()) ? limit : old.expiresAt

    // Execute replacement key creation inside the same transaction so a failure rolls back atomically.
    const replacement = await createApiKeyWithExecutor(trx, {
      owner: { type: old.ownerType, id: old.ownerId },
      name: old.name,
      kind: old.kind,
      scopes: old.scopes,
      allowedOrigins: old.allowedOrigins,
      allowedIps: old.allowedIps,
      expiresAt,
    }, audit)
    const overlap = Math.max(0, Math.floor(options.overlapSeconds ?? 0))
    const now = sqlDateTime()
    const until = new Date(Date.now() + overlap * 1000)
    const changes = overlap > 0
      ? { expires_at: sqlDateTime(old.expiresAt && old.expiresAt < until ? old.expiresAt : until), updated_at: now }
      : { revoked_at: now, updated_at: now }
    await trx.updateTable(TABLE).set(changes).where('id', '=', id).execute()
    if (audit)
      await recordModelAudit('ApiKey', id, row, { ...row, ...changes })

    if (overlap === 0) {
      // An overlapping key is not revoked; it expires when the overlap ends.
      // Announced once the rotation commits, like the replacement's creation.
      announceSecurityEvent('api-key:revoked', { keyId: old.id, name: old.name, owner: { type: old.ownerType, id: old.ownerId } })
    }

    oldKeyHash = String(row.key_hash)
    return replacement
  })
  // Invalidate cached lookup only after the transaction has committed.
  if (oldKeyHash) {
    forgetCachedAfterCommit(oldKeyHash)
  }

  return created
}

/** The API keys still in use, as `buddy compliance:check` reports them (stacksjs/stacks#3607). */
export interface ApiKeysInUse {
  /** Keys neither revoked nor past their expiry. A suspended key counts: it can be reinstated. */
  live: number
  /** Of those, the keys with no expiry, which work until someone revokes them. */
  withoutExpiry: number
  /** For each of the rest, how long it lives from when it was made, in milliseconds. */
  lifetimesMs: number[]
}

/**
 * Count the keys still in use: how many never expire, and how long each of
 * the others lives. A key made before a maximum lifetime keeps working, so
 * this is how one that outlives it is found. No `api_keys` table means no
 * key has been made; a table that is the app's own throws
 * `ApiKeysTableClashError`, since its rows are not the framework's keys.
 */
export async function apiKeysInUse(now: Date = new Date()): Promise<ApiKeysInUse> {
  if (!await tableExists(TABLE))
    return { live: 0, withoutExpiry: 0, lifetimesMs: [] }

  await assertFrameworkApiKeysTable()
  const rows = await asApiKeyExecutor(db).selectFrom(TABLE)
    .whereNull('revoked_at')
    .select(['created_at', 'expires_at'])
    .execute()

  const inUse: ApiKeysInUse = { live: 0, withoutExpiry: 0, lifetimesMs: [] }

  for (const row of rows) {
    const expiresAt = parseDate(row.expires_at)
    if (expiresAt && expiresAt.getTime() <= now.getTime())
      continue

    inUse.live++

    if (!expiresAt) {
      inUse.withoutExpiry++
      continue
    }

    const createdAt = parseDate(row.created_at)
    if (createdAt)
      inUse.lifetimesMs.push(expiresAt.getTime() - createdAt.getTime())
  }

  return inUse
}

/* -------------------------------------------------------------------------- */
/* Verification                                                                */
/* -------------------------------------------------------------------------- */

interface CachedLookup {
  key: ApiKeyRecord | null
  /** The user who owns it is disabled (stacksjs/stacks#3605). */
  ownerDisabled: boolean
  until: number
}

interface FoundKey {
  key: ApiKeyRecord
  ownerDisabled: boolean
}

const cache = new Map<string, CachedLookup>()
const negativeCache = new Map<string, number>()
const MAX_CACHED = 10_000
const MAX_NEGATIVE_CACHED = 2_000
const MAX_PENDING_USE = 1_000
let cacheGeneration = 0

function forgetCached(hash: string): void {
  cacheGeneration++
  cache.delete(hash)
  negativeCache.delete(hash)
}

/** Forget every cached lookup (tests, or after changing keys out of band). */
export function clearApiKeyCache(): void {
  frameworkTableConfirmed = false
  appModelOwner = undefined
  cacheGeneration++
  cache.clear()
  negativeCache.clear()
}

async function lookup(hash: string): Promise<FoundKey | null> {
  const now = Date.now()
  const cached = cache.get(hash)
  if (cached && cached.until > now)
    return cached.key ? { key: cached.key, ownerDisabled: cached.ownerDisabled } : null

  const negUntil = negativeCache.get(hash)

  if (negUntil !== undefined) {
    if (negUntil > now)
      return null

    negativeCache.delete(hash)
  }

  await assertFrameworkApiKeysTable()
  const generation = cacheGeneration
  const row = await asApiKeyExecutor(db.primary).selectFrom(TABLE).where('key_hash', '=', hash).selectAll().executeTakeFirst()
  const key = row ? decode(row) : null
  // A key that outlived its owner's disable (made while the disable ran, or
  // inserted by hand) is refused like a revoked one. Only a live key costs
  // the extra read.
  const ownerDisabled = key !== null && !key.revokedAt && userOwned(key.ownerType)
    && await ownerAccountDisabled(asApiKeyExecutor(db.primary), key.ownerId)
  if (generation !== cacheGeneration)
    return key ? { key, ownerDisabled } : null

  const { cacheTtlSeconds, negativeCacheTtlSeconds } = settings()

  if (key) {
    if (cache.size >= MAX_CACHED)
      cache.delete(cache.keys().next().value!)
    cache.set(hash, { key, ownerDisabled, until: now + cacheTtlSeconds * 1000 })
  }
  else {
    if (negativeCache.size >= MAX_NEGATIVE_CACHED)
      negativeCache.delete(negativeCache.keys().next().value!)
    negativeCache.set(hash, now + negativeCacheTtlSeconds * 1000)
  }

  return key ? { key, ownerDisabled } : null
}

/** The key a request carries: the configured header, or a bearer token with a key prefix. */
export function apiKeyFromRequest(request: Request): string | null {
  const { header, prefixes } = settings()
  const fromHeader = request.headers.get(header)?.trim()
  if (fromHeader)
    return fromHeader

  const authorization = request.headers.get('authorization') ?? ''
  const match = /^Bearer\s+(\S+)$/i.exec(authorization)
  // Only a bearer that looks like a key: a personal access token is not one.
  if (match?.[1] && Object.values(prefixes).some(prefix => prefix && match[1]!.startsWith(prefix)))
    return match[1]

  return null
}

/** Why a key was refused, and the status to answer with. */
export type ApiKeyFailure =
  | { ok: false, status: 401, reason: 'missing' | 'unknown' | 'revoked' | 'expired', message: string }
  | { ok: false, status: 403, reason: 'suspended' | 'ip' | 'origin' | 'scope', message: string }

export type ApiKeyVerification = { ok: true, key: ApiKeyRecord } | ApiKeyFailure

function originOf(request: Request): string | null {
  const origin = request.headers.get('origin')

  if (origin !== null) {
    const normalized = origin.trim().toLowerCase()
    if (!normalized || normalized === 'null')
      return null

    return normalized
  }

  const referer = request.headers.get('referer')
  if (!referer)
    return null

  try {
    return new URL(referer).origin.toLowerCase()
  }
  catch {
    return null
  }
}

/** Whether `origin` is allowed by an entry such as `https://example.com` or `https://*.example.com`. */
export function originAllowed(origin: string, allowed: readonly string[]): boolean {
  let parsed: URL

  try {
    parsed = new URL(origin)
  }
  catch {
    return false
  }

  return allowed.some((entry) => {
    const rule = entry.trim().toLowerCase().replace(/\/+$/, '')
    if (rule === '*')
      return true

    const wildcard = /^(https?):\/\/\*\.(.+)$/.exec(rule)
    if (wildcard)
      return parsed.protocol === `${wildcard[1]}:` && parsed.host.endsWith(`.${wildcard[2]}`)

    return parsed.origin === rule
  })
}

/** Whether `address` is in one of `allowed` (addresses or CIDR ranges). */
export function ipAllowed(address: string | null, allowed: readonly string[]): boolean {
  if (allowed.length === 0)
    return true
  if (!address)
    return false

  const lowerAddr = address.toLowerCase()
  const plain = lowerAddr.startsWith('::ffff:') && isIP(lowerAddr.slice(7)) === 4 ? lowerAddr.slice(7) : address
  const family = isIP(plain)
  if (!family)
    return false

  const list = new BlockList()

  for (const entry of allowed) {
    const [range, bits] = entry.split('/')
    const entryFamily = isIP(range ?? '')
    if (!entryFamily)
      continue

    const type = entryFamily === 4 ? 'ipv4' : 'ipv6'

    if (bits === undefined) {
      list.addAddress(range!, type)
    }
    else {
      const prefix = Number(bits)
      const maxBits = entryFamily === 4 ? 32 : 128
      if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxBits)
        continue

      list.addSubnet(range!, prefix, type)
    }
  }

  return list.check(plain, family === 4 ? 'ipv4' : 'ipv6')
}

/** Whether a key's scopes cover `required` (every one). `*` covers anything. */
export function apiKeyHasScopes(key: Pick<ApiKeyRecord, 'scopes'>, required: readonly string[]): boolean {
  return required.every(scope => key.scopes.includes('*') || key.scopes.includes(scope))
}

/**
 * Verify the key a request carries: present, known, not revoked, expired or suspended,
 * from an allowed IP, from an allowed origin when it is publishable, and
 * holding every scope in `scopes`. A verified key's use is recorded for the
 * next `last_used_at` flush.
 */
export async function verifyApiKey(request: Request, options: { scopes?: readonly string[] } = {}): Promise<ApiKeyVerification> {
  return verifyApiKeyValue(apiKeyFromRequest(request), { ...options, ip: clientAddress(request), origin: originOf(request) })
}

export interface VerifyApiKeyValueOptions {
  scopes?: readonly string[]
  /** The caller's address, checked against the key's IP allowlist. A key with an allowlist is refused without one. */
  ip?: string | null
  /** The caller's origin. A publishable key is refused without one it lists. */
  origin?: string | null
}

/**
 * {@link verifyApiKey} for a key that did not arrive in a request's headers:
 * one read from a different header, a message body, or handed over by a
 * library (an HQ service's read key, stacksjs/stacks#3563). Same checks, same
 * cache, same usage recording.
 */
export async function verifyApiKeyValue(plaintext: string | null | undefined, options: VerifyApiKeyValueOptions = {}): Promise<ApiKeyVerification> {
  if (!plaintext)
    return { ok: false, status: 401, reason: 'missing', message: `An API key is required: send it in the ${settings().header} header.` }

  const found = await lookup(hashApiKey(plaintext))
  if (!found)
    return { ok: false, status: 401, reason: 'unknown', message: 'The API key is not valid.' }

  const { key } = found
  // Disabling an account revokes its keys, so one that is still live is
  // refused as revoked (stacksjs/stacks#3605).
  if (key.revokedAt || found.ownerDisabled)
    return { ok: false, status: 401, reason: 'revoked', message: 'The API key has been revoked.' }
  if (key.expiresAt && key.expiresAt.getTime() <= Date.now())
    return { ok: false, status: 401, reason: 'expired', message: 'The API key has expired.' }
  if (key.suspendedAt)
    return { ok: false, status: 403, reason: 'suspended', message: 'The API key is suspended.' }
  if (!ipAllowed(options.ip ?? null, key.allowedIps))
    return { ok: false, status: 403, reason: 'ip', message: 'The API key may not be used from this address.' }

  if (key.kind === 'publishable') {
    const origin = options.origin?.toLowerCase()
    if (!origin || !originAllowed(origin, key.allowedOrigins))
      return { ok: false, status: 403, reason: 'origin', message: 'The API key may not be used from this origin.' }
  }

  if (options.scopes?.length && !apiKeyHasScopes(key, options.scopes))
    return { ok: false, status: 403, reason: 'scope', message: `The API key lacks the scope this needs: ${options.scopes.join(', ')}.` }

  noteApiKeyUse(key.id)
  return { ok: true, key }
}

/* -------------------------------------------------------------------------- */
/* Usage                                                                       */
/* -------------------------------------------------------------------------- */

const pendingUse = new Map<number, string>()
let flushTimer: ReturnType<typeof setTimeout> | undefined

function noteApiKeyUse(id: number): void {
  pendingUse.set(id, sqlDateTime())

  if (pendingUse.size >= MAX_PENDING_USE) {
    void flushApiKeyUsage().catch(error => console.error(`[api-keys] Could not record key usage: ${(error as Error).message}`))
    return
  }

  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      void flushApiKeyUsage().catch(error => console.error(`[api-keys] Could not record key usage: ${(error as Error).message}`))
    }, settings().usageFlushSeconds * 1000)
    flushTimer.unref?.()
  }
}

/**
 * Write the gathered `last_used_at` values: one update per key used since the
 * last flush, however many requests it served. Runs on a timer; call it at
 * shutdown, or in a test, to write now.
 */
export async function flushApiKeyUsage(): Promise<number> {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = undefined
  }

  const batch = [...pendingUse]
  pendingUse.clear()
  const CHUNK = 16

  for (let i = 0; i < batch.length; i += CHUNK) {
    await Promise.all(
      batch.slice(i, i + CHUNK).map(([id, usedAt]) =>
        asApiKeyExecutor(db).updateTable(TABLE).set({ last_used_at: usedAt }).where('id', '=', id).execute(),
      ),
    )
  }

  return batch.length
}
