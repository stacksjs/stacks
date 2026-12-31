import type { PushResult } from '@stacksjs/types'
import type { VapidKeys, WebPushResult, WebPushSubject, WebPushSubscription } from './drivers/web-push'
import process from 'node:process'
import { appServices, present } from './app-config'
import * as apns from './drivers/apns'
import * as expo from './drivers/expo'
import * as fcm from './drivers/fcm'
import { sendWebPush } from './drivers/web-push'

export * from './drivers'

/*
 * Named rather than `export * from './drivers'`.
 *
 * The declaration build rewrites a star re-export into imports of whatever the
 * file happens to use, and everything else silently vanishes from the published
 * types - so `sendWebPush` worked at runtime and did not exist to TypeScript.
 * Naming them states the package's surface rather than inferring it, and it
 * survives the build.
 */
export {
  buildVapidHeaders,
  encryptPayload,
  generateVapidKeys,
  sendWebPush,
} from './drivers/web-push'

export type {
  SendWebPushOptions,
  VapidKeys,
  WebPushResult,
  WebPushSubject,
  WebPushSubscription,
} from './drivers/web-push'

export type WebPushDeliveryResult = WebPushResult & { endpoint?: string }

export type PushPriority = 'high' | 'normal' | 'default'

// eslint-disable-next-line ts/no-empty-object-type
export type PushSound = 'default' | (string & {}) | null

export type WebPushUrgency = 'very-low' | 'low' | 'normal' | 'high'

export type PushTarget =
  | string
  | readonly string[]
  | WebPushSubscription
  | readonly WebPushSubscription[]

export interface PushNotification {
  title?: string
  body?: string
  data?: Readonly<Record<string, unknown>>
  badge?: number
  sound?: PushSound
  priority?: PushPriority
  /** Coalesce retried Apple alerts / Web Push topics using the same notification identity. */
  collapseId?: string
  /** APNs silent background push (`aps['content-available'] = 1`). */
  contentAvailable?: boolean
  /** APNs Notification Service Extension hook (`aps['mutable-content'] = 1`). */
  mutableContent?: boolean
  /** APNs interruption level (`'passive' | 'active' | 'time-sensitive' | 'critical'`). */
  interruptionLevel?: apns.APNSInterruptionLevel
  /** APNs thread grouping identifier (`aps['thread-id']`). */
  threadId?: string
  /** APNs action category identifier (`aps.category`). */
  category?: string
  /** APNs expiration timestamp in seconds (or Date). */
  expiration?: number | Date
  /** APNs push type (`'alert' | 'background'`). */
  pushType?: apns.APNSPushType
}

export type PushDriver = 'expo' | 'fcm' | 'apns' | 'web-push'

export interface WebPushConfig {
  vapid?: VapidKeys
  publicKey?: string
  privateKey?: string
  subject?: WebPushSubject
  ttl?: number
  urgency?: WebPushUrgency
  topic?: string
  timeoutMs?: number
  allowUnsafeEndpoint?: boolean
}

export type DeadPushTokenEvent =
  | {
    driver: 'web-push'
    token: WebPushSubscription
    reason?: string
    result: unknown
  }
  | {
    driver: 'expo' | 'fcm' | 'apns'
    token: string
    reason?: string
    result: unknown
  }

export interface SendOptions<D extends PushDriver = PushDriver> {
  driver?: D
  /**
   * APNs credentials for this send alone (team, key, topic, sandbox), for a
   * server that sends for more than one app. What they leave out comes from
   * `configureAPNS()` and `config/services.ts`.
   */
  apns?: apns.APNSConfig
  /** A complete FCM project and service account for this send alone; else the configured one. */
  fcm?: fcm.FCMConfig
  /** Optional Web Push VAPID & transport overrides; auto-resolves from config.services / env when omitted. */
  webPush?: WebPushConfig
  /** Invoked for every permanently invalid/unregistered token detected across APNs, FCM, Expo, and Web Push. */
  onDeadToken?: (event: Extract<DeadPushTokenEvent, { driver: D }>) => Promise<void> | void
}

let webPushConfigured: WebPushConfig = {}

export function configureWebPush(config: WebPushConfig): void {
  webPushConfigured = { ...webPushConfigured, ...config }
}

export function resetWebPushConfiguration(): void {
  webPushConfigured = {}
}

