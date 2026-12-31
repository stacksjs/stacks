import type { PushResult } from '@stacksjs/types'
import { createHash } from 'node:crypto'
import { log } from '@stacksjs/cli'
import { appServices, present } from '../app-config'
import { apnsCollapseId } from './apns'

const FCM_V1_URL = 'https://fcm.googleapis.com/v1/projects'

export type FCMPriority = 'high' | 'normal'

export interface FCMNotification {
  title: string
  body: string
  icon?: string
  image?: string
  sound?: string
  badge?: string
  clickAction?: string
  tag?: string
}

export interface FCMMessage {
  to?: string
  topic?: string
  condition?: string
  notification?: FCMNotification
  /** Sent as a map of strings, FCM's only form: a value that is not a string goes as its JSON text. */
  data?: Readonly<Record<string, unknown>>
  /** `high` unless set, on Android and on iOS alike. */
  priority?: FCMPriority
  ttl?: number
  collapseKey?: string
}

export interface FCMServiceAccount {
  clientEmail: string
  privateKey: string
}

export interface FCMConfig {
  projectId?: string
  serviceAccount?: FCMServiceAccount
}

let config: FCMConfig = {}

/**
 * `data` as FCM v1 takes it: a map of strings. It answers 400 INVALID_ARGUMENT
 * for any other value, and `push.send()` takes the same `data` for every
 * driver - Expo and APNs carry any JSON - so `{ orderId: 42 }` failed only
 * here. A value that is not a string goes as its JSON text; an undefined one
 * is left out, as JSON would leave it out.
 */
export function fcmData(data: Readonly<Record<string, unknown>> | undefined): Record<string, string> | undefined {
  if (!data)
    return undefined

  const entries = Object.entries(data).filter(([, value]) => value !== undefined)
  return Object.fromEntries(entries.map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]))
}

/**
 * Configure FCM with a service account
 *
 * Optional: without it, the credentials come from `config/services.ts`
 * (`FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL`, `FCM_PRIVATE_KEY`). Anything set here
 * wins over config.
 */
export function configure(options: FCMConfig): void {
  config = { ...config, ...options }
}

/** Forget what `configure()` set. For tests, and for a process that rotates keys. */
export function resetConfiguration(): void {
  config = {}
  clearAccessTokens()
}

/**
 * A private key as it comes out of an env file.
 *
 * A service account JSON stores the PEM with `\n` escapes, and pasting it
 * into `.env` keeps them as two characters, so the base64 body arrives with
 * literal backslash-n sequences in it and `atob` rejects the key. Real
 * newlines pass through untouched.
 */
export function normalizePrivateKey(key: string): string {
  return key.includes('\\n') ? key.replace(/\\n/g, '\n') : key
}

/**
 * The credentials a request uses: what `configure()` set, then the app's
 * `config/services.ts`.
 *
 * `config/services.ts` declared all three FCM values and nothing read them, so
 * an app that set the documented env vars got "not configured" back
 * (stacksjs/stacks#2857). Resolved per call, after the app's config has
 * loaded, so a value set in `config/services.ts` is never shadowed by the
 * framework default it replaced.
 */
export async function resolveConfig(): Promise<FCMConfig> {
  if (config.projectId && config.serviceAccount)
    return config

  let services: Awaited<ReturnType<typeof appServices>> = {}

  try {
    services = await appServices()
  }
  catch (error) {
    log.debug(`FCM: could not read config/services.ts: ${error instanceof Error ? error.message : String(error)}`)
  }

  const fromConfig = services.fcm ?? {}
  const clientEmail = present(fromConfig.clientEmail)
  const privateKey = present(fromConfig.privateKey)

  return {
    projectId: config.projectId ?? present(fromConfig.projectId),
    serviceAccount: config.serviceAccount
      ?? (clientEmail && privateKey ? { clientEmail, privateKey: normalizePrivateKey(privateKey) } : undefined),
  }
}

/**
 * base64url, the only encoding a JWS segment may use (RFC 7515 section 2).
 *
 * Plain base64 is not interchangeable: `+`, `/` and the `=` padding all make
 * Google's token endpoint reject the assertion, and roughly two thirds of
 * service account addresses produce at least one of them.
 */
