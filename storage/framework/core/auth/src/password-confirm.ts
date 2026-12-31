import { createHash } from 'node:crypto'
import { config } from '@stacksjs/config'
import { getCurrentRequest } from '@stacksjs/router'
import { verifyHash } from '@stacksjs/security'
import { Auth } from './authentication'
import { authCookieToken } from './cookie'
import { DUMMY_BCRYPT_HASH } from './internal-constants'
import { authenticatedUser } from './middleware'

/** Default password confirmation window: 3 hours (10,800 seconds), matching Laravel. */
export const DEFAULT_PASSWORD_CONFIRM_TIMEOUT_SECONDS = 10_800

/** Default maximum number of entries retained in {@link MemoryPasswordConfirmationStore}. */
export const DEFAULT_MAX_PASSWORD_CONFIRM_ENTRIES = 10_000

export interface PasswordConfirmationStore {
  get: (key: string, nowMs?: number) => Promise<number | null> | number | null
  set: (key: string, confirmedAtMs: number, ttlSeconds: number) => Promise<void> | void
  delete: (key: string) => Promise<void> | void
  clear?: () => Promise<void> | void
}

export interface MemoryPasswordConfirmationStoreOptions {
  /** Maximum number of confirmation entries held in memory (default: 10_000). */
  maxEntries?: number
  /** Optional clock returning epoch milliseconds (defaults to `Date.now`). */
  now?: () => number
}

export interface ConfirmPasswordUser {
  id?: string | number
  password?: string | null
}

export interface ConfirmPasswordOptions {
  /**
   * Explicit identifier to store the confirmation under. Defaults to the session
   * or token of the request being handled, which is what the middleware checks,
   * and to `user.id` outside a request.
   */
  key?: string | number
  /** Confirmation window in seconds. Defaults to 10800 (3 hours). */
  timeoutSeconds?: number
  /** Custom persistence store (defaults to built-in in-memory store). */
  store?: PasswordConfirmationStore
  /** Clock function returning epoch ms (defaults to `Date.now`). */
  now?: () => number
}

export interface PasswordConfirmCheckOptions {
  store?: PasswordConfirmationStore
  now?: () => number
}

export interface PasswordConfirmMiddlewareOptions {
  /** Confirmation window in seconds. Defaults to 10800 (3 hours). */
  timeoutSeconds?: number
  /** Redirect location for non-JSON / HTML requests when confirmation is missing or expired. Defaults to `/confirm-password`. */
  redirectTo?: string
  /** Optional custom resolver for the user or session key from the incoming request. */
  resolveKey?: (request: Request) => Promise<string | number | null | undefined> | string | number | null | undefined
  /** Custom persistence store (defaults to built-in in-memory store). */
  store?: PasswordConfirmationStore
  /** Clock function returning epoch ms (defaults to `Date.now`). */
  now?: () => number
}

export type PasswordConfirmMiddleware = (
  request: Request,
  next: (request: Request) => Promise<Response> | Response,
) => Promise<Response>

interface MemoryPasswordConfirmationEntry {
  confirmedAtMs: number
  expiresAtMs: number
  storedAtWallMs: number
  wallExpiresAtMs: number
}

export class MemoryPasswordConfirmationStore implements PasswordConfirmationStore {
  private readonly entries = new Map<string, MemoryPasswordConfirmationEntry>()
  private readonly maxEntries: number
  private readonly now: () => number
  private readonly hasCustomNow: boolean

  constructor(options: MemoryPasswordConfirmationStoreOptions = {}) {
    const max = options.maxEntries ?? DEFAULT_MAX_PASSWORD_CONFIRM_ENTRIES
    if (!Number.isInteger(max) || max < 1)
      throw new RangeError('MemoryPasswordConfirmationStore maxEntries must be a positive integer')

    this.maxEntries = max
    this.hasCustomNow = typeof options.now === 'function'
    this.now = options.now ?? Date.now
  }

  private isExpired(entry: MemoryPasswordConfirmationEntry, explicitNowMs?: number): boolean {
    if (explicitNowMs !== undefined)
      return entry.expiresAtMs <= explicitNowMs

    const currentNow = this.now()
    if (this.hasCustomNow)
      return entry.expiresAtMs <= currentNow
    // When a caller recorded a synthetic clock timestamp (far from wall time),
    // evaluate wall-clock TTL via `wallExpiresAtMs`; otherwise use `expiresAtMs`.
    if (Math.abs(entry.confirmedAtMs - entry.storedAtWallMs) > 60_000)
      return entry.wallExpiresAtMs <= currentNow

    return entry.expiresAtMs <= currentNow
  }