async function resolveWebPushConfig(override: WebPushConfig = {}): Promise<{ vapid?: VapidKeys, subject?: string, ttl?: number, urgency?: WebPushConfig['urgency'], topic?: string, timeoutMs?: number, allowUnsafeEndpoint?: boolean }> {
  let serviceWebPush: Record<string, unknown> | undefined

  try {
    const services = await appServices() as Record<string, unknown>
    serviceWebPush = (services.webPush ?? services.webpush ?? services.vapid) as Record<string, unknown> | undefined
  }
  catch {
    // config/services unavailable in standalone script/test
  }

  const publicKey = present(override.vapid?.publicKey)
    ?? present(override.publicKey)
    ?? present(webPushConfigured.vapid?.publicKey)
    ?? present(webPushConfigured.publicKey)
    ?? present(serviceWebPush?.publicKey as string | undefined)
    ?? present((serviceWebPush?.vapid as { publicKey?: string } | undefined)?.publicKey)
    ?? present(process.env.VAPID_PUBLIC_KEY)
    ?? present(process.env.WEB_PUSH_PUBLIC_KEY)

  const privateKey = present(override.vapid?.privateKey)
    ?? present(override.privateKey)
    ?? present(webPushConfigured.vapid?.privateKey)
    ?? present(webPushConfigured.privateKey)
    ?? present(serviceWebPush?.privateKey as string | undefined)
    ?? present((serviceWebPush?.vapid as { privateKey?: string } | undefined)?.privateKey)
    ?? present(process.env.VAPID_PRIVATE_KEY)
    ?? present(process.env.WEB_PUSH_PRIVATE_KEY)

  const subject = present(override.subject)
    ?? present(webPushConfigured.subject)
    ?? present(serviceWebPush?.subject as string | undefined)
    ?? present(process.env.VAPID_SUBJECT)
    ?? present(process.env.WEB_PUSH_SUBJECT)

  return {
    vapid: publicKey && privateKey ? { publicKey, privateKey } : undefined,
    subject,
    ttl: override.ttl ?? webPushConfigured.ttl,
    urgency: override.urgency ?? webPushConfigured.urgency,
    topic: override.topic ?? webPushConfigured.topic,
    timeoutMs: override.timeoutMs ?? webPushConfigured.timeoutMs,
    allowUnsafeEndpoint: override.allowUnsafeEndpoint ?? webPushConfigured.allowUnsafeEndpoint,
  }
}

function parseWebPushSubscription(target: string | WebPushSubscription): WebPushSubscription | null {
  if (typeof target === 'string') {
    try {
      const parsed = JSON.parse(target) as WebPushSubscription
      if (parsed && typeof parsed.endpoint === 'string')
        return parsed

      return null
    }
    catch {
      return null
    }
  }

  if (target && typeof target === 'object' && typeof target.endpoint === 'string')
    return target

  return null
}

/**
 * Whether an FCM `INVALID_ARGUMENT` is about the token. FCM answers the same
 * status for a payload it rejects (too big, a reserved data key), and that
 * says nothing about the device: treating it as a dead token had an app prune
 * every recipient of one oversized message.
 */
function isInvalidFcmToken(text: string): boolean {
  return /\bINVALID_ARGUMENT\b/.test(text)
    && (/registration token is not a valid/i.test(text) || /"field"\s*:\s*"message\.token"/.test(text))
}

interface PushTokenEntryLike {
  success?: unknown
  status?: unknown
  expired?: unknown
  reason?: unknown
  details?: { error?: unknown }
  message?: unknown
  error?: unknown
  errorCode?: unknown
  data?: { results?: unknown[], tickets?: unknown[] }
}

/**
 * Unified dead-token classifier across APNs, FCM, Expo, and Web Push.
 * Returns `true` when the provider indicates the token/subscription is permanently
 * invalid or unregistered and should be pruned from storage.
 */
export function isDeadPushToken(result: unknown): boolean {
  if (!result || typeof result !== 'object')
    return false

  const r = result as PushTokenEntryLike

  // Successful delivery is never dead
  if (r.success === true || r.status === 'ok')
    return false

  // Web Push: expired flag or 404/410 status
  if (r.expired === true)
    return true
  if (r.status === 404 || r.status === 410)
    return true

  // APNs: BadDeviceToken, Unregistered, ExpiredToken
  const reason = typeof r.reason === 'string' ? r.reason : ''
  if (reason === 'BadDeviceToken' || reason === 'Unregistered' || reason === 'ExpiredToken')
    return true

  // Expo ticket/receipt: details.error === 'DeviceNotRegistered'
  if (r.details && typeof r.details === 'object' && r.details.error === 'DeviceNotRegistered')
    return true

  // FCM & message-based errors: UNREGISTERED, DeviceNotRegistered, BadDeviceToken
  const message = typeof r.message === 'string' ? r.message : ''
  const error = typeof r.error === 'string' ? r.error : ''
  const errorCode = typeof r.errorCode === 'string' ? r.errorCode : ''
  const combined = `${reason} ${errorCode} ${error} ${message}`

  if (/\b(?:UNREGISTERED|DeviceNotRegistered|BadDeviceToken|Unregistered|ExpiredToken|NotRegistered|InvalidRegistration)\b/.test(combined) || isInvalidFcmToken(combined))
    return true

  // Top-level PushResult wrapping single-token per-device arrays
  if (r.data && typeof r.data === 'object') {
    const items = Array.isArray(r.data.results)
      ? r.data.results
      : Array.isArray(r.data.tickets)
        ? r.data.tickets
        : null
    if (items && items.length === 1)
      return isDeadPushToken(items[0])
  }

  return false
}

