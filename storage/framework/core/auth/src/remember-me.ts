import { Buffer } from 'node:buffer'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { db, getDatabaseDialect, mutationCount, parseSqlDateTime, sqlDateTime, tableHasColumn } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { shouldSecureAuthCookie } from './cookie'
import { rememberMeAllowed } from './session-policy'

/** Default cookie name for persistent remember-me authentication. */
export const REMEMBER_COOKIE_NAME = 'stacks_remember'

/** Default lifetime for remember-me tokens (30 days, in seconds). */
export const DEFAULT_REMEMBER_MAX_AGE: number = 30 * 24 * 60 * 60

export interface RememberTokenRecord {
  selector: string
  userId: number | string
  validatorHash: string
  expiresAt: Date
  createdAt: Date
  lastUsedAt?: Date | null
}

/**
 * Storage contract for remember-me selector/validator records.
 * Compatible with both synchronous in-memory stores and asynchronous DB/Redis stores.
 */
export interface RememberTokenStore {
  save: (record: RememberTokenRecord) => Promise<void> | void
  findBySelector: (selector: string) => Promise<RememberTokenRecord | null | undefined> | RememberTokenRecord | null | undefined
  deleteBySelector: (selector: string) => Promise<void> | void
  deleteAllForUser: (userId: number | string) => Promise<void> | void
  /**
   * Atomically consume (delete) a remember-me record matching both `selector`
   * and `validatorHash`. Returns `true` iff this caller won the deletion, or
   * `false` if a concurrent request already consumed it.
   */
  consumeBySelector?: (selector: string, validatorHash: string) => Promise<boolean> | boolean
  /**
   * Atomically mark a record as replaced: stamp `lastUsedAt` and bring
   * `expiresAt` forward to `expiresAt`, unless it is stamped already. Returns
   * `true` iff this caller did it. Lets the requests a page sent together with
   * one cookie all count, while only one of them rotates it.
   */
  retireBySelector?: (selector: string, validatorHash: string, retiredAt: Date, expiresAt: Date) => Promise<boolean> | boolean
}

export interface CreateRememberTokenOptions {
  /** Optional store to immediately persist the hashed record. */
  store?: RememberTokenStore
  /** Cookie name. Defaults to `stacks_remember`. */
  cookieName?: string
  /** Token lifetime in seconds. Defaults to 30 days. */
  maxAge?: number
  /** Cookie path. Defaults to `/`. */
  path?: string
  /** Cookie domain. */
  domain?: string
  /** Whether to attach the `Secure` attribute. */
  secure?: boolean
  /** `SameSite` attribute. Defaults to `Lax`. */
  sameSite?: 'Strict' | 'Lax' | 'None'
  /** Override current timestamp (ms) for deterministic testing. */
  now?: number
}

export interface CreatedRememberToken {
  /** Cookie pair in `stacks_remember=<id>|<selector>|<validator>` format. */
  cookie: string
  /** Raw cookie value `<id>|<selector>|<validator>` without the cookie name. */
  value: string
  /** Full `Set-Cookie` header string with security attributes. */
  setCookie: string
  /** Persistent storage record containing only the SHA-256 validator hash. */
  record: RememberTokenRecord
  selector: string
  validator: string
  validatorHash: string
  expiresAt: Date
}

