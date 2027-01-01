import type { PushResult } from '@stacksjs/types'
import { createHash, createPrivateKey, sign } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import http2, { constants } from 'node:http2'
import process from 'node:process'
import { appServices, present } from '../app-config'

/** A collapse key as APNs takes it: at most 64 bytes, past which it refuses the push. A longer one goes as its digest. */
export function apnsCollapseId(key: string): string {
  return Buffer.byteLength(key) <= 64 ? key : createHash('sha256').update(key).digest('hex')
}

export interface APNSConfig {
  teamId?: string
  keyId?: string
  privateKey?: string
  topic?: string
  sandbox?: boolean
}

export type APNSInterruptionLevel = 'passive' | 'active' | 'time-sensitive' | 'critical'
export type APNSPushType = 'alert' | 'background'

export interface APNSMessage {
  title?: string
  body?: string
  data?: Readonly<Record<string, unknown>>
  badge?: number
  // eslint-disable-next-line ts/ban-types -- `(string & {})` preserves `'default'` autocomplete
  sound?: 'default' | (string & {}) | null
  priority?: 'high' | 'normal' | 'default'
  collapseId?: string
  /** Silent background wake (`aps['content-available'] = 1`). */
  contentAvailable?: boolean
  /** Allow Notification Service Extension to modify content (`aps['mutable-content'] = 1`). */
  mutableContent?: boolean
  /** iOS 15+ interruption level (`aps['interruption-level']`). */
  interruptionLevel?: APNSInterruptionLevel
  /** Group related notifications (`aps['thread-id']`). */
  threadId?: string
  /** Notification action category identifier (`aps.category`). */
  category?: string
  /** Expiration Unix timestamp in seconds (or Date). `0` means discard immediately if undeliverable. */
  expiration?: number | Date
  /** Explicit APNs push type header (`'alert'` or `'background'`). */
  pushType?: APNSPushType
}

let configured: APNSConfig = {}
/**
 * Provider tokens by signing identity. One server can send for several apps
 * (each with its own team, key or topic), and Apple refuses a key whose token
 * is renewed more than about every 20 minutes, so each identity keeps its own
 * token for its hour rather than taking turns with one slot.
 */
const cached = new Map<string, { token: string, issuedAt: number }>()

// =============================================================================
// Persistent HTTP/2 Session Pool (keyed by host:port)
// =============================================================================

interface PooledApnsSession {
  key: string
  authority: string
  session: http2.ClientHttp2Session
  lastUsedAt: number
  activeStreams: number
  idleTimer?: ReturnType<typeof setTimeout>
}

const sessionPool = new Map<string, PooledApnsSession>()
let poolIdleTtlMs = 60_000

export function configureApnsPool(options: { idleTtlMs?: number }): void {
  if (options.idleTtlMs !== undefined && Number.isFinite(options.idleTtlMs) && options.idleTtlMs >= 0)
    poolIdleTtlMs = options.idleTtlMs
}

export function apnsPoolSize(): number {
  return sessionPool.size
}

function evictPooledSession(key: string, target?: http2.ClientHttp2Session): void {
  const entry = sessionPool.get(key)
  if (!entry)
    return
  if (target && entry.session !== target)
    return

  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer)
    entry.idleTimer = undefined
  }

  sessionPool.delete(key)
  if (!entry.session.destroyed)
    entry.session.destroy()
}

function scheduleIdleEviction(entry: PooledApnsSession): void {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer)
    entry.idleTimer = undefined
  }

  if (entry.activeStreams > 0 || poolIdleTtlMs <= 0)
    return
  if (sessionPool.get(entry.key) !== entry || entry.session.destroyed || entry.session.closed)
    return

  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = undefined
    if (entry.activeStreams === 0)
      evictPooledSession(entry.key, entry.session)
  }, poolIdleTtlMs)

  if (typeof entry.idleTimer === 'object' && entry.idleTimer && 'unref' in entry.idleTimer)
    (entry.idleTimer as { unref: () => void }).unref()
}

function authorityKey(authority: string): string {
  const url = new URL(authority)
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  return `${url.hostname}:${port}`
}