function extractDeadReason(entry: unknown): string | undefined {
  if (!entry || typeof entry !== 'object')
    return undefined

  const r = entry as PushTokenEntryLike
  if (typeof r.reason === 'string' && r.reason)
    return r.reason
  if (r.details?.error)
    return String(r.details.error)
  if (r.expired === true || r.status === 404 || r.status === 410)
    return `HTTP ${r.status || 410}`
  if (typeof r.error === 'string' && r.error)
    return r.error
  if (typeof r.message === 'string' && r.message)
    return r.message

  return undefined
}

async function notifyDeadTokens(
  driver: PushDriver,
  tokens: ReadonlyArray<string | WebPushSubscription>,
  result: PushResult,
  onDeadToken?: (event: DeadPushTokenEvent) => Promise<void> | void,
): Promise<void> {
  if (!onDeadToken)
    return

  const data = result.data as { results?: unknown[], tickets?: unknown[] } | undefined
  const perTokenEntries: unknown[] | null = Array.isArray(data?.results)
    ? data.results
    : Array.isArray(data?.tickets)
      ? data.tickets
      : null

  const emitDeadToken = async (token: string | WebPushSubscription, entryResult: unknown): Promise<void> => {
    const reason = extractDeadReason(entryResult)
    const event: DeadPushTokenEvent = driver === 'web-push'
      ? { driver, token: token as WebPushSubscription, reason, result: entryResult }
      : { driver, token: token as string, reason, result: entryResult }
    await onDeadToken(event)
  }

  if (perTokenEntries && perTokenEntries.length > 0) {
    const count = Math.min(tokens.length, perTokenEntries.length)

    for (let i = 0; i < count; i++) {
      const entry = perTokenEntries[i]

      if (isDeadPushToken(entry)) {
        await emitDeadToken(tokens[i]!, entry)
      }
    }

    return
  }

  if (tokens.length === 1 && isDeadPushToken(result)) {
    await emitDeadToken(tokens[0]!, result)
  }
}

/**
 * Send a push notification using the specified driver (`'expo' | 'fcm' | 'apns' | 'web-push'`).
 */