export interface VerifyRememberCookieOptions {
  /** Cookie name expected if a `name=value` or `Cookie` header is passed. */
  cookieName?: string
  /** Replace the token on successful verification. Defaults to `true`. `false` only looks: the token stays good. */
  rotate?: boolean
  /**
   * How long a replaced token still signs its holder in, without being rotated
   * again. Defaults to `0`: it works once. {@link REMEMBER_ROTATION_GRACE_SECONDS}
   * is what authenticating a request uses.
   */
  graceSeconds?: number
  /** Revoke all remember tokens for the user if a valid selector presents a wrong validator (theft signal). Defaults to `true`. */
  revokeAllOnMismatch?: boolean
  /** Lifetime in seconds for the rotated token. Defaults to remaining TTL or 30 days. */
  maxAge?: number
  /** Cookie path for rotated `Set-Cookie`. */
  path?: string
  /** Cookie domain for rotated `Set-Cookie`. */
  domain?: string
  /** `Secure` flag for rotated `Set-Cookie`. */
  secure?: boolean
  /** `SameSite` flag for rotated `Set-Cookie`. */
  sameSite?: 'Strict' | 'Lax' | 'None'
  /**
   * The table the token's owner lives in, asked for `password_changed_at` and
   * `disabled_at`: a token issued before the password was last changed, or
   * whose account is disabled, signs nobody in. `false` for a guard whose
   * users are not in the database, or are checked elsewhere.
   */
  ownerType?: string | false
  /** Override current timestamp (ms) for deterministic testing. */
  now?: number
}

export type VerifyRememberCookieReason = 'malformed' | 'not_found' | 'expired' | 'mismatch' | 'disabled' | 'revoked'

export type VerifyRememberCookieResult =
  | {
    valid: true
    userId: number | string
    reason?: undefined
    /** Freshly rotated remember token to send back to the browser when `valid && rotate !== false`. */
    rotated?: CreatedRememberToken
  }
  | {
    valid: false
    userId?: undefined
    /**
     * Why the cookie signed nobody in. `'disabled'`: remember-me is off, as it
     * is under a compliance profile unless config/auth.ts turns it back on.
     * `'revoked'`: the password was changed after it was issued, or the account
     * is disabled.
     */
    reason: VerifyRememberCookieReason
    rotated?: undefined
  }

export interface ParsedRememberCookie {
  userId: string
  selector: string
  validator: string
}

/**
 * A browser sends every request of a page with the cookie it has at that
 * moment. The first one back replaces it, and the others arrive with a token
 * that no longer exists: they were answered 401 with the cookie cleared, which
 * signed the person out.
 */
export const REMEMBER_ROTATION_GRACE_SECONDS = 30

/** Default maximum number of remember-me token records retained in {@link MemoryRememberTokenStore}. */
export const DEFAULT_MAX_REMEMBER_TOKEN_ENTRIES = 10_000

export interface MemoryRememberTokenStoreOptions {
  /** Maximum number of token records retained in memory (default: 10_000). */
  maxEntries?: number
  /** Optional clock returning epoch milliseconds (defaults to `Date.now`). */
  now?: () => number
}

/**
 * In-memory implementation of {@link RememberTokenStore}.
 *
 * Prunes expired records on write/read and enforces a bounded `maxEntries` cap
 * (default 10,000) so long-running processes cannot leak memory unboundedly.
 */
export class MemoryRememberTokenStore implements RememberTokenStore {
  private readonly records = new Map<string, RememberTokenRecord>()
  private readonly maxEntries: number
  private readonly now: () => number
  private readonly hasCustomNow: boolean
  private lastPrunedAt = Number.NEGATIVE_INFINITY

  constructor(options: MemoryRememberTokenStoreOptions = {}) {
    const max = options.maxEntries ?? DEFAULT_MAX_REMEMBER_TOKEN_ENTRIES
    if (!Number.isInteger(max) || max < 1)
      throw new RangeError('MemoryRememberTokenStore maxEntries must be a positive integer')

    this.maxEntries = max
    this.hasCustomNow = typeof options.now === 'function'
    this.now = options.now ?? Date.now
  }

  /** Prune all records whose `expiresAt` is at or before `nowMs` (defaults to store clock). */
  prune(nowMs: number = this.now()): number {
    let removed = 0
    for (const [selector, record] of this.records) {
      if (record.expiresAt.getTime() <= nowMs) {
        this.records.delete(selector)
        removed++
      }
    }
    return removed
  }

