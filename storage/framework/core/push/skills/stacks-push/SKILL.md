---
name: stacks-push
description: Use for push notifications - Expo Push, FCM v1, APNs, Live Activities, batch/multicast, topics, and receipts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Push Notifications

Multi-driver push notifications via Expo Push Service (default), FCM v1 (service account OAuth2 only; legacy `serverKey` was decommissioned 2024-06-20), native APNs (HTTP/2 + Live Activities), and separate browser Web Push (VAPID).

## Key Paths

- Core package: `storage/framework/core/push/src/` (`index.ts`, `drivers/expo.ts`, `drivers/fcm.ts`, `drivers/apns.ts`, `drivers/web-push.ts`)
- Types: `storage/framework/core/types/src/push.ts` (`PushResult`, `PushMessage`, `PushTicket`)
- Config: `config/services.ts` (read lazily on each send; never captured at import)

## Core API

```typescript
import { send } from '@stacksjs/push'

type PushDriver = 'expo' | 'fcm' | 'apns'

interface PushNotification {
  title?: string
  body: string
  data?: Record<string, any>
  badge?: number
  sound?: 'default' | null
  priority?: 'high' | 'normal' | 'default'
}

interface SendOptions {
  driver?: PushDriver       // default: 'expo'
  apns?: APNSConfig         // per-send team/key/topic/sandbox override
  fcm?: FCMConfig           // complete per-send project + service account
}

interface PushResult {
  success: boolean
  provider: string          // 'expo' | 'fcm' | 'apns'
  message: string
  messageId?: string
  data?: Record<string, any>
}

const result = await send(to, notification, options)
```

Driver dispatch behavior:
- **Expo (default):** routes to `expo.send()`, fans out token arrays in sequential chunks of 100, returns `data: { tickets }` in input token order.
- **FCM (`driver: 'fcm'`):** single token calls `fcm.send()`; arrays call `fcm.sendMulticast()` and return `data: { results }` in token order (to distinguish 404 `UNREGISTERED` from transient errors). Converts `priority: 'default'` to `'normal'` (unset defaults to `'high'` on Android and iOS); serializes non-string `data` values as JSON strings.
- **APNs (`driver: 'apns'`):** hex Apple device tokens from Craft's iOS bridge over HTTP/2 with ES256 P-256 tokens (50-min cache, 4096-byte payload cap). Use `sendLiveActivity` + `craftActivityState` + `isUnregisteredApplePush` for Live Activities.
- **Browser Web Push:** separate API (`generateVapidKeys`, `buildVapidHeaders`, `encryptPayload`, `sendWebPush`), not a `driver` option on `send()`.

## Quick Exports

- Root: `send`, `configureFCM`, `configureExpo`, `configureAPNS`, `expo`, `fcm`, `sendLiveActivity`, `craftActivityState`, `isUnregisteredApplePush`, `generateVapidKeys`, `buildVapidHeaders`, `encryptPayload`, `sendWebPush`
- `expo`: `send` (`Send`), `sendBatch`, `getReceipts`, `isExpoPushToken`
- `fcm`: `send` (`Send`), `sendMulticast`, `sendToTopic`, `subscribeToTopic`, `unsubscribeFromTopic`, `configure`, `resetConfiguration`, `buildServiceAccountAssertion`
- Dependencies: `@stacksjs/types`, `@stacksjs/cli` (`log`), Web Crypto (`crypto.subtle`)

## When to Read References

- Open [references/providers-and-payloads.md](references/providers-and-payloads.md) for Expo/FCM/APNs/Live Activity interfaces, env var names (`FCM_*`, `EXPO_ACCESS_TOKEN`, `APNS_*`), topic subscription endpoints, Web Push VAPID details, and full usage examples.

## Gotchas

- Default driver is `'expo'`, not `'fcm'`; `notify` push fan-out also defaults to Expo unless `recipient.pushDriver` is set.
- FCM v1 requires `serviceAccount` + `projectId` (cached per service account until 1 min before the 1h expiry; `fcm.resetConfiguration()` clears credentials and cache). Legacy `serverKey` is rejected because Google decommissioned it.
- FCM `data` is transmitted as strings; non-string values are JSON-stringified automatically (`{ orderId: 42 }` arrives as `"42"`).
- FCM v1 has no native multicast (`sendMulticast()` uses `Promise.all`) and topic endpoints are asymmetric: `subscribeToTopic()` takes `topic_name` as a query param while `unsubscribeFromTopic()` takes `{topic}` as a path segment; both return a single boolean for the whole batch.
- Expo `send()` defaults `sound: 'default'` and `priority: 'high'` (pass `sound: null` for silent pushes); `badge` is iOS-only (Android uses `channelId`).
- Live Activity pushes must send the **entire** `contentState` (never a patch) to `<bundle id>.push-type.liveactivity` (keep `APNS_TOPIC` as the plain bundle ID), and should be queued rather than sent inline.
- Inspect structured `PushResult.success` and per-token results: provider acceptance never proves final delivery on a physical device.
