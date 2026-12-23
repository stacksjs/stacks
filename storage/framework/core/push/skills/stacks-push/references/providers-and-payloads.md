# Push Providers, Payloads, and Live Activities Reference

## Contents
- [Expo Push driver (`expo.ts`)](#expo-push-driver-expots)
- [FCM v1 driver (`fcm.ts`)](#fcm-v1-driver-fcmts)
- [Configuration and credential overrides](#configuration-and-credential-overrides)
- [Usage examples](#usage-examples)
- [Browser Web Push](#browser-web-push)
- [Native Apple Push Notification Service (APNs)](#native-apple-push-notification-service-apns)
- [Live Activity updates (APNs)](#live-activity-updates-apns)

## Expo Push driver (`expo.ts`)

### Types
```typescript
interface ExpoPushMessage {
  to: string | string[]
  title?: string
  body: string
  data?: Record<string, any>
  sound?: 'default' | null
  badge?: number
  channelId?: string         // Android notification channel
  priority?: 'default' | 'normal' | 'high'
  ttl?: number               // time-to-live in seconds
}

interface ExpoPushTicket {
  id?: string
  status: 'ok' | 'error'
  message?: string
  details?: {
    error?: 'DeviceNotRegistered' | 'MessageTooBig' | 'MessageRateExceeded' | 'InvalidCredentials'
  }
}

interface ExpoPushReceipt {
  status: 'ok' | 'error'
  message?: string
  details?: { error?: string }
}
```

### Functions & exports
Exports: `send`, `sendBatch`, `getReceipts`, `isExpoPushToken`, plus `Send` alias for `send`.

- `send(message: ExpoPushMessage): Promise<PushResult>`:
  - Endpoint: `https://exp.host/--/api/v2/push/send`.
  - Validates tokens with `isExpoPushToken()` before sending; invalid tokens warn via `log.warn()`, are not sent, and count as failures. Returns early with failure if no valid tokens remain.
  - Fans out `to` array into individual payload entries (one per token) and sends in sequential requests of at most 100 (Expo refuses larger batches outright; a refused chunk fails its own messages while remaining chunks still go).
  - Defaults: `sound: 'default'`, `priority: 'high'`.
  - Returns `PushResult` with `data: { tickets }` (one ticket per token in `to` order); `success` is `true` only when zero tickets have `status: 'error'`; `messageId` is the first ticket's `id`.
- `isExpoPushToken(token: string): boolean`: matches `Expo(nent)?PushToken[...]` or alphanumeric with hyphens/underscores.
- `getReceipts(ticketIds: string[]): Promise<Record<string, ExpoPushReceipt>>`: `https://exp.host/--/api/v2/push/getReceipts`, chunking 1000 IDs per request and merging results.
- `sendBatch(messages: ExpoPushMessage[], chunkSize?: number): Promise<PushResult[]>`: chunks sequentially (default 100), messages within a chunk in parallel via `Promise.all`.

## FCM v1 driver (`fcm.ts`)

One API: **v1** (`https://fcm.googleapis.com/v1/projects/{projectId}/messages:send`), using a service account with an OAuth2 JWT. Everything requires `serviceAccount` and `projectId`; nothing accepts a legacy `serverKey` (decommissioned 2024-06-20, returns 404).

### Types
```typescript
interface FCMConfig {
  projectId?: string
  serviceAccount?: {
    clientEmail: string
    privateKey: string                  // PEM format
  }
}

interface FCMMessage {
  to?: string                           // single device token
  topic?: string                        // topic name
  condition?: string                    // topic condition expression
  notification?: {
    title: string
    body: string
    icon?: string
    image?: string
    sound?: string
    badge?: string
    clickAction?: string
    tag?: string
  }
  data?: Record<string, unknown>        // sent as strings: non-string values serialized as JSON text
  priority?: 'high' | 'normal'
  ttl?: number
  collapseKey?: string
}
```

### Functions & exports
Exports: `send`, `sendMulticast`, `sendToTopic`, `subscribeToTopic`, `unsubscribeFromTopic`, `configure`, `buildServiceAccountAssertion`, `resetConfiguration`, plus `Send` alias for `send`.

- `configure(options: FCMConfig): void`: sets module-level overrides (called by `configureFCM()`); unset fields fall back to `config/services.ts` lazily on each send.
- `send(message: FCMMessage): Promise<PushResult>`: fails naming missing fields if `serviceAccount` or `projectId` is absent.
  - v1 flow: generates RS256 JWT (`RSASSA-PKCS1-v1_5` + SHA-256 via `crypto.subtle.importKey('pkcs8', ...)`, scope `https://www.googleapis.com/auth/firebase.messaging`, 1h expiry), exchanges at `https://oauth2.googleapis.com/token` (cached per service account until 1 minute before expiry), and posts to `https://fcm.googleapis.com/v1/projects/{projectId}/messages:send`.
  - Sets Android priority and APNS headers (`apns-priority: 10` for high, `5` for normal; unset defaults to high on both). Supports `to`, `topic`, or `condition`.
- `sendMulticast(tokens: string[], message: Omit<FCMMessage, 'to'>): Promise<PushResult[]>`: sends individually via `Promise.all` (v1 has no native multicast).
- `sendToTopic(topic: string, message: Omit<FCMMessage, 'to' | 'topic'>): Promise<PushResult>`: sets `topic` and delegates to `send()`.
- `subscribeToTopic(tokens: string[], topic: string): Promise<boolean>`: `POST {FCM_V1_URL}/{projectId}/registrations/{token}/topicSubscriptions?topic_name={topic}` (one request per token; HTTP 409 counts as success). Replaces legacy `https://iid.googleapis.com/iid/v1:batchAdd` (deprecated 2027).
- `unsubscribeFromTopic(tokens: string[], topic: string): Promise<boolean>`: `DELETE {FCM_V1_URL}/{projectId}/registrations/{token}/topicSubscriptions/{topic}` (topic is a query parameter on subscribe, path segment on unsubscribe). Both return a single boolean for the whole batch and log per-token status.

## Configuration and credential overrides

Set env vars read lazily by `config/services.ts` (never captured at import time):

```bash
FCM_PROJECT_ID=my-firebase-project
FCM_CLIENT_EMAIL=firebase@project.iam.gserviceaccount.com
# Literal \n escapes in PEM keys are converted back to newlines
FCM_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"

# Required only when Expo "enhanced push security" is enabled
EXPO_ACCESS_TOKEN=...

# APNs
APNS_TEAM_ID=...
APNS_KEY_ID=...
APNS_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
APNS_TOPIC=com.example.app
APNS_ENVIRONMENT=production   # or sandbox
```

Programmatic overrides:
```typescript
import { configureAPNS, configureExpo, configureFCM, fcm } from '@stacksjs/push'

configureFCM({
  projectId: 'my-firebase-project',
  serviceAccount: {
    clientEmail: 'firebase@project.iam.gserviceaccount.com',
    privateKey: '-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----',
  },
})
configureExpo({ accessToken: '...' })
configureAPNS({ teamId: '...', keyId: '...', privateKey: '...', topic: 'com.example.app', sandbox: false })
fcm.resetConfiguration() // clears configured credentials and OAuth token cache
```

## Usage examples

```typescript
import { expo, fcm, send } from '@stacksjs/push'

// Expo (default driver)
await send('ExponentPushToken[xxxxxx]', {
  title: 'New Order',
  body: 'You have a new order #1234',
  data: { orderId: 1234 },
  badge: 1,
  sound: 'default',
  priority: 'high',
})

// Multiple Expo or FCM tokens
await send(['ExponentPushToken[aaa]', 'ExponentPushToken[bbb]'], { title: 'Announcement', body: 'Maintenance at 3pm' })
await send('fcm-device-token', notification, { driver: 'fcm' })
await send(['token1', 'token2', 'token3'], { title: 'Alert', body: 'New message' }, { driver: 'fcm' })

// Direct driver helpers
await expo.sendBatch(messages, 100)
const receipts = await expo.getReceipts(['ticket-id-1', 'ticket-id-2'])
await fcm.sendToTopic('news', { notification: { title: 'Breaking', body: '...' } })
await fcm.subscribeToTopic(['token1', 'token2'], 'news')
await fcm.unsubscribeFromTopic(['token1'], 'news')
```

## Browser Web Push

Separate browser subscription API exporting `generateVapidKeys`, `buildVapidHeaders`, `encryptPayload`, and `sendWebPush`, plus `VapidKeys`, `WebPushSubscription`, `SendWebPushOptions`, and `WebPushResult`. Read `storage/framework/core/push/src/drivers/web-push.ts` before building subscriptions/options. It performs VAPID auth and payload encryption natively; it is not a `send(..., { driver })` value (which stays `'expo' | 'fcm' | 'apns'`). The browser must supply its real subscription.

Evidence: `core/push/tests/web-push.test.ts`, `config-credentials.test.ts`, and `fcm.test.ts` (none prove live delivery to a physical device).

## Native Apple Push Notification Service (APNs)

Use `send(deviceToken, notification, { driver: 'apns' })` for hex Apple device tokens registered by Craft's iOS bridge (not Expo or FCM tokens). TestFlight uses production APNs; development builds use sandbox.

- Config: `config/services.ts` `apns: { teamId, keyId, privateKey, topic, sandbox }` or `configureAPNS()`. Use an APNs-enabled key (not App Store Connect or Sign in with Apple).
- Multi-app / white-label per-send override: `{ driver: 'apns', apns: { topic, teamId?, keyId?, privateKey? } }`. Per-send fields override `configureAPNS()` and `config/services.ts`. FCM takes a complete `{ projectId, serviceAccount }` the same way (never mixed with the configured project).
- Transport: HTTP/2, ES256 P-256 provider tokens, raw JOSE signatures, 50-minute token cache per signing identity, 4096-byte payload limit, optional `collapseId`. Per-device results include Apple's status, reason, and request ID.
- `notify` accepts `recipient.pushDriver` for explicit native APNs/FCM selection.
- Evidence: `core/push/tests/apns.test.ts`.

## Live Activity updates (APNs)

A Live Activity started with `remoteUpdates: true` has its own rotating push token (`liveActivity.pushToken(id)` in Craft). Update or end it from the server with `sendLiveActivity`:

```typescript
import { craftActivityState, isUnregisteredApplePush, sendLiveActivity } from '@stacksjs/push'

const result = await sendLiveActivity(activityToken, {
  event: 'update',                      // or 'end'
  contentState: craftActivityState({    // full state, never a patch
    status: 'Heading your way',
    detail: 'Arrives 12:20-12:30 PM',
    steps: 5, step: 4, stepProgress: 0.5,
    trailingText: '8 min',
  }),
  staleDate: new Date(Date.now() + 30 * 60_000),
  // timestamp (default now), dismissalDate (with 'end'), alert, relevanceScore,
  // priority: 'high' (default, budgeted by Apple) | 'normal'
})
```

- Sends `apns-push-type: liveactivity` to `<bundle id>.push-type.liveactivity` (keep `APNS_TOPIC` as the plain bundle ID; the suffix is added automatically). Third argument overrides APNs credentials per send.
- ActivityKit silently drops payloads that fail to decode. `craftActivityState()` fills required `distanceMeters`, `durationSeconds`, and `progress`, strips `null`/`undefined`, and caps at two actions. Envelope times are seconds (`Date` or number); Craft state times are milliseconds.
- `result.data.results` returns `{ success, status, reason }` per token in order; delete tokens where `isUnregisteredApplePush(entry)` is true (HTTP 410 or `BadDeviceToken`).
- Queue updates instead of sending inline in request handlers; treat missing APNs credentials (`success: false`, `"APNs requires..."`) as a no-op rather than failing the business mutation.
- Evidence: `core/push/tests/apns-live-activity.test.ts`.