function base64Url(input: string): string {
  return btoa(input)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

/**
 * Build the signed JWT that Google's OAuth2 endpoint accepts as a service
 * account assertion.
 *
 * `nowSeconds` is a parameter rather than a `Date.now()` read so the encoding
 * can be asserted against a fixed claim set.
 */
export async function buildServiceAccountAssertion(
  clientEmail: string,
  privateKey: string,
  nowSeconds: number,
): Promise<string> {
  const header = { alg: 'RS256', typ: 'JWT' }
  const payload = {
    iss: clientEmail,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  }

  const encoder = new TextEncoder()
  const headerB64 = base64Url(JSON.stringify(header))
  const payloadB64 = base64Url(JSON.stringify(payload))
  const signatureInput = `${headerB64}.${payloadB64}`

  // Import the private key and sign
  const keyData = privateKey
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s/g, '')

  const binaryKey = Uint8Array.from(atob(keyData), c => c.charCodeAt(0))
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    binaryKey,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  )

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    encoder.encode(signatureInput),
  )

  const signatureB64 = base64Url(String.fromCharCode(...new Uint8Array(signature)))

  return `${headerB64}.${payloadB64}.${signatureB64}`
}

/**
 * Access tokens already exchanged, by service account.
 *
 * Google issues them for an hour. Exchanging one per message meant a
 * multicast to five hundred devices signed five hundred JWTs and made five
 * hundred round trips to the token endpoint before sending anything, and ran
 * into its rate limit long before FCM's own.
 */
const accessTokens = new Map<string, { token: string, expiresAt: number }>()
const inFlightTokens = new Map<string, Promise<string>>()
const MAX_ACCESS_TOKENS = 500
const MAX_MULTICAST_CONCURRENCY = 25
const FCM_FETCH_TIMEOUT_MS = 15_000
let tokenGeneration = 0

/** Renew this long before Google's expiry, so a token never lapses mid-request. */
const TOKEN_EXPIRY_MARGIN_MS = 60_000

/** Forget every cached access token and invalidate in-flight exchanges. For tests, and after rotating a key. */
export function clearAccessTokens(): void {
  tokenGeneration++
  accessTokens.clear()
  inFlightTokens.clear()
}

function tokenCacheKey(clientEmail: string, privateKey: string): string {
  const keyDigest = createHash('sha256').update(privateKey).digest('hex').slice(0, 16)
  return `${clientEmail}:${keyDigest}`
}

function evictAccessToken(credentials: FCMConfig, failedToken?: string): void {
  if (!credentials.serviceAccount)
    return

  const cacheKey = tokenCacheKey(credentials.serviceAccount.clientEmail, credentials.serviceAccount.privateKey)
  const existing = accessTokens.get(cacheKey)
  if (!existing)
    return

  if (failedToken === undefined || existing.token === failedToken)
    accessTokens.delete(cacheKey)
}

function storeAccessToken(cacheKey: string, token: string, expiresAt: number): void {
  accessTokens.delete(cacheKey)
  accessTokens.set(cacheKey, { token, expiresAt })

  if (accessTokens.size > MAX_ACCESS_TOKENS) {
    const now = Date.now()

    for (const [k, v] of accessTokens.entries()) {
      if (v.expiresAt - TOKEN_EXPIRY_MARGIN_MS <= now)
        accessTokens.delete(k)
    }

    while (accessTokens.size > MAX_ACCESS_TOKENS) {
      const oldest = accessTokens.keys().next().value
      if (oldest === undefined)
        break

      accessTokens.delete(oldest)
    }
  }
}

/**
 * Get OAuth2 access token for FCM v1 API
 */