  /** Remove all expired confirmation records from memory. */
  prune(nowMs?: number): number {
    let removed = 0

    for (const [key, entry] of this.entries) {
      if (this.isExpired(entry, nowMs)) {
        this.entries.delete(key)
        removed++
      }
    }

    return removed
  }

  get(key: string, nowMs?: number): number | null {
    const entry = this.entries.get(key)
    if (!entry)
      return null

    if (this.isExpired(entry, nowMs)) {
      this.entries.delete(key)
      return null
    }
    // Refresh recency (LRU) on read
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.confirmedAtMs
  }

  set(key: string, confirmedAtMs: number, ttlSeconds: number = DEFAULT_PASSWORD_CONFIRM_TIMEOUT_SECONDS): void {
    const ttlMs = Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds * 1000 : 0

    if (ttlMs <= 0) {
      this.entries.delete(key)
      return
    }

    const wallNow = this.now()
    const entry: MemoryPasswordConfirmationEntry = {
      confirmedAtMs,
      expiresAtMs: confirmedAtMs + ttlMs,
      storedAtWallMs: wallNow,
      wallExpiresAtMs: wallNow + ttlMs,
    }

    if (this.entries.has(key))
      this.entries.delete(key)

    if (this.entries.size >= this.maxEntries) {
      this.prune()

      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value
        if (oldest === undefined)
          break

        this.entries.delete(oldest)
      }
    }

    this.entries.set(key, entry)
  }

  delete(key: string): void {
    this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }

  get size(): number {
    return this.entries.size
  }
}

/**
 * Confirmations in the application's cache, so every process and server that
 * shares it sees them.
 */
export class CachePasswordConfirmationStore implements PasswordConfirmationStore {
  private entry(key: string): string {
    return `password-confirmed:${createHash('sha256').update(key).digest('hex')}`
  }

  async get(key: string): Promise<number | null> {
    const { cache } = await import('@stacksjs/cache')
    const confirmedAt = Number(await cache.get(this.entry(key)) ?? Number.NaN)
    return Number.isFinite(confirmedAt) ? confirmedAt : null
  }

  async set(key: string, confirmedAtMs: number, ttlSeconds: number): Promise<void> {
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0)
      return this.delete(key)

    const { cache } = await import('@stacksjs/cache')
    if (!await cache.set(this.entry(key), confirmedAtMs, Math.ceil(ttlSeconds)))
      throw new Error('[auth] The password confirmation could not be stored in the cache.')
  }

  async delete(key: string): Promise<void> {
    const { cache } = await import('@stacksjs/cache')
    await cache.del(this.entry(key))
  }
}

let memoryStore = new MemoryPasswordConfirmationStore()
const cacheStore = new CachePasswordConfirmationStore()
let customStore: PasswordConfirmationStore | undefined

/**
 * Where confirmations are kept when nobody chose a store: the application's
 * cache when its driver is shared, else this process's memory. In memory, an
 * app with several processes asked for the password again whenever the next
 * request reached another one.
 */
function defaultStore(): PasswordConfirmationStore {
  if (customStore)
    return customStore

  const driver = config.cache?.driver ?? 'memory'
  return driver === 'memory' || driver === 'lru' ? memoryStore : cacheStore
}

/** Replace the default password confirmation store (e.g., with a Redis or database-backed store). */
export function setPasswordConfirmationStore(store: PasswordConfirmationStore): void {
  customStore = store
}

/** Go back to the default store, forgetting what this process's memory held. */
export function resetPasswordConfirmationStore(): void {
  customStore = undefined
  memoryStore = new MemoryPasswordConfirmationStore()
}

function configuredTimeoutSeconds(override?: number): number {
  if (override !== undefined) {
    return override
  }

  const fromConfig = (config.auth as { passwordConfirmTimeout?: number } | undefined)?.passwordConfirmTimeout
  return typeof fromConfig === 'number' && Number.isFinite(fromConfig) && fromConfig > 0
    ? fromConfig
    : DEFAULT_PASSWORD_CONFIRM_TIMEOUT_SECONDS
}

function normalizeConfirmationKey(key: string | number): string {
  return String(key).trim()
}

/**
 * The key a request's confirmation is kept under: the user together with the
 * session or token the request signed in with.
 *
 * Keyed by the user alone, one confirmation covered every session the account
 * had, so typing the password on one device opened the protected pages to
 * whoever held another. It also outlived the session: signing out and in again,
 * or resetting a password because somebody knew it, left it standing. A session
 * that ended takes its key with it.
 *
 * The user id alone when the request carries no credential of its own.
 */