  save(record: RememberTokenRecord): void {
    // Use the record's own createdAt floor when a test constructs backdated
    // records with a synthetic `now` without passing a custom store clock.
    const pruneAt = this.hasCustomNow
      ? this.now()
      : Math.min(this.now(), record.createdAt.getTime())

    if (this.records.size >= this.maxEntries || pruneAt - this.lastPrunedAt >= 60_000) {
      this.lastPrunedAt = pruneAt
      this.prune(pruneAt)
    }

    if (record.expiresAt.getTime() <= pruneAt) {
      this.records.delete(record.selector)
      return
    }

    if (this.records.has(record.selector))
      this.records.delete(record.selector)

    while (this.records.size >= this.maxEntries) {
      const oldest = this.records.keys().next().value
      if (oldest === undefined)
        break

      this.records.delete(oldest)
    }

    this.records.set(record.selector, { ...record })
  }

  /** @internal Raw lookup without wall-clock pruning so `verifyRememberCookie` can report `reason: 'expired'` under custom `options.now`. */
  findBySelectorRaw(selector: string): RememberTokenRecord | null {
    const rec = this.records.get(selector)
    return rec ? { ...rec } : null
  }

  findBySelector(selector: string): RememberTokenRecord | null {
    const rec = this.records.get(selector)
    if (!rec)
      return null

    if (rec.expiresAt.getTime() <= this.now()) {
      this.records.delete(selector)
      return null
    }

    return { ...rec }
  }

  deleteBySelector(selector: string): void {
    this.records.delete(selector)
  }

  consumeBySelector(selector: string, validatorHash: string): boolean {
    const existing = this.records.get(selector)
    if (!existing || !timingSafeHexEqual(existing.validatorHash, validatorHash))
      return false

    return this.records.delete(selector)
  }

  retireBySelector(selector: string, validatorHash: string, retiredAt: Date, expiresAt: Date): boolean {
    const existing = this.records.get(selector)
    if (!existing || existing.lastUsedAt || !timingSafeHexEqual(existing.validatorHash, validatorHash))
      return false

    this.records.set(selector, { ...existing, lastUsedAt: retiredAt, expiresAt })
    return true
  }

  deleteAllForUser(userId: number | string): void {
    const target = String(userId)

    for (const [selector, record] of this.records) {
      if (String(record.userId) === target)
        this.records.delete(selector)
    }
  }

  clear(): void {
    this.records.clear()
  }

  get size(): number {
    return this.records.size
  }

  listForUser(userId: number | string): RememberTokenRecord[] {
    const nowMs = this.now()
    const target = String(userId)
    const out: RememberTokenRecord[] = []

    for (const [selector, record] of this.records) {
      if (record.expiresAt.getTime() <= nowMs) {
        this.records.delete(selector)
        continue
      }

      if (String(record.userId) === target && !record.lastUsedAt)
        out.push({ ...record })
    }

    return out
  }
}

/**
 * Database-backed implementation of {@link RememberTokenStore}.
 * Uses a `remember_tokens` table (configurable) with columns:
 * `selector`, `user_id`, `validator_hash`, `expires_at`, `created_at`, `last_used_at`.
 */
export class DatabaseRememberTokenStore implements RememberTokenStore {
  constructor(private readonly tableName: string = 'remember_tokens') {
    if (!/^[a-z_][a-z0-9_]*$/i.test(tableName))
      throw new TypeError(`[auth] Invalid remember-me table name: ${JSON.stringify(tableName)}`)
  }