async function getAccessToken(credentials: FCMConfig): Promise<string> {
  if (!credentials.serviceAccount) {
    throw new Error('Service account not configured for FCM v1 API')
  }

  const { clientEmail, privateKey } = credentials.serviceAccount
  const cacheKey = tokenCacheKey(clientEmail, privateKey)

  const cached = accessTokens.get(cacheKey)

  if (cached && cached.expiresAt - TOKEN_EXPIRY_MARGIN_MS > Date.now()) {
    accessTokens.delete(cacheKey)
    accessTokens.set(cacheKey, cached)
    return cached.token
  }

  const pending = inFlightTokens.get(cacheKey)
  if (pending)
    return pending

  const generation = tokenGeneration
  const exchange = (async (): Promise<string> => {
    const jwt = await buildServiceAccountAssertion(
      clientEmail,
      privateKey,
      Math.floor(Date.now() / 1000),
    )

    // Exchange JWT for access token
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
      redirect: 'error',
      signal: AbortSignal.timeout(FCM_FETCH_TIMEOUT_MS),
    })

    if (!tokenResponse.ok) {
      await tokenResponse.body?.cancel().catch(() => {})
      throw new Error(`Failed to get access token: ${tokenResponse.status}`)
    }

    const tokenData = await tokenResponse.json() as { access_token: string, expires_in?: number }
    const lifetimeSeconds = Number(tokenData.expires_in)
    const expiresAt = Date.now() + (Number.isFinite(lifetimeSeconds) && lifetimeSeconds > 0 ? lifetimeSeconds : 3600) * 1000
    // Skip caching stale tokens if configuration/tokens were reset while exchange was in flight
    if (generation === tokenGeneration)
      storeAccessToken(cacheKey, tokenData.access_token, expiresAt)
    return tokenData.access_token
  })()

  inFlightTokens.set(cacheKey, exchange)

  try {
    return await exchange
  }
  finally {
    if (inFlightTokens.get(cacheKey) === exchange)
      inFlightTokens.delete(cacheKey)
  }
}

/**
 * The credentials one send uses: its own when it brings a complete set (a
 * server sending for several apps, each in its own Firebase project), else
 * `resolveConfig()`'s. A partial set is not mixed with the app's: a project
 * ID from one Firebase project and a service account from another is never
 * a working pair.
 */
async function credentialsFor(override?: FCMConfig): Promise<FCMConfig> {
  const projectId = present(override?.projectId)
  const clientEmail = present(override?.serviceAccount?.clientEmail)
  const privateKey = present(override?.serviceAccount?.privateKey)
  if (projectId && clientEmail && privateKey)
    return { projectId, serviceAccount: { clientEmail, privateKey: normalizePrivateKey(privateKey) } }

  return resolveConfig()
}

/** Whether FCM v1 has a configured projectId and service account. */
export async function isConfigured(override?: FCMConfig): Promise<boolean> {
  const resolved = await credentialsFor(override)
  return Boolean(resolved.projectId && resolved.serviceAccount?.clientEmail && resolved.serviceAccount?.privateKey)
}

/**
 * Send push notification via FCM v1 API (using service account)
 *
 * `credentialsOverride`: this send's own project and service account (see
 * `credentialsFor`), for an app other than the one `config/services.ts` names.
 */