// eslint-disable-next-line pickier/no-unused-vars
export async function send(
  to: WebPushSubscription | readonly WebPushSubscription[] | string | readonly string[],
  notification: PushNotification,
  options: SendOptions<'web-push'> & { driver: 'web-push' },
): Promise<PushResult<{ results: WebPushDeliveryResult[] }>>
// eslint-disable-next-line pickier/no-unused-vars
export async function send(
  to: string | readonly string[],
  notification: PushNotification,
  options: SendOptions<'apns'> & { driver: 'apns' },
): Promise<PushResult<{ results: apns.APNSDeliveryResult[] }>>
// eslint-disable-next-line pickier/no-unused-vars
export async function send(
  to: string | readonly string[],
  notification: PushNotification,
  options?: SendOptions<'expo'> & { driver?: 'expo' },
): Promise<PushResult<{ tickets: expo.ExpoPushTicket[] }>>
// eslint-disable-next-line pickier/no-unused-vars
export async function send(
  to: string | readonly string[],
  notification: PushNotification,
  options: SendOptions<'fcm'> & { driver: 'fcm' },
): Promise<PushResult>
// eslint-disable-next-line pickier/no-unused-vars
export async function send(
  to: PushTarget,
  notification: PushNotification,
  options?: SendOptions,
): Promise<PushResult>
export async function send(
  to: PushTarget,
  notification: PushNotification,
  options: Omit<SendOptions, 'onDeadToken'> & { onDeadToken?: (event: never) => Promise<void> | void } = {},
): Promise<PushResult> {
  const driver = options.driver ?? 'expo'
  const onDeadToken = options.onDeadToken as SendOptions['onDeadToken']
  const tokenList: Array<string | WebPushSubscription> = Array.isArray(to) ? [...to] : [to as string | WebPushSubscription]

  if (driver === 'apns') {
    const result = await apns.send(Array.isArray(to) ? [...(to as readonly string[])] : (to as string), notification, options.apns)
    await notifyDeadTokens('apns', tokenList, result, onDeadToken)
    return result
  }

  if (driver === 'expo') {
    const result = await expo.send({
      to: Array.isArray(to) ? [...(to as readonly string[])] : (to as string),
      title: notification.title,
      body: notification.body ?? '',
      data: notification.data,
      badge: notification.badge,
      sound: notification.sound,
      priority: notification.priority,
    })
    await notifyDeadTokens('expo', tokenList, result, onDeadToken)
    return result
  }

  if (driver === 'fcm') {
    const tokens = tokenList as string[]
    const fcmPayload = {
      notification: {
        title: notification.title ?? '',
        body: notification.body ?? '',
        // Unset is the default sound, as on the other drivers; null is silent.
        ...(notification.sound !== null ? { sound: notification.sound ?? 'default' } : {}),
        ...(notification.badge !== undefined ? { badge: String(notification.badge) } : {}),
        ...(notification.collapseId ? { tag: notification.collapseId } : {}),
      },
      data: notification.data,
      priority: notification.priority === 'default' ? 'normal' : notification.priority,
      ...(notification.collapseId ? { collapseKey: notification.collapseId } : {}),
    }
    let result: PushResult

    if (tokens.length === 1) {
      result = await fcm.send({
        to: tokens[0],
        ...fcmPayload,
      }, options.fcm)
    }
    else {
      const results = await fcm.sendMulticast(tokens, fcmPayload, options.fcm)
      const success = results.every(r => r.success)
      result = {
        success,
        provider: 'fcm',
        message: `Sent to ${results.filter(r => r.success).length}/${results.length} devices`,
        data: { results },
      }
    }

    await notifyDeadTokens('fcm', tokens, result, onDeadToken)
    return result
  }

  if (driver === 'web-push') {
    const resolved = await resolveWebPushConfig(options.webPush)
    if (!resolved.vapid || !resolved.subject) {
      return {
        success: false,
        provider: 'web-push',
        message: 'Web Push requires VAPID publicKey, privateKey, and subject (configure via options.webPush, configureWebPush(), config/services.ts, or VAPID_* env vars)',
      }
    }

    const payload = JSON.stringify({
      ...(notification.title !== undefined ? { title: notification.title } : {}),
      ...(notification.body !== undefined ? { body: notification.body } : {}),
      ...(notification.data !== undefined ? { data: notification.data } : {}),
      ...(notification.badge !== undefined ? { badge: notification.badge } : {}),
    })

    const urgency = resolved.urgency
      ?? (notification.priority === 'high' ? 'high' : 'normal')
    const topic = resolved.topic ?? notification.collapseId

    const results: Array<WebPushResult & { endpoint?: string }> = []

    for (const target of tokenList) {
      const subscription = parseWebPushSubscription(target)

      if (!subscription) {
        results.push({ success: false, status: 400, expired: false, error: 'Invalid Web Push subscription' })
        continue
      }

      const res = await sendWebPush({
        subscription,
        payload,
        vapid: resolved.vapid,
        subject: resolved.subject,
        ttl: resolved.ttl,
        urgency,
        topic,
        timeoutMs: resolved.timeoutMs,
        allowUnsafeEndpoint: resolved.allowUnsafeEndpoint,
      })
      results.push({ ...res, endpoint: subscription.endpoint })
    }

    const accepted = results.filter(r => r.success).length
    const result: PushResult = {
      success: results.length > 0 && accepted === results.length,
      provider: 'web-push',
      message: `Web Push accepted ${accepted}/${results.length} notifications`,
      data: { results },
    }
    await notifyDeadTokens('web-push', tokenList, result, onDeadToken)
    return result
  }

  return {
    success: false,
    provider: driver,
    message: `Unknown push driver: ${driver}`,
  }
}

/**
 * Configure FCM with credentials
 *
 * Optional: `config/services.ts` is read when nothing is configured here.
 */
export function configureFCM(config: fcm.FCMConfig): void {
  fcm.configure(config)
}

/**
 * Configure Expo with an access token
 *
 * Optional: `config/services.ts` is read when nothing is configured here.
 */
export function configureExpo(config: expo.ExpoConfig): void {
  expo.configure(config)
}