export function passwordConfirmationKey(request: { headers: Headers } | null | undefined, userId: string | number): string {
  const id = normalizeConfirmationKey(userId)
  if (typeof request?.headers?.get !== 'function')
    return id

  const authorization = request.headers.get('authorization') ?? ''
  const credential = (/^bearer\s+/i.test(authorization) ? authorization.replace(/^bearer\s+/i, '').trim() : '')
    || authCookieToken(request)
    || authCookieToken(request, { name: 'session_id' })
  return credential ? `${id}:${createHash('sha256').update(credential).digest('hex')}` : id
}

/** `key` as given, and as {@link confirmPassword} stores it by default inside a request. */
function lookupKeys(key: string): string[] {
  const scoped = passwordConfirmationKey(getCurrentRequest(), key)
  return scoped === key ? [key] : [scoped, key]
}

/**
 * Verify a user's current password and, if valid, record the `password_confirmed_at`
 * timestamp in the confirmation store.
 *
 * Always performs a password hash verification even when no hash is present on the
 * user object to avoid timing side-channels.
 */
export async function confirmPassword(
  user: ConfirmPasswordUser | null | undefined,
  password: string,
  options: ConfirmPasswordOptions = {},
): Promise<boolean> {
  const hashToVerify = user?.password || DUMMY_BCRYPT_HASH
  const isValid = await verifyHash(password || '', hashToVerify)

  if (!user || !user.password || !isValid) {
    return false
  }

  const rawKey = options.key ?? (user.id === undefined || user.id === null || String(user.id).trim() === '' ? undefined : passwordConfirmationKey(getCurrentRequest(), user.id))
  if (rawKey === undefined || rawKey === null || String(rawKey).trim() === '') {
    throw new Error('confirmPassword() requires a user id or explicit options.key')
  }

  const store = options.store ?? defaultStore()
  const nowMs = (options.now ?? Date.now)()
  const timeoutSeconds = configuredTimeoutSeconds(options.timeoutSeconds)

  await store.set(normalizeConfirmationKey(rawKey), nowMs, timeoutSeconds)
  return true
}

/**
 * Retrieve the recorded `password_confirmed_at` timestamp (epoch ms) for a user or session,
 * or `null` if none is stored.
 */
export async function getPasswordConfirmedAt(
  userIdOrSessionId: string | number,
  options: PasswordConfirmCheckOptions = {},
): Promise<number | null> {
  const key = normalizeConfirmationKey(userIdOrSessionId)
  if (!key) return null

  const store = options.store ?? defaultStore()

  for (const candidate of lookupKeys(key)) {
    const confirmedAt = await store.get(candidate, options.now?.())
    if (confirmedAt !== null)
      return confirmedAt
  }

  return null
}

/**
 * Check whether the given user or session has confirmed their password within
 * `timeoutSeconds` (defaults to 10800s / 3 hours).
 */
export async function hasConfirmedPassword(
  userIdOrSessionId: string | number,
  timeoutSeconds?: number,
  options: PasswordConfirmCheckOptions = {},
): Promise<boolean> {
  const key = normalizeConfirmationKey(userIdOrSessionId)
  if (!key) return false

  const store = options.store ?? defaultStore()
  const nowMs = (options.now ?? Date.now)()
  const windowMs = configuredTimeoutSeconds(timeoutSeconds) * 1000

  for (const candidate of lookupKeys(key)) {
    const confirmedAt = await store.get(candidate, options.now ? nowMs : undefined)
    if (confirmedAt === null)
      continue
    if (Number.isFinite(windowMs) && windowMs > 0 && nowMs - confirmedAt <= windowMs)
      return true

    await store.delete(candidate)
  }

  return false
}

/**
 * Clear any recorded password confirmation for the given user or session.
 */
export async function clearPasswordConfirmation(
  userIdOrSessionId: string | number,
  options: Pick<PasswordConfirmCheckOptions, 'store'> = {},
): Promise<void> {
  const key = normalizeConfirmationKey(userIdOrSessionId)
  if (!key) return

  const store = options.store ?? defaultStore()
  for (const candidate of lookupKeys(key))
    await store.delete(candidate)
}

/**
 * Record that this request's user just proved their password by other means,
 * such as {@link confirmUserPassword} with its attempt limit.
 */