export async function send(message: FCMMessage, credentialsOverride?: FCMConfig): Promise<PushResult> {
  // There is deliberately no legacy fallback. The legacy HTTP protocol was
  // decommissioned on 2024-06-20 and its endpoint now answers 404, so falling
  // back to it could only turn a missing credential into a confusing HTTP
  // error further away from the cause.
  const credentials = await credentialsFor(credentialsOverride)
  if (!credentials.serviceAccount || !credentials.projectId) {
    return {
      success: false,
      provider: 'fcm',
      message: 'FCM service account and projectId not configured - set FCM_PROJECT_ID, FCM_CLIENT_EMAIL and FCM_PRIVATE_KEY, or call configureFCM()',
    }
  }

  if (!message.to && !message.topic && !message.condition) {
    return {
      success: false,
      provider: 'fcm',
      message: 'FCM message requires a target (to, topic, or condition)',
    }
  }

  try {
    let accessToken = await getAccessToken(credentials)
    const url = `${FCM_V1_URL}/${encodeURIComponent(credentials.projectId)}/messages:send`

    // One default for both platforms. An unset priority was `high` on Android
    // and APNs priority 5, Apple's power-saving delivery, on iOS.
    const priority = message.priority ?? 'high'
    const baseNotification = message.notification
      ? {
          title: message.notification.title,
          body: message.notification.body,
          ...(message.notification.image ? { image: message.notification.image } : {}),
        }
      : undefined
    const parsedBadge = message.notification?.badge !== undefined
      ? Number.parseInt(message.notification.badge, 10)
      : Number.NaN
    const androidNotification = message.notification
      ? {
          ...(message.notification.icon ? { icon: message.notification.icon } : {}),
          ...(message.notification.sound ? { sound: message.notification.sound } : {}),
          ...(message.notification.tag ? { tag: message.notification.tag } : {}),
          ...(message.notification.clickAction ? { click_action: message.notification.clickAction } : {}),
          ...(Number.isFinite(parsedBadge) && parsedBadge >= 0 ? { notification_count: parsedBadge } : {}),
        }
      : undefined
    // FCM turns title and body into an iOS alert and nothing else: sound and
    // badge are read from `aps`, so set on android alone they reached no iPhone.
    const aps = {
      ...(message.notification?.sound ? { sound: message.notification.sound } : {}),
      ...(Number.isFinite(parsedBadge) && parsedBadge >= 0 ? { badge: parsedBadge } : {}),
    }
    // 0 is a real TTL ("now or never"), and was dropped as falsy, leaving FCM's
    // four-week default. iOS reads expiry only from apns-expiration, so a TTL
    // set on android alone never reached iPhones.
    const ttl = typeof message.ttl === 'number' && Number.isFinite(message.ttl) && message.ttl >= 0 ? Math.floor(message.ttl) : undefined
    const fcmMessage: {
      message: {
        token?: string
        topic?: string
        condition?: string
        notification?: Record<string, unknown>
        data: Record<string, string> | undefined
        android: Record<string, unknown>
        apns: Record<string, unknown>
      }
    } = {
      message: {
        ...(baseNotification ? { notification: baseNotification } : {}),
        data: fcmData(message.data),
        android: {
          priority,
          ttl: ttl !== undefined ? `${ttl}s` : undefined,
          collapseKey: message.collapseKey,
          ...(androidNotification && Object.keys(androidNotification).length > 0 ? { notification: androidNotification } : {}),
        },
        apns: {
          headers: {
            'apns-priority': priority === 'high' ? '10' : '5',
            ...(message.collapseKey ? { 'apns-collapse-id': apnsCollapseId(message.collapseKey) } : {}),
            ...(ttl !== undefined ? { 'apns-expiration': String(ttl === 0 ? 0 : Math.floor(Date.now() / 1000) + ttl) } : {}),
          },
          ...(Object.keys(aps).length > 0 ? { payload: { aps } } : {}),
        },
      },
    }

    // Set target
    if (message.to) {
      fcmMessage.message.token = message.to
    }
    else if (message.topic) {
      fcmMessage.message.topic = message.topic
    }
    else if (message.condition) {
      fcmMessage.message.condition = message.condition
    }

    let response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(fcmMessage),
      redirect: 'error',
      signal: AbortSignal.timeout(FCM_FETCH_TIMEOUT_MS),
    })

    // Retry once with a fresh OAuth2 access token if the cached token was revoked/expired (401)
    if (response.status === 401) {
      evictAccessToken(credentials, accessToken)
      await response.body?.cancel().catch(() => {})
      accessToken = await getAccessToken(credentials)
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(fcmMessage),
        redirect: 'error',
        signal: AbortSignal.timeout(FCM_FETCH_TIMEOUT_MS),
      })
    }

    if (!response.ok) {
      if (response.status === 401)
        evictAccessToken(credentials, accessToken)
      const errorText = await response.text()
      log.error(`FCM v1 push failed: ${errorText}`)
      return {
        success: false,
        provider: 'fcm',
        message: `HTTP ${response.status}: ${errorText}`,
      }
    }

    const result = await response.json() as { name: string }

    log.info(`FCM v1 push sent: ${result.name}`)

    return {
      success: true,
      provider: 'fcm',
      message: 'Notification sent successfully',
      messageId: result.name,
    }
  }
  catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    log.error(`FCM v1 push error: ${err.message}`)
    return {
      success: false,
      provider: 'fcm',
      message: err.message,
    }
  }
}

/**
 * Send to multiple tokens
 */