  /**
   * Idempotently create the `remember_tokens` table (and `user_id` index) if
   * it does not already exist. Safe across SQLite, PostgreSQL, and MySQL.
   */
  async ensureSchema(): Promise<void> {
    const dialect = getDatabaseDialect()
    const isMysql = dialect === 'mysql' || dialect === 'singlestore' || dialect === 'vitess'
    const q = (ident: string) => isMysql ? `\`${ident.replace(/`/g, '``')}\`` : `"${ident.replace(/"/g, '""')}"`
    const table = q(this.tableName)
    const idxName = q(`idx_${this.tableName}_user_id`)

    if (isMysql) {
      await db.unsafe(`CREATE TABLE IF NOT EXISTS ${table} (
        selector VARCHAR(64) PRIMARY KEY,
        user_id VARCHAR(64) NOT NULL,
        validator_hash VARCHAR(128) NOT NULL,
        expires_at DATETIME NOT NULL,
        created_at DATETIME NOT NULL,
        last_used_at DATETIME NULL,
        INDEX ${idxName} (user_id)
      )`).execute()
      return
    }

    if (dialect === 'postgres') {
      await db.unsafe(`CREATE TABLE IF NOT EXISTS ${table} (
        selector TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        validator_hash TEXT NOT NULL,
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP NOT NULL,
        last_used_at TIMESTAMP NULL
      )`).execute()
      await db.unsafe(`CREATE INDEX IF NOT EXISTS ${idxName} ON ${table} (user_id)`).execute()
      return
    }

    // SQLite
    await db.unsafe(`CREATE TABLE IF NOT EXISTS ${table} (
      selector TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      validator_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT NULL
    )`).execute()

    await db.unsafe(`CREATE INDEX IF NOT EXISTS ${idxName} ON ${table} (user_id)`).execute()
  }

  async save(record: RememberTokenRecord): Promise<void> {
    await db.insertInto(this.tableName)
      .values({
        selector: record.selector,
        user_id: String(record.userId),
        validator_hash: record.validatorHash,
        expires_at: sqlDateTime(record.expiresAt),
        created_at: sqlDateTime(record.createdAt),
        last_used_at: record.lastUsedAt ? sqlDateTime(record.lastUsedAt) : null,
      })
      .execute()
  }

  async findBySelector(selector: string): Promise<RememberTokenRecord | null> {
    const row = await db.primary.selectFrom(this.tableName)
      .where('selector', '=', selector)
      .select(['selector', 'user_id', 'validator_hash', 'expires_at', 'created_at', 'last_used_at'])
      .executeTakeFirst()

    if (!row)
      return null

    return {
      selector: String(row.selector),
      userId: row.user_id as number | string,
      validatorHash: String(row.validator_hash),
      expiresAt: parseSqlDateTime(row.expires_at) ?? new Date(0),
      createdAt: parseSqlDateTime(row.created_at) ?? new Date(0),
      lastUsedAt: row.last_used_at != null ? parseSqlDateTime(row.last_used_at) : null,
    }
  }

  async deleteBySelector(selector: string): Promise<void> {
    await db.deleteFrom(this.tableName)
      .where('selector', '=', selector)
      .execute()
  }

  async consumeBySelector(selector: string, validatorHash: string): Promise<boolean> {
    const result = await db.deleteFrom(this.tableName)
      .where('selector', '=', selector)
      .where('validator_hash', '=', validatorHash)
      .execute()
    return mutationCount(result) === 1
  }

  async retireBySelector(selector: string, validatorHash: string, retiredAt: Date, expiresAt: Date): Promise<boolean> {
    const result = await db.updateTable(this.tableName)
      .set({ last_used_at: sqlDateTime(retiredAt), expires_at: sqlDateTime(expiresAt) })
      .where('selector', '=', selector)
      .where('validator_hash', '=', validatorHash)
      .whereNull('last_used_at')
      .execute()
    if (mutationCount(result) !== 1)
      return false
    // Every rotation leaves one of these behind, and only its own holder would
    // ever ask for it again.
    await db.deleteFrom(this.tableName)
      .whereNotNull('last_used_at')
      .where('expires_at', '<', sqlDateTime(retiredAt))
      .execute()
    return true
  }

  async deleteAllForUser(userId: number | string): Promise<void> {
    await db.deleteFrom(this.tableName)
      .where('user_id', '=', String(userId))
      .execute()
  }
}