function acquireApnsSession(authority: string): PooledApnsSession {
  const key = authorityKey(authority)
  const existing = sessionPool.get(key)

  if (existing && !existing.session.destroyed && !existing.session.closed) {
    if (existing.idleTimer) {
      clearTimeout(existing.idleTimer)
      existing.idleTimer = undefined
    }

    existing.activeStreams++
    existing.lastUsedAt = Date.now()
    return existing
  }

  if (existing)
    evictPooledSession(key, existing.session)

  const session = http2.connect(authority)
  const entry: PooledApnsSession = {
    key,
    authority,
    session,
    lastUsedAt: Date.now(),
    activeStreams: 1,
  }
  sessionPool.set(key, entry)

  const drop = () => {
    evictPooledSession(key, session)
  }
  session.on('error', drop)
  session.on('goaway', drop)
  session.on('close', drop)

  return entry
}

function releaseApnsSession(entry: PooledApnsSession): void {
  entry.activeStreams = Math.max(0, entry.activeStreams - 1)
  entry.lastUsedAt = Date.now()
  if (entry.activeStreams === 0)
    scheduleIdleEviction(entry)
}

/**
 * Gracefully close and destroy all pooled APNs HTTP/2 sessions.
 */
export async function closeApnsPool(): Promise<void> {
  const entries = [...sessionPool.values()]
  sessionPool.clear()
  await Promise.all(entries.map(entry => new Promise<void>((resolve) => {
    if (entry.idleTimer)
      clearTimeout(entry.idleTimer)

    if (entry.session.destroyed) {
      resolve()
      return
    }

    let done = false
    const finish = () => {
      if (done)
        return

      done = true
      resolve()
    }
    const timer = setTimeout(() => {
      if (!entry.session.destroyed)
        entry.session.destroy()
      finish()
    }, 500)
    if (typeof timer === 'object' && timer && 'unref' in timer)
      (timer as { unref: () => void }).unref()
    entry.session.once('close', () => {
      clearTimeout(timer)
      finish()
    })

    try {
      entry.session.close(() => {
        clearTimeout(timer)
        if (!entry.session.destroyed)
          entry.session.destroy()
        finish()
      })
    }
    catch {
      clearTimeout(timer)
      entry.session.destroy()
      finish()
    }
  })))
}

export function configure(options: APNSConfig): void {
  configured = { ...options }
  cached.clear()
}

export function resetConfiguration(): void {
  configured = {}
  cached.clear()
  for (const key of [...sessionPool.keys()])
    evictPooledSession(key)
}