export async function recordPasswordConfirmation(
  request: { headers: Headers },
  userId: string | number,
  options: Pick<ConfirmPasswordOptions, 'timeoutSeconds' | 'store' | 'now'> = {},
): Promise<{ expiresIn: number }> {
  const expiresIn = configuredTimeoutSeconds(options.timeoutSeconds)
  await (options.store ?? defaultStore()).set(passwordConfirmationKey(request, userId), (options.now ?? Date.now)(), expiresIn)
  return { expiresIn }
}

function expectsJsonResponse(request: Request): boolean {
  const accept = (request.headers.get('accept') || '').toLowerCase()

  if (accept) {
    let bestJsonQ = -1
    let bestHtmlQ = -1

    for (const part of accept.split(',')) {
      const [rawType = '', ...params] = part.trim().split(';')
      const type = rawType.trim()
      if (!type)
        continue

      let q = 1

      for (const param of params) {
        const trimmed = param.trim()

        if (trimmed.startsWith('q=')) {
          const parsed = Number(trimmed.slice(2).trim())
          q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0
          break
        }
      }

      if (type === 'application/json' || (type.startsWith('application/') && type.endsWith('+json'))) {
        if (q > bestJsonQ)
          bestJsonQ = q
      }
      else if (type === 'text/html') {
        if (q > bestHtmlQ)
          bestHtmlQ = q
      }
    }

    if (bestJsonQ > 0 && bestJsonQ >= bestHtmlQ)
      return true
    if (bestHtmlQ > 0 && bestHtmlQ > bestJsonQ)
      return false
  }

  const xRequestedWith = (request.headers.get('x-requested-with') || '').toLowerCase()
  if (xRequestedWith === 'xmlhttprequest') {
    return true
  }

  const contentType = (request.headers.get('content-type') || '').toLowerCase()
  if (contentType.includes('application/json')) {
    return true
  }

  try {
    const pathname = new URL(request.url).pathname
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      return true
    }
  }
  catch {
    // Ignore malformed URLs and fall back to HTML redirect.
  }

  return false
}

/** Only a GET can be returned to: repeating anything else would need its body. */
function withReturn(redirectTo: string, request: Request): string {
  if (request.method !== 'GET' || !redirectTo.startsWith('/') || /[?&]redirect=/.test(redirectTo))
    return redirectTo

  try {
    const { pathname, search } = new URL(request.url)
    return `${redirectTo}${redirectTo.includes('?') ? '&' : '?'}redirect=${encodeURIComponent(pathname + search)}`
  }
  catch {
    return redirectTo
  }
}

async function resolveDefaultConfirmationKey(request: Request): Promise<string | number | null> {
  const user = await authenticatedUser(request)
  if (user?.id !== undefined && user.id !== null) {
    return passwordConfirmationKey(request, user.id)
  }

  const sessionCookie = authCookieToken(request, { name: 'session_id' })
  if (sessionCookie) {
    return sessionCookie
  }

  try {
    const authUserId = await Auth.id()
    if (authUserId !== undefined) {
      return passwordConfirmationKey(request, authUserId)
    }
  }
  catch {
    // No active request auth context or DB unavailable.
  }

  return null
}

/**
 * Middleware enforcing recent password confirmation (Laravel `password.confirm` parity).
 *
 * Returns `423 Locked` with `{ message: 'Password confirmation required.' }` for
 * API/JSON requests, or a `302` redirect to `redirectTo` (default `/confirm-password`)
 * for HTML requests when confirmation is missing or expired. A page that was
 * asked for is named in `?redirect=`, for the confirmation page to go back to.
 */
export function createPasswordConfirmMiddleware(
  options: PasswordConfirmMiddlewareOptions = {},
): PasswordConfirmMiddleware {
  const timeoutSeconds = options.timeoutSeconds
  const redirectTo = options.redirectTo ?? '/confirm-password'

  return async (request, next) => {
    const key = options.resolveKey
      ? await options.resolveKey(request)
      : await resolveDefaultConfirmationKey(request)

    if (key !== null && key !== undefined && String(key).trim() !== '') {
      const confirmed = await hasConfirmedPassword(key, timeoutSeconds, {
        store: options.store,
        now: options.now,
      })

      if (confirmed) {
        return await next(request)
      }
    }

    if (expectsJsonResponse(request)) {
      return Response.json(
        { message: 'Password confirmation required.' },
        {
          status: 423,
          headers: {
            'Cache-Control': 'no-store',
          },
        },
      )
    }

    return new Response(null, {
      status: 302,
      headers: {
        'Location': withReturn(redirectTo, request),
        'Cache-Control': 'no-store',
      },
    })
  }
}