/**
 * The store used when the application chose none: `remember_tokens` once
 * `buddy migrate` has created it, else this process's memory.
 *
 * It was always the memory one, so "remember me" was forgotten by every deploy
 * and restart, and a second process signed the person out.
 */
class DefaultRememberTokenStore implements RememberTokenStore {
  private readonly memory = new MemoryRememberTokenStore()
  private readonly database = new DatabaseRememberTokenStore()
  private migrated = false
  private missingUntil = 0
  private warned = false

  private async store(): Promise<RememberTokenStore> {
    if (this.migrated)
      return this.database
    if (Date.now() < this.missingUntil)
      return this.memory
    // A column of ours, so an application table with the same name is not taken
    // for it. An unreachable database throws: it does not mean "no table".
    this.migrated = await tableHasColumn('remember_tokens', 'selector')
    if (this.migrated)
      return this.database

    this.missingUntil = Date.now() + 60_000
    return this.memory
  }

  async save(record: RememberTokenRecord): Promise<void> {
    const store = await this.store()

    if (store === this.memory && !this.warned) {
      this.warned = true
      log.warn('[auth] There is no remember_tokens table, so "remember me" lasts only until this process restarts. Run `buddy migrate`.')
    }

    await store.save(record)
  }

  async findBySelector(selector: string): Promise<RememberTokenRecord | null | undefined> {
    const store = await this.store()
    return store === this.memory ? this.memory.findBySelectorRaw(selector) : store.findBySelector(selector)
  }

  async deleteBySelector(selector: string): Promise<void> {
    await (await this.store()).deleteBySelector(selector)
  }

  async deleteAllForUser(userId: number | string): Promise<void> {
    await (await this.store()).deleteAllForUser(userId)
  }

  async consumeBySelector(selector: string, validatorHash: string): Promise<boolean> {
    return (await this.store()).consumeBySelector!(selector, validatorHash)
  }

  async retireBySelector(selector: string, validatorHash: string, retiredAt: Date, expiresAt: Date): Promise<boolean> {
    return (await this.store()).retireBySelector!(selector, validatorHash, retiredAt, expiresAt)
  }
}

let defaultRememberStore: RememberTokenStore = new DefaultRememberTokenStore()

export function getDefaultRememberTokenStore(): RememberTokenStore {
  return defaultRememberStore
}

export function setDefaultRememberTokenStore(store: RememberTokenStore): void {
  defaultRememberStore = store
}

/** Go back to the framework's default store. */
export function resetDefaultRememberTokenStore(): void {
  defaultRememberStore = new DefaultRememberTokenStore()
}

/**
 * Compute the SHA-256 hex digest of a plaintext remember-me validator.
 */
export function hashRememberValidator(validator: string): string {
  return createHash('sha256').update(validator).digest('hex')
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  if (!/^[0-9a-f]+$/i.test(aHex) || !/^[0-9a-f]+$/i.test(bHex) || aHex.length % 2 !== 0 || bHex.length % 2 !== 0) {
    const dummy = Buffer.alloc(32)
    timingSafeEqual(dummy, dummy)
    return false
  }

  const a = Buffer.from(aHex, 'hex')
  const b = Buffer.from(bHex, 'hex')

  if (a.length !== b.length) {
    timingSafeEqual(a, a)
    return false
  }

  return timingSafeEqual(a, b)
}

const COOKIE_NAME_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const COOKIE_ATTR_UNSAFE_RE = /[\x00-\x1F\x7F;]/
const COOKIE_DOMAIN_UNSAFE_RE = /[\x00-\x1F\x7F;\s]/
const ALLOWED_SAME_SITE = new Set(['Strict', 'Lax', 'None'])

