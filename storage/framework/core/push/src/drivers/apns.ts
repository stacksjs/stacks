import type { PushResult } from '@stacksjs/types'
import { createHash, createPrivateKey, sign } from 'node:crypto'
import http2, { constants } from 'node:http2'
import { appServices, present } from '../app-config'

export interface APNSConfig {
  teamId?: string
  keyId?: string
  privateKey?: string
  topic?: string
  sandbox?: boolean
}
export interface APNSMessage {
  title?: string
  body: string
  data?: Record<string, unknown>
  badge?: number
  sound?: 'default' | null
  priority?: 'high' | 'normal' | 'default'
  collapseId?: string
}
let configured: APNSConfig = {}
/**
 * Provider tokens by signing identity. One server can send for several apps
 * (each with its own team, key or topic), and Apple refuses a key whose token
 * is renewed more than about every 20 minutes, so each identity keeps its own
 * token for its hour rather than taking turns with one slot.
 */
const cached = new Map<string, { token: string, issuedAt: number }>()
export function configure(options: APNSConfig): void { configured = { ...options }; cached.clear() }
export function resetConfiguration(): void { configured = {}; cached.clear() }

export function buildProviderToken(teamId: string, keyId: string, privateKey: string, now = Math.floor(Date.now() / 1000)): string {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: keyId })).toString('base64url')
  const claims = Buffer.from(JSON.stringify({ iss: teamId, iat: now })).toString('base64url')
  const unsigned = `${header}.${claims}`
  const key = createPrivateKey(privateKey.replace(/\\n/g, '\n'))
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('APNs requires an ES256 P-256 signing key')
  return `${unsigned}.${sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}

export function buildPayload(message: APNSMessage): string {
  const payload = JSON.stringify({ ...message.data, aps: {
    alert: { title: message.title ?? '', body: message.body },
    ...(message.sound !== null ? { sound: message.sound ?? 'default' } : {}),
    ...(message.badge !== undefined ? { badge: message.badge } : {}),
  } })
  if (Buffer.byteLength(payload) > 4096) throw new Error('APNs notification exceeds 4096 bytes')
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
  if (!Number.isFinite(at)) throw new Error('A Live Activity date must be a valid Date or a number of seconds')
  return Math.floor(at)
}

export function buildLiveActivityPayload(update: APNSLiveActivityUpdate, now = Math.floor(Date.now() / 1000)): string {
  if (update.event !== 'update' && update.event !== 'end') throw new Error('A Live Activity push is an update or an end')
  if (!update.contentState || typeof update.contentState !== 'object' || Array.isArray(update.contentState)) throw new Error('A Live Activity push carries the activity\'s whole content state')
  const payload = JSON.stringify({ aps: {
    timestamp: update.timestamp === undefined ? now : seconds(update.timestamp),
    event: update.event,
    'content-state': update.contentState,
    ...(update.staleDate !== undefined ? { 'stale-date': seconds(update.staleDate) } : {}),
    ...(update.dismissalDate !== undefined ? { 'dismissal-date': seconds(update.dismissalDate) } : {}),
    ...(update.relevanceScore !== undefined ? { 'relevance-score': update.relevanceScore } : {}),
    ...(update.alert ? { alert: { title: update.alert.title ?? '', body: update.alert.body }, ...(update.alert.sound ? { sound: update.alert.sound } : {}) } : {}),
  } })
  if (Buffer.byteLength(payload) > 4096) throw new Error('APNs Live Activity update exceeds 4096 bytes')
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
 *
 * Craft's `ContentState` requires `status`, `distanceMeters`,
 * `durationSeconds` and `progress`, and a push missing one is dropped by the
 * phone without a word. An order or a booking has no distance or duration, so
 * they are filled in as zero and the distance is hidden. `null` and
 * `undefined` are left out: an absent optional field decodes as unset, and a
 * `null` for a non-optional one does not decode at all.
 */
export function craftActivityState(state: CraftActivityState): Record<string, unknown> {
  if (typeof state?.status !== 'string' || !state.status.trim()) throw new Error('A Craft Live Activity state needs a status')
  const complete: Record<string, unknown> = {
    distanceMeters: 0,
    durationSeconds: 0,
    progress: 0,
    ...(state.distanceMeters === undefined ? { showsDistance: false } : {}),
  }
  for (const [key, value] of Object.entries(state)) {
    if (value !== undefined && value !== null) complete[key] = value
  }
  if (Array.isArray(complete.actions)) complete.actions = (complete.actions as CraftActivityState['actions'])!.slice(0, 2)
  return complete
}

interface Delivery { success: boolean, status: number, reason?: string, messageId?: string }

const MAX_APNS_CONCURRENT_STREAMS = 50
const MAX_CACHED_PROVIDER_TOKENS = 256

/** One HTTP/2 session, bounded concurrent streams per session, each answered on its own. */
async function deliver(tokens: string[], payload: string, headers: Record<string, string>, credentials: Required<Pick<APNSConfig, 'teamId' | 'keyId' | 'privateKey'>> & { sandbox?: boolean }): Promise<Delivery[]> {
  const { teamId, keyId, privateKey } = credentials
  const now = Math.floor(Date.now() / 1000)
  const keyDigest = createHash('sha256').update(privateKey).digest('hex')
  const identity = `${teamId}:${keyId}:${keyDigest}`
  let entry = cached.get(identity)
  if (!entry || now - entry.issuedAt >= 3000 || now < entry.issuedAt) {
    // Evict expired entries and bound cache size before inserting.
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
  const token = entry.token
  const session = http2.connect(credentials.sandbox ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com')
  session.on('error', () => {})
  const sendOne = (deviceToken: string) => new Promise<Delivery>((resolve) => {
    let settled = false
    let deadline: ReturnType<typeof setTimeout> | undefined
    const finish = (delivery: Delivery) => {
      if (settled)
        return
      settled = true
      if (deadline)
        clearTimeout(deadline)
      resolve(delivery)
    }
    let stream: http2.ClientHttp2Stream
    try {
      stream = session.request({ ':method': 'POST', ':path': `/3/device/${deviceToken}`, authorization: `bearer ${token}`, 'content-type': 'application/json', ...headers })
    }
    catch {
      finish({ success: false, status: 0, reason: 'TransportError' })
      return
    }
    let status = 0, body = '', messageId: string | undefined
    stream.setEncoding('utf8')
    deadline = setTimeout(() => { stream.close(constants.NGHTTP2_CANCEL); finish({ success: false, status: 0, reason: 'Timeout' }) }, 15000)
    stream.on('close', () => finish({ success: false, status, reason: 'TransportClosed' }))
    stream.on('response', headers => { status = Number(headers[':status']); messageId = String(headers['apns-id'] ?? '') || undefined })
    stream.on('data', chunk => { body += chunk })
    stream.on('error', () => finish({ success: false, status, reason: 'TransportError' }))
    stream.on('end', () => {
      let reason: string | undefined
      try { reason = JSON.parse(body).reason } catch { /* successful responses have no body */ }
      finish({ success: status === 200, status, reason, messageId })
    })
    stream.end(payload)
  })
  try {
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
  finally { session.destroy() }
}

/** The signing identity and topic for one send: its own, then `configure()`, then `config/services.ts`. */
async function resolveCredentials(credentials: APNSConfig): Promise<{ teamId?: string, keyId?: string, privateKey?: string, topic?: string, sandbox?: boolean }> {
  const service = (await appServices()).apns
  return {
    teamId: present(credentials.teamId) ?? present(configured.teamId) ?? present(service?.teamId),
    keyId: present(credentials.keyId) ?? present(configured.keyId) ?? present(service?.keyId),
    privateKey: present(credentials.privateKey) ?? present(configured.privateKey) ?? present(service?.privateKey),
    topic: present(credentials.topic) ?? present(configured.topic) ?? present(service?.topic),
    sandbox: credentials.sandbox ?? configured.sandbox ?? service?.sandbox,
  }
}

/**
 * Apple device tokens come from the native bridge, independently of Firebase.
 *
 * `credentials` are this send's own, for a server that sends for more than
 * one app: a white-label app has its own bundle ID as the topic, and one
 * published on another team signs with that team's key. Each field it sets
 * wins over `configure()` and `config/services.ts`; what it leaves out comes
 * from them.
 */
export async function send(to: string | string[], message: APNSMessage, credentials: APNSConfig = {}): Promise<PushResult> {
  const tokens = Array.isArray(to) ? to : [to]
  const isValid = (token: string) => typeof token === 'string' && /^[a-f\d]{64}$/i.test(token)
  const validIndices: number[] = []
  const validTokens: string[] = []
  tokens.forEach((token, i) => {
    if (isValid(token)) {
      validIndices.push(i)
      validTokens.push(token)
    }
  })
  if (!validTokens.length) return { success: false, provider: 'apns', message: 'A valid Apple device token is required' }
  const { teamId, keyId, privateKey, topic, sandbox } = await resolveCredentials(credentials)
  if (!teamId || !keyId || !privateKey || !topic) return { success: false, provider: 'apns', message: 'APNs requires teamId, keyId, privateKey and topic' }
  try {
    const payload = buildPayload(message)
    const delivered = await deliver(validTokens, payload, { 'apns-topic': topic, 'apns-push-type': 'alert', 'apns-priority': message.priority === 'normal' ? '5' : '10', ...(message.collapseId ? { 'apns-collapse-id': message.collapseId } : {}) }, { teamId, keyId, privateKey, sandbox })
    const results: Delivery[] = tokens.map(() => ({ success: false, status: 400, reason: 'BadDeviceToken' }))
    validIndices.forEach((idx, i) => { results[idx] = delivered[i]! })
    const accepted = results.filter(result => result.success).length
    return { success: accepted === tokens.length, provider: 'apns', message: `Apple accepted ${accepted}/${tokens.length} notifications`, messageId: results.find(r => r.messageId)?.messageId, data: { results } }
  }
  catch (error) { return { success: false, provider: 'apns', message: error instanceof Error ? error.message : 'APNs delivery failed' } }
}

const LIVE_ACTIVITY_TOPIC = '.push-type.liveactivity'

/**
 * Update or end Live Activities through APNs, while their app is suspended.
 *
 * `to` is an activity's own push token, which ActivityKit issues when the
 * activity is started for remote updates: longer than a device token, and
 * good for that one activity only. The topic is the app's bundle ID with
 * Apple's Live Activity suffix, added here, so `topic` stays the bundle ID it
 * is for alerts. The key, team and environment are the alert ones too.
 *
 * The result lists one answer per token in order. A `410`, or a `400` with
 * `BadDeviceToken`, means the activity is gone and its token can be deleted.
 */
export async function sendLiveActivity(to: string | string[], update: APNSLiveActivityUpdate, credentials: APNSConfig = {}): Promise<PushResult> {
  const tokens = Array.isArray(to) ? to : [to]
  const isValid = (token: string) => typeof token === 'string' && token.length % 2 === 0 && /^[a-f\d]{64,512}$/i.test(token)
  const validIndices: number[] = []
  const validTokens: string[] = []
  tokens.forEach((token, i) => {
    if (isValid(token)) {
      validIndices.push(i)
      validTokens.push(token)
    }
  })
  if (!validTokens.length) return { success: false, provider: 'apns', message: 'A valid Live Activity push token is required' }
  const { teamId, keyId, privateKey, topic, sandbox } = await resolveCredentials(credentials)
  if (!teamId || !keyId || !privateKey || !topic) return { success: false, provider: 'apns', message: 'APNs requires teamId, keyId, privateKey and topic' }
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
    return { success: accepted === tokens.length, provider: 'apns', message: `Apple accepted ${accepted}/${tokens.length} Live Activity updates`, messageId: results.find(r => r.messageId)?.messageId, data: { results } }
  }
  catch (error) { return { success: false, provider: 'apns', message: error instanceof Error ? error.message : 'APNs delivery failed' } }
}

/** Whether Apple's answer for one token means the activity (or device) is gone for good. */
export function isUnregistered(result: { status: number, reason?: string }): boolean {
  return result.status === 410 || result.reason === 'Unregistered' || result.reason === 'BadDeviceToken' || result.reason === 'ExpiredToken'
}