export async function sendMulticast(
  tokens: readonly string[],
  message: Omit<FCMMessage, 'to'>,
  credentials?: FCMConfig,
): Promise<PushResult[]> {
  // The v1 API has no multicast, and the legacy API that did is decommissioned.
  // Bound concurrency so large multicasts do not exhaust sockets or trigger immediate throttling.
  const results: PushResult[] = Array.from({ length: tokens.length })
  let cursor = 0
  const workers = Array.from({ length: Math.min(MAX_MULTICAST_CONCURRENCY, tokens.length) }, async () => {
    while (true) {
      const index = cursor++
      if (index >= tokens.length)
        break

      results[index] = await send({ ...message, to: tokens[index]! }, credentials)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Send to a topic
 */
export async function sendToTopic(
  topic: string,
  message: Omit<FCMMessage, 'to' | 'topic'>,
): Promise<PushResult> {
  return send({ ...message, topic })
}

/**
 * Set one registration's membership of a topic through the FCM v1 API.
 *
 * This replaced the Instance ID endpoints `iid/v1:batchAdd` and
 * `iid/v1:batchRemove`, which stop serving requests on 2027-09-29 and are
 * closed to projects that have not already onboarded them from 2027-01-01.
 * The v1 API acts on a single registration, so a batch becomes one request
 * per token (stacksjs/stacks#2856).
 */
async function setTopicSubscription(credentials: FCMConfig, token: string, topic: string, subscribe: boolean): Promise<boolean> {
  const accessToken = await getAccessToken(credentials)
  const base = `${FCM_V1_URL}/${encodeURIComponent(credentials.projectId!)}/registrations/${encodeURIComponent(token)}/topicSubscriptions`

  // The topic is a query parameter when subscribing and a path segment when
  // unsubscribing. That asymmetry is the API's, not a transcription slip.
  const url = subscribe
    ? `${base}?topic_name=${encodeURIComponent(topic)}`
    : `${base}/${encodeURIComponent(topic)}`

  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
  }
  if (subscribe)
    headers['Content-Type'] = 'application/json'

  const response = await fetch(url, {
    method: subscribe ? 'POST' : 'DELETE',
    headers,
    ...(subscribe ? { body: '{}' } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(FCM_FETCH_TIMEOUT_MS),
  })
  await response.body?.cancel().catch(() => {})

  if (response.status === 401)
    evictAccessToken(credentials, accessToken)

  // 409 on subscribe means the subscription already exists, which is the state
  // the caller asked for.
  if (response.ok || (subscribe && response.status === 409))
    return true

  // Deliberately without the token: it identifies a device.
  log.error(`FCM topic ${subscribe ? 'subscribe' : 'unsubscribe'} failed for topic ${topic}: HTTP ${response.status}`)
  return false
}

async function mapTopicSubscriptions(credentials: FCMConfig, tokens: readonly string[], topic: string, subscribe: boolean): Promise<boolean> {
  const results: boolean[] = Array.from({ length: tokens.length })
  let cursor = 0
  const workers = Array.from({ length: Math.min(MAX_MULTICAST_CONCURRENCY, tokens.length) }, async () => {
    while (true) {
      const index = cursor++
      if (index >= tokens.length)
        break

      results[index] = await setTopicSubscription(credentials, tokens[index]!, topic, subscribe)
    }
  })
  await Promise.all(workers)
  return results.every(Boolean)
}

/**
 * The v1 topic API authenticates with the same OAuth token `send()` uses, so a
 * legacy server key is no longer sufficient - nor is it accepted.
 */
async function requireServiceAccount(operation: string): Promise<FCMConfig> {
  const credentials = await resolveConfig()
  if (!credentials.serviceAccount || !credentials.projectId) {
    throw new Error(`FCM service account and projectId required for ${operation}`)
  }

  return credentials
}

/**
 * Subscribe tokens to a topic
 */
export async function subscribeToTopic(tokens: readonly string[], topic: string): Promise<boolean> {
  const credentials = await requireServiceAccount('topic subscription')
  return mapTopicSubscriptions(credentials, tokens, topic, true)
}

/**
 * Unsubscribe tokens from a topic
 */
export async function unsubscribeFromTopic(tokens: readonly string[], topic: string): Promise<boolean> {
  const credentials = await requireServiceAccount('topic unsubscription')
  return mapTopicSubscriptions(credentials, tokens, topic, false)
}

export { send as Send }
const fcmDriver: {
  send: typeof send
  sendMulticast: typeof sendMulticast
  sendToTopic: typeof sendToTopic
  subscribeToTopic: typeof subscribeToTopic
  unsubscribeFromTopic: typeof unsubscribeFromTopic
  configure: typeof configure
  resolveConfig: typeof resolveConfig
  isConfigured: typeof isConfigured
} = {
  send,
  sendMulticast,
  sendToTopic,
  subscribeToTopic,
  unsubscribeFromTopic,
  configure,
  resolveConfig,
  isConfigured,
}

export default fcmDriver