function formatRememberSetCookie(
  cookieName: string,
  value: string,
  options: {
    maxAge: number
    path?: string
    domain?: string
    secure?: boolean
    sameSite?: 'Strict' | 'Lax' | 'None'
  },
): string {
  if (!COOKIE_NAME_TOKEN_RE.test(cookieName))
    throw new TypeError(`[auth] Invalid remember cookie name: ${cookieName}`)

  const path = options.path ?? '/'
  if (COOKIE_ATTR_UNSAFE_RE.test(path))
    throw new TypeError(`[auth] Invalid remember cookie path`)

  const sameSite = options.sameSite ?? 'Lax'
  if (!ALLOWED_SAME_SITE.has(sameSite))
    throw new TypeError(`[auth] Invalid remember cookie SameSite: ${String(sameSite)}`)
  if (options.domain && COOKIE_DOMAIN_UNSAFE_RE.test(options.domain))
    throw new TypeError(`[auth] Invalid remember cookie domain`)

  const secure = options.secure ?? shouldSecureAuthCookie()
  const parts = [
    `${cookieName}=${encodeURIComponent(value)}`,
    `Path=${path}`,
    `Max-Age=${Math.max(0, Math.floor(options.maxAge))}`,
    'HttpOnly',
    `SameSite=${sameSite}`,
  ]
  if (options.domain)
    parts.push(`Domain=${options.domain}`)
  if (secure)
    parts.push('Secure')
  return parts.join('; ')
}

/**
 * Parse a remember-me cookie from any of:
 * - full `Cookie` header (`foo=1; stacks_remember=42|sel|val`)
 * - `Set-Cookie` header (`stacks_remember=42%7Csel%7Cval; Path=/; HttpOnly`),
 *   whose value is percent-encoded when issued and decoded here
 * - cookie pair (`stacks_remember=42|sel|val`)
 * - raw value (`42|sel|val`)
 */
export function parseRememberCookie(
  input: string,
  cookieName: string = REMEMBER_COOKIE_NAME,
): ParsedRememberCookie | null {
  if (!input || typeof input !== 'string')
    return null

  let rawValue = input.trim()
  const prefix = `${cookieName}=`

  if (rawValue.includes('=')) {
    let found: string | undefined

    for (const segment of rawValue.split(';')) {
      const trimmed = segment.trim()

      if (trimmed.startsWith(prefix)) {
        found = trimmed.slice(prefix.length)
        break
      }
    }

    if (!found)
      return null

    rawValue = found
  }

  try {
    rawValue = decodeURIComponent(rawValue)
  }
  catch {
    return null
  }

  const parts = rawValue.split('|')
  if (parts.length !== 3)
    return null

  const [userId, selector, validator] = parts
  if (!userId || !selector || !validator)
    return null

  if (!/^[0-9a-f]+$/i.test(selector) || !/^[0-9a-f]+$/i.test(validator))
    return null

  return { userId, selector, validator }
}

/**
 * Extract the raw remember-me cookie pair from an HTTP request's `Cookie` header.
 */
export function extractRememberCookie(
  request: Request | { headers: Headers } | undefined,
  cookieName: string = REMEMBER_COOKIE_NAME,
): string | undefined {
  const header = request?.headers?.get('cookie')
  if (!header)
    return undefined

  const prefix = `${cookieName}=`

  for (const segment of header.split(';')) {
    const trimmed = segment.trim()

    if (trimmed.startsWith(prefix)) {
      const value = trimmed.slice(prefix.length)
      return value.length > 0 ? `${cookieName}=${value}` : undefined
    }
  }

  return undefined
}

/**
 * Build a `Set-Cookie` header that expires/clears the remember-me cookie.
 */
export function clearRememberCookie(
  options: Pick<CreateRememberTokenOptions, 'cookieName' | 'path' | 'domain' | 'secure' | 'sameSite'> = {},
): string {
  return formatRememberSetCookie(options.cookieName ?? REMEMBER_COOKIE_NAME, '', {
    maxAge: 0,
    path: options.path,
    domain: options.domain,
    secure: options.secure,
    sameSite: options.sameSite,
  })
}

