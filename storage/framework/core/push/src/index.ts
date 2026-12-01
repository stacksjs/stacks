import type { PushResult } from '@stacksjs/types'
import * as expo from './drivers/expo'
import * as fcm from './drivers/fcm'
import * as apns from './drivers/apns'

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
  WebPushSubscription,
} from './drivers/web-push'

export interface PushNotification {
  title?: string
  body: string
  data?: Record<string, any>
  badge?: number
  sound?: 'default' | null
  priority?: 'high' | 'normal' | 'default'
  /** Coalesce retried Apple alerts using the same notification identity. */
  collapseId?: string
}

export type PushDriver = 'expo' | 'fcm' | 'apns'

export interface SendOptions {
  driver?: PushDriver
  /**
   * APNs credentials for this send alone (team, key, topic, sandbox), for a
   * server that sends for more than one app. What they leave out comes from
   * `configureAPNS()` and `config/services.ts`.
   */
  apns?: apns.APNSConfig
  /** A complete FCM project and service account for this send alone; else the configured one. */
  fcm?: fcm.FCMConfig
}

/**
 * Send a push notification using the specified driver
 */
export async function send(
  to: string | string[],
  notification: PushNotification,
  options: SendOptions = {},
): Promise<PushResult> {
  const driver = options.driver ?? 'expo'

  if (driver === 'apns') return apns.send(to, notification, options.apns)

  if (driver === 'expo') {
    return expo.send({
      to,
      title: notification.title,
      body: notification.body,
      data: notification.data,
      badge: notification.badge,
      sound: notification.sound,
      priority: notification.priority,
    })
  }

  if (driver === 'fcm') {
    const tokens = Array.isArray(to) ? to : [to]
    const fcmPayload = {
      notification: {
        title: notification.title ?? '',
        body: notification.body,
        ...(notification.sound ? { sound: notification.sound } : {}),
        ...(notification.badge !== undefined ? { badge: String(notification.badge) } : {}),
        ...(notification.collapseId ? { tag: notification.collapseId } : {}),
      },
      data: notification.data,
      priority: notification.priority === 'default' ? 'normal' : notification.priority,
      ...(notification.collapseId ? { collapseKey: notification.collapseId } : {}),
    }
    if (tokens.length === 1) {
      return fcm.send({
        to: tokens[0],
        ...fcmPayload,
      }, options.fcm)
    }
    const results = await fcm.sendMulticast(tokens, fcmPayload, options.fcm)
    // One result per token, in order, as the APNs and Expo paths give them, so
    // a caller can tell a dead token (404 UNREGISTERED) from a transient failure.
    const success = results.every(r => r.success)
    return {
      success,
      provider: 'fcm',
      message: `Sent to ${results.filter(r => r.success).length}/${results.length} devices`,
      data: { results },
    }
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

export function configureAPNS(config: apns.APNSConfig): void { apns.configure(config) }

/**
 * Update or end Live Activities while their app is suspended. `to` is an
 * activity's own push token; see `apns.sendLiveActivity`.
 */
export function sendLiveActivity(to: string | string[], update: apns.APNSLiveActivityUpdate, credentials?: apns.APNSConfig): Promise<PushResult> {
  return apns.sendLiveActivity(to, update, credentials)
}

export { craftActivityState, isUnregistered as isUnregisteredApplePush } from './drivers/apns'
export type { APNSConfig, APNSLiveActivityUpdate, APNSMessage, CraftActivityState } from './drivers/apns'
export { expo, fcm, apns }