export function configureAPNS(config: apns.APNSConfig): void {
  apns.configure(config)
}

/**
 * Update or end Live Activities while their app is suspended. `to` is an
 * activity's own push token; see `apns.sendLiveActivity`.
 */
export function sendLiveActivity(
  to: string | readonly string[],
  update: apns.APNSLiveActivityUpdate,
  credentials?: apns.APNSConfig,
): Promise<PushResult<{ results: apns.APNSDeliveryResult[] }>> {
  return apns.sendLiveActivity(Array.isArray(to) ? [...to] : to as string, update, credentials)
}

export {
  apnsPoolSize,
  closeApnsPool,
  configureApnsPool,
  craftActivityState,
  isUnregistered as isUnregisteredApplePush,
  resolvePushType,
} from './drivers/apns'
export type {
  APNSConfig,
  APNSDeliveryResult,
  APNSInterruptionLevel,
  APNSLiveActivityUpdate,
  APNSMessage,
  APNSPushType,
  CraftActivityState,
} from './drivers/apns'
export type PushFailureKind =
  | 'dead_token'
  | 'credential_refused'
  | 'topic_mismatch'
  | 'payload_invalid'
  | 'rate_limited'
  | 'transient'

export interface PushFailureClassification {
  kind: PushFailureKind
  retryable: boolean
  reason?: string
}

/**
 * Classify a push provider delivery failure into a portable failure kind so
 * callers can delete dead tokens, alert on credential/topic misconfigurations,
 * and retry only transient or rate-limited failures.
 */
export function classifyPushFailure(driver: PushDriver, result: unknown): PushFailureClassification {
  const rec = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>
  const status = typeof rec.status === 'number' ? rec.status : (typeof rec.statusCode === 'number' ? rec.statusCode : undefined)
  const reason = String(rec.reason ?? rec.error ?? rec.code ?? rec.message ?? '').trim()
  const lower = reason.toLowerCase()

  if (rec.expired === true || status === 410 || (driver === 'web-push' && status === 404))
    return { kind: 'dead_token', retryable: false, reason: reason || 'expired' }

  if (driver === 'apns') {
    if (reason === 'Unregistered' || reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic') {
      if (reason === 'DeviceTokenNotForTopic') return { kind: 'topic_mismatch', retryable: false, reason }

      return { kind: 'dead_token', retryable: false, reason }
    }

    if (reason === 'TopicDisallowed') return { kind: 'topic_mismatch', retryable: false, reason }
    if (status === 403 || reason === 'InvalidProviderToken' || reason === 'ExpiredProviderToken' || reason === 'BadCertificate' || reason === 'BadCertificateEnvironment')
      return { kind: 'credential_refused', retryable: false, reason: reason || 'apns_auth' }
    if (reason === 'PayloadTooLarge' || reason === 'PayloadEmpty' || reason === 'BadCollapseId' || reason === 'BadMessageId')
      return { kind: 'payload_invalid', retryable: false, reason }
  }

  if (driver === 'fcm') {
    if (lower.includes('unregistered') || lower.includes('notregistered') || lower.includes('invalidregistration'))
      return { kind: 'dead_token', retryable: false, reason }
    if (lower.includes('sender_id_mismatch') || lower.includes('mismatchedcredential'))
      return { kind: 'topic_mismatch', retryable: false, reason }
    if (status === 401 || status === 403 || lower.includes('third_party_auth_error') || lower.includes('unauthenticated'))
      return { kind: 'credential_refused', retryable: false, reason: reason || 'fcm_auth' }
    if (status === 400 || lower.includes('invalid_argument'))
      return { kind: 'payload_invalid', retryable: false, reason }
  }

  if (driver === 'expo') {
    if (lower.includes('devicenotregistered'))
      return { kind: 'dead_token', retryable: false, reason }
    if (lower.includes('invalidcredentials'))
      return { kind: 'credential_refused', retryable: false, reason }
    if (lower.includes('messagetoolarge'))
      return { kind: 'payload_invalid', retryable: false, reason }
    if (lower.includes('messagerateexceeded'))
      return { kind: 'rate_limited', retryable: true, reason }
  }

  if (status === 429 || lower.includes('toomanyrequests') || lower.includes('rate_limit') || lower.includes('quota_exceeded'))
    return { kind: 'rate_limited', retryable: true, reason: reason || 'rate_limited' }

  if (status === 401 || status === 403)
    return { kind: 'credential_refused', retryable: false, reason: reason || `http_${status}` }

  return { kind: 'transient', retryable: true, reason: reason || undefined }
}

export { apns, expo, fcm }