/**
 * Generate a split-token (selector + validator) remember-me credential.
 *
 * The validator is hashed with SHA-256 before persistence so a read-only
 * database compromise cannot forge remember-me cookies.
 */
export async function createRememberToken(
  userId: number | string,
  options: CreateRememberTokenOptions = {},
): Promise<CreatedRememberToken> {
  const cookieName = options.cookieName ?? REMEMBER_COOKIE_NAME
  const maxAge = options.maxAge ?? DEFAULT_REMEMBER_MAX_AGE
  if (!Number.isFinite(maxAge) || maxAge <= 0)
    throw new TypeError('[auth] Remember token maxAge must be a positive number of seconds.')

  const now = options.now ?? Date.now()
  const selector = randomBytes(16).toString('hex')
  const validator = randomBytes(32).toString('hex')
  const validatorHash = hashRememberValidator(validator)
  const createdAt = new Date(now)
  const expiresAt = new Date(now + maxAge * 1000)

  const record: RememberTokenRecord = {
    selector,
    userId,
    validatorHash,
    expiresAt,
    createdAt,
    lastUsedAt: null,
  }

  if (options.store)
    await options.store.save(record)

  const value = `${userId}|${selector}|${validator}`
  const cookie = `${cookieName}=${value}`
  const setCookie = formatRememberSetCookie(cookieName, value, {
    maxAge,
    path: options.path,
    domain: options.domain,
    secure: options.secure,
    sameSite: options.sameSite,
  })

  return {
    cookie,
    value,
    setCookie,
    record,
    selector,
    validator,
    validatorHash,
    expiresAt,
  }
}

/**
 * Verify a remember-me cookie against `store` in constant time and
 * automatically rotate the token on use (preventing replay/theft).
 *
 * If a valid selector is presented with an invalid validator (a classic
 * indicator of cookie theft), the compromised selector is deleted — and when
 * `revokeAllOnMismatch` is enabled (default), all remember tokens for that
 * user are immediately revoked.
 */