export function buildProviderToken(teamId: string, keyId: string, privateKey: string, now: number = Math.floor(Date.now() / 1000)): string {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: keyId })).toString('base64url')
  const claims = Buffer.from(JSON.stringify({ iss: teamId, iat: now })).toString('base64url')
  const unsigned = `${header}.${claims}`
  const key = createPrivateKey(privateKey.replace(/\\n/g, '\n'))
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1')
    throw new Error('APNs requires an ES256 P-256 signing key')

  return `${unsigned}.${sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}

export function resolvePushType(message: APNSMessage): APNSPushType {
  if (message.pushType)
    return message.pushType
  if (message.contentAvailable && !message.title && !message.body)
    return 'background'

  return 'alert'
}

export function buildPayload(message: APNSMessage): string {
  const pushType = resolvePushType(message)
  const aps: Record<string, unknown> = {}

  if (pushType === 'background') {
    aps['content-available'] = 1
  }
  else {
    aps.alert = { title: message.title ?? '', body: message.body ?? '' }
    if (message.sound !== null)
      aps.sound = message.sound ?? 'default'
    if (message.badge !== undefined)
      aps.badge = message.badge
    if (message.contentAvailable)
      aps['content-available'] = 1
    if (message.mutableContent)
      aps['mutable-content'] = 1
    if (message.interruptionLevel)
      aps['interruption-level'] = message.interruptionLevel
    if (message.threadId)
      aps['thread-id'] = message.threadId
    if (message.category)
      aps.category = message.category
  }

  const payload = JSON.stringify({ ...message.data, aps })
  if (Buffer.byteLength(payload) > 4096)
    throw new Error('APNs notification exceeds 4096 bytes')

  return payload
}

/**
 * A Live Activity update, as ActivityKit takes it from a server.
 *
 * `contentState` is the activity's whole state, never a patch: ActivityKit
 * decodes it into the app's own `ContentState` and discards a push whose
 * state does not decode, so every required field has to be there each time.
 * This package sends whatever state it is given and knows nothing of its
 * shape; `craftActivityState` builds the one Craft's activities decode.
 */
export interface APNSLiveActivityUpdate<State extends object = Record<string, unknown>> {
  /** `update` changes what the activity shows; `end` finishes it. */
  event: 'update' | 'end'
  contentState: State
  /** When this state was true. Apple shows the newest timestamp, so a late push cannot undo a later one. Default: now. */
  timestamp?: Date | number
  /** When the state stops being current and the activity marks itself stale. */
  staleDate?: Date | number
  /** With `end`: when the ended activity leaves the Lock Screen. Unset, Apple keeps it for up to four hours. */
  dismissalDate?: Date | number
  /** Light the screen and expand the island for this update. Apple budgets these: keep them for the moments that matter. */
  alert?: { title?: string, body: string, sound?: string }
  /**
   * `high` (the default) is delivered at once and counts against the app's
   * Live Activity budget. `normal` is free and may wait for the phone to wake.
   */
  priority?: 'high' | 'normal'
  /** Which activity leads the Dynamic Island when an app has several. */
  relevanceScore?: number
}

/** A date for the APNs envelope, which counts in whole seconds. A number is already seconds. */
function seconds(value: Date | number): number {
  const at = value instanceof Date ? value.valueOf() / 1000 : value
  if (!Number.isFinite(at))
    throw new Error('A Live Activity date must be a valid Date or a number of seconds')

  return Math.floor(at)
}

export function buildLiveActivityPayload(update: APNSLiveActivityUpdate, now: number = Math.floor(Date.now() / 1000)): string {
  if (update.event !== 'update' && update.event !== 'end')
    throw new Error('A Live Activity push is an update or an end')
  if (!update.contentState || typeof update.contentState !== 'object' || Array.isArray(update.contentState))
    throw new Error('A Live Activity push carries the activity\'s whole content state')

  const payload = JSON.stringify({
    aps: {
      timestamp: update.timestamp === undefined ? now : seconds(update.timestamp),
      event: update.event,
      'content-state': update.contentState,
      ...(update.staleDate !== undefined ? { 'stale-date': seconds(update.staleDate) } : {}),
      ...(update.dismissalDate !== undefined ? { 'dismissal-date': seconds(update.dismissalDate) } : {}),
      ...(update.relevanceScore !== undefined ? { 'relevance-score': update.relevanceScore } : {}),
      ...(update.alert ? { alert: { title: update.alert.title ?? '', body: update.alert.body }, ...(update.alert.sound ? { sound: update.alert.sound } : {}) } : {}),
    },
  })
  if (Buffer.byteLength(payload) > 4096)
    throw new Error('APNs Live Activity update exceeds 4096 bytes')

  return payload
}

/**
 * The state of a Craft Live Activity (`craft-native`), which is what a Stacks
 * mobile app's activities decode. Times inside it are epoch milliseconds.
 */
export interface CraftActivityState {
  /** The headline. */
  status: string
  detail?: string
  /** What to show once the stale date has passed without a fresh state. */
  staleStatus?: string
  distanceMeters?: number
  durationSeconds?: number
  progress?: number
  showsDistance?: boolean
  sessionStartedAt?: number
  timerStartedAt?: number
  timerEndsAt?: number
  paused?: boolean
  remainingSeconds?: number
  heartRate?: number
  /** Staged progress: `steps` segments, filled up to `step` (1-based), the current one by `stepProgress`. */
  steps?: number
  step?: number
  stepProgress?: number
  /** The compact island's trailing text, such as "49-76 min". */
  trailingText?: string
  /** At most two, each a link into the app. */
  actions?: Array<{ label: string, deepLink: string }>
  /** A few words before `detail` in a tint of their own, such as "On-time" (craft-native 0.0.555). */
  detailAccent?: string
  /** `positive` (default, green) or `warning` (orange), for `detailAccent`. */
  detailAccentTone?: 'positive' | 'warning'
  /** A row of stars in place of the segments, inviting a rating: `max` 1 to 5, `value` of them filled. */
  rating?: { max: number, value?: number }
}

/**
 * A complete Craft content state from the fields an app has.
 */
export function craftActivityState(state: CraftActivityState): Record<string, unknown> {
  if (typeof state?.status !== 'string' || !state.status.trim())
    throw new Error('A Craft Live Activity state needs a status')

  const complete: Record<string, unknown> = {
    distanceMeters: 0,
    durationSeconds: 0,
    progress: 0,
    ...(state.distanceMeters === undefined ? { showsDistance: false } : {}),
  }

  for (const [key, value] of Object.entries(state)) {
    if (value !== undefined && value !== null)
      complete[key] = value
  }

  if (Array.isArray(complete.actions))
    complete.actions = (complete.actions as CraftActivityState['actions'])!.slice(0, 2)
  return complete
}

export interface APNSDeliveryResult { success: boolean, status: number, reason?: string, messageId?: string }
type Delivery = APNSDeliveryResult
/** What one try says about the connection, for deciding whether to try again. */
type Attempt = Delivery & { transportRetryable?: boolean, sessionBroken?: boolean }

const MAX_APNS_CONCURRENT_STREAMS = 50
const MAX_CACHED_PROVIDER_TOKENS = 256
const MAX_APNS_RESPONSE_BODY_BYTES = 64 * 1024

function resolveProviderToken(
  teamId: string,
  keyId: string,
  privateKey: string,
  expiredToken?: string,
): { identity: string, token: string } {
  const now = Math.floor(Date.now() / 1000)
  const keyDigest = createHash('sha256').update(privateKey).digest('hex')
  const identity = `${teamId}:${keyId}:${keyDigest}`
  let entry = cached.get(identity)
  // Coalesce concurrent ExpiredProviderToken refreshes: only mint a new JWT if
  // the cached entry is missing, expired, or still equals the exact token that
  // failed. If another concurrent stream already refreshed it, reuse that token.
  if (expiredToken !== undefined && entry?.token === expiredToken) {
    cached.delete(identity)
    entry = undefined
  }
  if (!entry || now - entry.issuedAt >= 3000 || now < entry.issuedAt) {
    for (const [k, v] of cached) {
      if (now - v.issuedAt >= 3000 || now < v.issuedAt)
        cached.delete(k)
    }

    if (cached.size >= MAX_CACHED_PROVIDER_TOKENS) {
      const oldest = cached.keys().next().value
      if (oldest !== undefined)
        cached.delete(oldest)
    }

    entry = { token: buildProviderToken(teamId, keyId, privateKey, now), issuedAt: now }
    cached.set(identity, entry)
  }
  return { identity, token: entry.token }
}

function sendOnSession(
  session: http2.ClientHttp2Session,
  deviceToken: string,
  token: string,
  payload: string,
  headers: Record<string, string>,
): Promise<Attempt> {
  return new Promise((resolve) => {
    let settled = false
    let deadline: ReturnType<typeof setTimeout> | undefined
    const finish = (delivery: Attempt) => {
      if (settled)
        return

      settled = true
      if (deadline)
        clearTimeout(deadline)
      resolve(delivery)
    }

    if (session.destroyed || session.closed) {
      finish({ success: false, status: 0, reason: 'TransportClosed', transportRetryable: true, sessionBroken: true })
      return
    }

    let stream: http2.ClientHttp2Stream

    try {
      stream = session.request({
        ':method': 'POST',
        ':path': `/3/device/${deviceToken}`,
        'authorization': `bearer ${token}`,
        'content-type': 'application/json',
        ...headers,
      })
    }
    catch {
      finish({ success: false, status: 0, reason: 'TransportError', transportRetryable: true, sessionBroken: session.destroyed || session.closed })
      return
    }

    let status = 0
    let body = ''
    let bodyBytes = 0
    let messageId: string | undefined
    stream.setEncoding('utf8')
    deadline = setTimeout(() => {
      stream.close(constants.NGHTTP2_CANCEL)
      finish({ success: false, status: 0, reason: 'Timeout' })
    }, 15_000)
    if (typeof deadline === 'object' && deadline && 'unref' in deadline)
      (deadline as { unref: () => void }).unref()
    stream.on('close', () => {
      // APNs returns HTTP 200 with an empty body; if `close` fires before `end`
      // after status 200 was received, treat it as delivered rather than re-sending.
      if (status === 200 && body.length === 0) {
        finish({ success: true, status: 200, messageId })
        return
      }
      finish({
        success: false,
        status,
        reason: 'TransportClosed',
        transportRetryable: status === 0,
        sessionBroken: session.destroyed || session.closed,
      })
    })
    stream.on('response', (resHeaders) => {
      status = Number(resHeaders[':status'])
      messageId = String(resHeaders['apns-id'] ?? '') || undefined
    })
    stream.on('data', (chunk: string) => {
      if (bodyBytes >= MAX_APNS_RESPONSE_BODY_BYTES)
        return

      const chunkBuf = Buffer.from(chunk, 'utf8')
      const remaining = MAX_APNS_RESPONSE_BODY_BYTES - bodyBytes

      if (chunkBuf.byteLength <= remaining) {
        body += chunk
        bodyBytes += chunkBuf.byteLength
      }
      else {
        body += chunkBuf.subarray(0, remaining).toString('utf8')
        bodyBytes = MAX_APNS_RESPONSE_BODY_BYTES
      }
    })
    stream.on('error', () => finish({
      success: false,
      status,
      reason: 'TransportError',
      transportRetryable: status === 0,
      sessionBroken: session.destroyed || session.closed,
    }))
    stream.on('end', () => {
      let reason: string | undefined

      try {
        reason = JSON.parse(body).reason
      }
      catch { /* successful responses have no body */ }
      finish({ success: status === 200, status, reason, messageId })
    })
    stream.end(payload)
  })
}

/** Pooled persistent HTTP/2 delivery with bounded concurrent streams and automatic GOAWAY/JWT recovery. */
async function deliver(
  tokens: string[],
  payload: string,
  headers: Record<string, string>,
  credentials: Required<Pick<APNSConfig, 'teamId' | 'keyId' | 'privateKey'>> & { sandbox?: boolean },
): Promise<Delivery[]> {
  const { teamId, keyId, privateKey } = credentials
  // Validate signing key eagerly before launching workers
  resolveProviderToken(teamId, keyId, privateKey)
  const authority = credentials.sandbox ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com'

  const sendWithToken = async (deviceToken: string, token: string): Promise<Delivery> => {
    const pooled = acquireApnsSession(authority)
    let first: Attempt

    try {
      first = await sendOnSession(pooled.session, deviceToken, token, payload, headers)
    }
    finally {
      releaseApnsSession(pooled)
    }

    if (first.transportRetryable) {
      // Only destroy the shared HTTP/2 session on session-level failure; a
      // single-stream RST_STREAM must not tear down up to 49 concurrent pushes.
      if (first.sessionBroken || pooled.session.destroyed || pooled.session.closed) {
        evictPooledSession(pooled.key, pooled.session)
      }
      const fresh = acquireApnsSession(authority)

      try {
        const retry = await sendOnSession(fresh.session, deviceToken, token, payload, headers)
        return { success: retry.success, status: retry.status, reason: retry.reason, messageId: retry.messageId }
      }
      finally {
        releaseApnsSession(fresh)
      }
    }

    return { success: first.success, status: first.status, reason: first.reason, messageId: first.messageId }
  }

  const sendOne = async (deviceToken: string): Promise<Delivery> => {
    // Resolve/refresh provider JWT per worker iteration so long batches never
    // send an expired token, and coalesce concurrent 403 ExpiredProviderToken refreshes.
    const { token } = resolveProviderToken(teamId, keyId, privateKey)
    const outcome = await sendWithToken(deviceToken, token)

    if (outcome.status === 403 && outcome.reason === 'ExpiredProviderToken') {
      const refreshed = resolveProviderToken(teamId, keyId, privateKey, token)
      return await sendWithToken(deviceToken, refreshed.token)
    }

    return outcome
  }

  const results: Delivery[] = Array.from({ length: tokens.length })
  let cursor = 0
  const workers = Array.from({ length: Math.min(MAX_APNS_CONCURRENT_STREAMS, tokens.length) }, async () => {
    while (true) {
      const index = cursor++
      if (index >= tokens.length)
        break

      results[index] = await sendOne(tokens[index]!)
    }
  })
  await Promise.all(workers)
  return results
}

const MAX_CACHED_KEY_FILES = 64
const keyFileCache = new Map<string, { mtimeMs: number, content: string | undefined }>()

function readKeyFile(path: string | undefined): string | undefined {
  const resolved = present(path)
  if (!resolved || !existsSync(resolved))
    return undefined

  try {
    const stat = statSync(resolved)
    const cachedEntry = keyFileCache.get(resolved)
    if (cachedEntry && cachedEntry.mtimeMs === stat.mtimeMs)
      return cachedEntry.content

    const content = present(readFileSync(resolved, 'utf8'))
    keyFileCache.delete(resolved)
    keyFileCache.set(resolved, { mtimeMs: stat.mtimeMs, content })

    while (keyFileCache.size > MAX_CACHED_KEY_FILES) {
      const oldest = keyFileCache.keys().next().value
      if (oldest === undefined) break

      keyFileCache.delete(oldest)
    }

    return content
  }
  catch {
    return undefined
  }
}

function parseOptionalBoolean(value: string | undefined): boolean | undefined {
  const normalized = present(value)?.toLowerCase()
  if (normalized === 'true' || normalized === '1')
    return true
  if (normalized === 'false' || normalized === '0')
    return false

  return undefined
}

/**
 * The signing identity and topic for one send: explicit override, then `configure()`,
 * then `config/services.ts`, then `APNS_*` environment variables (checking
 * `APNS_PRIVATE_KEY` with fallback to `APNS_KEY` and `APNS_KEY_PATH`).
 */
export async function resolveConfig(credentials: APNSConfig = {}): Promise<APNSConfig> {
  let service: { teamId?: string, keyId?: string, privateKey?: string, topic?: string, sandbox?: boolean } | undefined

  try {
    service = (await appServices()).apns
  }
  catch {
    // config/services unavailable in standalone scripts/tests
  }

  return {
    teamId: present(credentials.teamId) ?? present(configured.teamId) ?? present(service?.teamId) ?? present(process.env.APNS_TEAM_ID),
    keyId: present(credentials.keyId) ?? present(configured.keyId) ?? present(service?.keyId) ?? present(process.env.APNS_KEY_ID),
    privateKey: present(credentials.privateKey)
      ?? present(configured.privateKey)
      ?? present(service?.privateKey)
      ?? present(process.env.APNS_PRIVATE_KEY)
      ?? present(process.env.APNS_KEY)
      ?? readKeyFile(process.env.APNS_KEY_PATH),
    topic: present(credentials.topic) ?? present(configured.topic) ?? present(service?.topic) ?? present(process.env.APNS_TOPIC) ?? present(process.env.APNS_BUNDLE_ID),
    sandbox: credentials.sandbox ?? configured.sandbox ?? parseOptionalBoolean(process.env.APNS_SANDBOX) ?? service?.sandbox,
  }
}

/** Whether APNs has all required credentials (`teamId`, `keyId`, `privateKey`, `topic`). */
export async function isConfigured(credentials: APNSConfig = {}): Promise<boolean> {
  const resolved = await resolveConfig(credentials)
  return Boolean(resolved.teamId && resolved.keyId && resolved.privateKey && resolved.topic)
}

/**
 * Whole bytes of hex, and no fixed length: Apple says not to hardcode one. A
 * phone's token is 32 bytes today, an Apple silicon simulator's is 80.
 */
function isDeviceToken(token: unknown): token is string {
  return typeof token === 'string' && token.length % 2 === 0 && /^[a-f\d]{64,512}$/i.test(token)
}

/**
 * Apple device tokens come from the native bridge, independently of Firebase.
 */
export async function send(to: string | string[], message: APNSMessage, credentials: APNSConfig = {}): Promise<PushResult<{ results: APNSDeliveryResult[] }>> {
  const tokens = Array.isArray(to) ? to : [to]
  const isValid = isDeviceToken
  const validIndices: number[] = []
  const validTokens: string[] = []
  tokens.forEach((token, i) => {
    if (isValid(token)) {
      validIndices.push(i)
      validTokens.push(token)
    }
  })
  // Nothing Apple could deliver to. Answer per token as Apple would, so a
  // caller that retires dead registrations retires these instead of retrying.
  if (!validTokens.length)
    return { success: false, provider: 'apns', message: 'A valid Apple device token is required', data: { results: tokens.map(() => ({ success: false, status: 400, reason: 'BadDeviceToken' })) } }

  const { teamId, keyId, privateKey, topic, sandbox } = await resolveConfig(credentials)
  if (!teamId || !keyId || !privateKey || !topic)
    return { success: false, provider: 'apns', message: 'APNs requires teamId, keyId, privateKey and topic' }

  try {
    const payload = buildPayload(message)
    const pushType = resolvePushType(message)
    const priority = pushType === 'background'
      ? '5'
      : (message.priority === 'normal' ? '5' : '10')
    const headers: Record<string, string> = {
      'apns-topic': topic,
      'apns-push-type': pushType,
      'apns-priority': priority,
      ...(message.collapseId ? { 'apns-collapse-id': apnsCollapseId(message.collapseId) } : {}),
    }

    if (message.expiration !== undefined) {
      const exp = message.expiration instanceof Date
        ? Math.floor(message.expiration.getTime() / 1000)
        : Math.floor(message.expiration)
      if (!Number.isFinite(exp) || exp < 0)
        throw new RangeError('APNs expiration must be a non-negative Unix timestamp or Date')

      headers['apns-expiration'] = String(exp)
    }

    const delivered = await deliver(validTokens, payload, headers, { teamId, keyId, privateKey, sandbox })
    const results: Delivery[] = tokens.map(() => ({ success: false, status: 400, reason: 'BadDeviceToken' }))
    validIndices.forEach((idx, i) => { results[idx] = delivered[i]! })
    const accepted = results.filter(result => result.success).length
    return {
      success: accepted === tokens.length,
      provider: 'apns',
      message: `Apple accepted ${accepted}/${tokens.length} notifications`,
      messageId: results.find(r => r.messageId)?.messageId,
      data: { results },
    }
  }
  catch (error) {
    return { success: false, provider: 'apns', message: error instanceof Error ? error.message : 'APNs delivery failed' }
  }
}

const LIVE_ACTIVITY_TOPIC = '.push-type.liveactivity'

/**
 * Update or end Live Activities through APNs, while their app is suspended.
 */
export async function sendLiveActivity(to: string | string[], update: APNSLiveActivityUpdate, credentials: APNSConfig = {}): Promise<PushResult<{ results: APNSDeliveryResult[] }>> {
  const tokens = Array.isArray(to) ? to : [to]
  const isValid = isDeviceToken
  const validIndices: number[] = []
  const validTokens: string[] = []
  tokens.forEach((token, i) => {
    if (isValid(token)) {
      validIndices.push(i)
      validTokens.push(token)
    }
  })
  if (!validTokens.length) {
    return {
      success: false,
      provider: 'apns',
      message: 'A valid Live Activity push token is required',
      data: { results: tokens.map(() => ({ success: false, status: 400, reason: 'BadDeviceToken' })) },
    }
  }

  const { teamId, keyId, privateKey, topic, sandbox } = await resolveConfig(credentials)
  if (!teamId || !keyId || !privateKey || !topic)
    return { success: false, provider: 'apns', message: 'APNs requires teamId, keyId, privateKey and topic' }

  try {
    const payload = buildLiveActivityPayload(update)
    const delivered = await deliver(validTokens, payload, {
      'apns-topic': topic.endsWith(LIVE_ACTIVITY_TOPIC) ? topic : `${topic}${LIVE_ACTIVITY_TOPIC}`,
      'apns-push-type': 'liveactivity',
      'apns-priority': update.priority === 'normal' ? '5' : '10',
    }, { teamId, keyId, privateKey, sandbox })
    const results: Delivery[] = tokens.map(() => ({ success: false, status: 400, reason: 'BadDeviceToken' }))
    validIndices.forEach((idx, i) => { results[idx] = delivered[i]! })
    const accepted = results.filter(result => result.success).length
    return {
      success: accepted === tokens.length,
      provider: 'apns',
      message: `Apple accepted ${accepted}/${tokens.length} Live Activity updates`,
      messageId: results.find(r => r.messageId)?.messageId,
      data: { results },
    }
  }
  catch (error) {
    return { success: false, provider: 'apns', message: error instanceof Error ? error.message : 'APNs delivery failed' }
  }
}

/** Whether Apple's answer for one token means the activity (or device) is gone for good. */
export function isUnregistered(result: { status: number, reason?: string }): boolean {
  return result.status === 410 || result.reason === 'Unregistered' || result.reason === 'BadDeviceToken' || result.reason === 'ExpiredToken'
}