export async function verifyRememberCookie(
  cookieValue: string,
  store: RememberTokenStore,
  options: VerifyRememberCookieOptions = {},
): Promise<VerifyRememberCookieResult> {
  // A remembered sign-in would undo automatic logoff: the person it signed
  // out would be signed straight back in. Under a compliance profile it signs
  // nobody in unless config/auth.ts sets `rememberMe` (stacksjs/stacks#3602).
  // The record is left as it is, for an app that turns it back on.
  if (!rememberMeAllowed())
    return { valid: false, reason: 'disabled' }

  const parsed = parseRememberCookie(cookieValue, options.cookieName)
  if (!parsed)
    return { valid: false, reason: 'malformed' }

  const record = store instanceof MemoryRememberTokenStore
    ? store.findBySelectorRaw(parsed.selector)
    : await store.findBySelector(parsed.selector)
  const computedHash = hashRememberValidator(parsed.validator)

  if (!record) {
    // Perform a dummy constant-time compare to avoid timing oracle on selector lookup.
    timingSafeHexEqual(computedHash, computedHash)
    return { valid: false, reason: 'not_found' }
  }

  const now = options.now ?? Date.now()

  if (record.expiresAt.getTime() <= now) {
    await store.deleteBySelector(parsed.selector)
    return { valid: false, reason: 'expired' }
  }

  const validatorMatches = timingSafeHexEqual(computedHash, record.validatorHash)
  const userMatches = String(record.userId) === String(parsed.userId)

  if (!validatorMatches || !userMatches) {
    // Selector matched an active record, but validator or userId did not:
    // invalidate the token (and by default all remember tokens for that user).
    await store.deleteBySelector(parsed.selector)
    if (options.revokeAllOnMismatch !== false)
      await store.deleteAllForUser(record.userId)
    return { valid: false, reason: 'mismatch' }
  }

  if (options.ownerType !== undefined && options.ownerType !== false) {
    // The sweep after a password change deletes these tokens. This is for the
    // one it missed: written meanwhile by a rotation, or kept in the memory of
    // another process.
    const { getTokenOwnerCredentialState, isIssuedBeforePasswordChange } = await import('./tokens')
    const owner = await getTokenOwnerCredentialState(record.userId, db.primary as never, options.ownerType)

    if (owner.disabled || isIssuedBeforePasswordChange(record.createdAt, owner.passwordChangedAt)) {
      await store.deleteBySelector(parsed.selector)
      return { valid: false, reason: 'revoked' }
    }
  }

  if (options.rotate === false || record.lastUsedAt)
    return { valid: true, userId: record.userId }

  const graceSeconds = Math.max(0, options.graceSeconds ?? 0)

  if (graceSeconds > 0 && typeof store.retireBySelector === 'function') {
    const graceEnds = new Date(Math.min(record.expiresAt.getTime(), now + graceSeconds * 1000))

    if (!await store.retireBySelector(parsed.selector, record.validatorHash, new Date(now), graceEnds)) {
      // Another request got here first. Unless the token was revoked instead,
      // this one is signed in by it and leaves the new cookie to that one.
      const current = await store.findBySelector(parsed.selector)
      return current ? { valid: true, userId: current.userId } : { valid: false, reason: 'not_found' }
    }
  }
  // Atomically consume the old token so concurrent replays cannot both succeed.
  else if (typeof store.consumeBySelector === 'function') {
    const consumed = await store.consumeBySelector(parsed.selector, record.validatorHash)
    if (!consumed)
      return { valid: false, reason: 'not_found' }
  }
  else {
    await store.deleteBySelector(parsed.selector)
  }

  const remainingSeconds = Math.max(1, Math.ceil((record.expiresAt.getTime() - now) / 1000))
  const rotated = await createRememberToken(record.userId, {
    store,
    cookieName: options.cookieName,
    maxAge: options.maxAge ?? remainingSeconds,
    path: options.path,
    domain: options.domain,
    secure: options.secure,
    sameSite: options.sameSite,
    now,
  })

  return {
    valid: true,
    userId: record.userId,
    rotated,
  }
}

/**
 * Revoke all remember-me tokens belonging to a user.
 */
export async function revokeRememberTokens(
  userId: number | string,
  store: RememberTokenStore,
): Promise<void> {
  await store.deleteAllForUser(userId)
}

/**
 * Revoke the remember-me token of the device signing out: the one its request
 * presented, and the one this request already exchanged it for, if it did.
 * Other devices keep theirs; `revokeRememberTokens` signs every one of them
 * out.
 *
 * A token another request exchanged a moment ago has a successor on its way
 * to this same browser, which only that other request knows. Leaving it would
 * sign the browser back in, so then every token of the user goes.
 */
export async function revokePresentedRememberToken(
  request: Request | { headers: Headers } | undefined,
  store: RememberTokenStore,
  options: { cookieName?: string, rotated?: Array<string | undefined> } = {},
): Promise<void> {
  const presented = extractRememberCookie(request, options.cookieName)
  const exchanged = (options.rotated ?? []).filter((cookie): cookie is string => Boolean(cookie))

  for (const cookie of new Set([presented, ...exchanged])) {
    const parsed = cookie ? parseRememberCookie(cookie, options.cookieName) : null
    const record = parsed ? await store.findBySelector(parsed.selector) : null
    // A selector alone proves nothing, and must not sign its owner out.
    if (!parsed || !record || !timingSafeHexEqual(hashRememberValidator(parsed.validator), record.validatorHash))
      continue

    if (record.lastUsedAt && exchanged.length === 0)
      await store.deleteAllForUser(record.userId)
    else
      await store.deleteBySelector(parsed.selector)
  }
}
