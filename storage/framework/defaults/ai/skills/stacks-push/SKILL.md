---
name: stacks-push
description: Use when implementing push notifications in Stacks - sending via Expo Push Service or Firebase Cloud Messaging (FCM v1 API), configuring push drivers, batch sending, multicast, topic subscriptions, push notification payloads, token validation, receipt checking, native APNs, or updating a Live Activity from the server. Covers @stacksjs/push.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Push Notifications

Push notification support with Expo Push Service and FCM (Firebase Cloud Messaging) drivers.

FCM is the v1 service account API only. The legacy server-key API was
decommissioned on 2024-06-20 and its endpoint answers 404, so a `serverKey` is
no longer a way to configure this driver and there is no fallback to it.

## Key Paths
- Core package: `storage/framework/core/push/src/`
- Types: `storage/framework/core/types/src/push.ts`

## Source Files
```
push/src/
├── index.ts              # send(), configureFCM(), configureExpo(), PushNotification type
└── drivers/
    ├── index.ts          # re-exports expo and fcm
    ├── expo.ts           # Expo Push Service driver
    └── fcm.ts            # FCM v1 API driver
```

## Main send() Function

```typescript
async function send(
  to: string | string[],
  notification: PushNotification,
  options?: SendOptions,
): Promise<PushResult>
```

Routes to the appropriate driver based on `options.driver` (default: `'expo'`).

- For **Expo**: Passes the notification directly to `expo.send()` with all fields mapped.
- For **FCM** with single token: Calls `fcm.send()` with notification mapped to `{ to, notification: { title, body }, data, priority }`.
- For **FCM** with multiple tokens: Calls `fcm.sendMulticast()` and returns an aggregated result with success count, and `data: { results }`, one per token in order, so a dead token (404 `UNREGISTERED`) can be told from a transient failure.
- FCM priority mapping: `'default'` is converted to `'normal'`; `'high'` and `'normal'` pass through. Unset means `high`, on Android and iOS alike.
- `data` is the same for every driver. FCM takes only strings, so a non-string value is sent as its JSON text (`{ orderId: 42 }` arrives as `"42"`).

## PushNotification Interface (index.ts)

```typescript
interface PushNotification {
  title?: string
  body: string                           // required
  data?: Record<string, any>
  badge?: number
  sound?: 'default' | null
  priority?: 'high' | 'normal' | 'default'
}
```

## PushResult Interface (from @stacksjs/types)

```typescript
interface PushResult {
  success: boolean
  provider: string          // 'expo' | 'fcm'
  message: string
  messageId?: string
  data?: Record<string, any>
}
```

## Types

```typescript
type PushDriver = 'expo' | 'fcm' | 'apns'

interface SendOptions {
  driver?: PushDriver       // default: 'expo'
  apns?: APNSConfig         // this send's own team/key/topic/sandbox; gaps come from config
  fcm?: FCMConfig           // this send's own project + service account (complete, or ignored)
}
```

## Expo Push Driver (expo.ts)

### ExpoPushMessage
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
```

### ExpoPushTicket
```typescript
interface ExpoPushTicket {
  id?: string
  status: 'ok' | 'error'
  message?: string
  details?: {
    error?: 'DeviceNotRegistered' | 'MessageTooBig' | 'MessageRateExceeded' | 'InvalidCredentials'
  }
}
```

### ExpoPushReceipt
```typescript
interface ExpoPushReceipt {
  status: 'ok' | 'error'
  message?: string
  details?: { error?: string }
}
```

### Functions

#### send()
```typescript
async function send(message: ExpoPushMessage): Promise<PushResult>
```

- Endpoint: `https://exp.host/--/api/v2/push/send`
- Validates tokens with `isExpoPushToken()` before sending; an invalid token
  is warned about via `log.warn()`, not sent, and counted as a failure
- Returns early with failure if no valid tokens remain
- Creates one payload entry per token (fans out `to` array into individual messages)
- Sends them in requests of at most 100, one after another: Expo refuses a
  larger request outright, so a send to 101 devices used to reach none. A
  refused request fails its own messages and the rest still go
- Default `sound: 'default'`, default `priority: 'high'`
- Returns `PushResult` with `data: { tickets }`: one ticket per token in `to`,
  in the same order, so each ticket can be matched to its token
- `success` is `true` only if zero tickets have `status: 'error'`
- `messageId` is the first ticket's `id` (if any)

#### isExpoPushToken()
```typescript
function isExpoPushToken(token: string): boolean
```
Validates token format: matches `Expo(nent)?PushToken[...]` pattern OR alphanumeric with hyphens/underscores.

#### getReceipts()
```typescript
async function getReceipts(ticketIds: string[]): Promise<Record<string, ExpoPushReceipt>>
```
Endpoint: `https://exp.host/--/api/v2/push/getReceipts`. Checks delivery status for previously sent notifications, asking 1000 IDs per request (Expo's limit) and merging the answers.

#### sendBatch()
```typescript
async function sendBatch(messages: ExpoPushMessage[], chunkSize?: number): Promise<PushResult[]>
```
Sends several messages, `chunkSize` (default 100) at a time: chunks sequentially, messages within a chunk in parallel via `Promise.all`. Each message's own tokens are split into requests of 100 by `send()`.

### Exports
- `send`, `sendBatch`, `getReceipts`, `isExpoPushToken` functions
- `Send` alias for `send`

## FCM Driver (fcm.ts)

One API: **v1** (`https://fcm.googleapis.com/v1/projects/{projectId}/messages:send`),
using a service account with an OAuth2 JWT. Everything needs `serviceAccount`
and `projectId`; nothing accepts a server key.

### FCMConfig
```typescript
interface FCMConfig {
  projectId?: string
  serviceAccount?: {
    clientEmail: string
    privateKey: string                  // PEM format
  }
}
```

### FCMMessage
```typescript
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
  data?: Record<string, unknown>        // sent as strings: a non-string value as its JSON text
  priority?: 'high' | 'normal'
  ttl?: number
  collapseKey?: string
}
```

### Functions

#### configure()
```typescript
function configure(options: FCMConfig): void
```
Sets module-level config. Called by `configureFCM()` from the main index.
Optional: anything it does not set is read from `config/services.ts` on each
send (see Configuration), and anything it does set wins.

#### send()
```typescript
async function send(message: FCMMessage): Promise<PushResult>
```
Requires `serviceAccount` and `projectId`. Without them it returns a failed
`PushResult` naming what is missing, rather than falling back - the legacy
endpoint it used to fall back to is gone.

**v1 API flow:**
1. Generates JWT with RS256 signing using the service account private key
2. Exchanges JWT for OAuth2 access token at `https://oauth2.googleapis.com/token`
3. Sends to `https://fcm.googleapis.com/v1/projects/{projectId}/messages:send`
4. Includes Android priority settings and APNS headers (`apns-priority: 10` for high, `5` for normal); an unset priority is high on both
5. Supports `to` (token), `topic`, or `condition` targeting

**JWT generation details:**
- Scope: `https://www.googleapis.com/auth/firebase.messaging`
- Algorithm: RS256 (RSASSA-PKCS1-v1_5 with SHA-256)
- Expiry: 1 hour
- Key imported via `crypto.subtle.importKey('pkcs8', ...)`

#### sendMulticast()
```typescript
async function sendMulticast(
  tokens: string[],
  message: Omit<FCMMessage, 'to'>,
): Promise<PushResult[]>
```
Sends individually to each token via `Promise.all`: the v1 API has no native
multicast, and the legacy API that did is decommissioned.

#### sendToTopic()
```typescript
async function sendToTopic(
  topic: string,
  message: Omit<FCMMessage, 'to' | 'topic'>,
): Promise<PushResult>
```
Convenience wrapper that sets the `topic` field and calls `send()`.

#### subscribeToTopic()
```typescript
async function subscribeToTopic(tokens: string[], topic: string): Promise<boolean>
```
`POST {FCM_V1_URL}/{projectId}/registrations/{token}/topicSubscriptions?topic_name={topic}`,
authenticated with the same OAuth token `send()` uses. Needs `serviceAccount` and
`projectId`; a legacy `serverKey` is not accepted. The v1 API acts on one
registration, so the batch is one request per token, and a 409 counts as success
because it means the subscription already exists.

It used to call `https://iid.googleapis.com/iid/v1:batchAdd`. Those Instance ID
endpoints stop serving on 2027-09-29 and admit no new projects from 2027-01-01
(stacksjs/stacks#2856).

#### unsubscribeFromTopic()
```typescript
async function unsubscribeFromTopic(tokens: string[], topic: string): Promise<boolean>
```
`DELETE {FCM_V1_URL}/{projectId}/registrations/{token}/topicSubscriptions/{topic}`.
The topic is a query parameter when subscribing and a path segment when
unsubscribing; that asymmetry is the API's.

### Exports
- `send`, `sendMulticast`, `sendToTopic`, `subscribeToTopic`, `unsubscribeFromTopic`, `configure`, `buildServiceAccountAssertion` functions
- `Send` alias for `send`

## Configuration

Set the env vars `config/services.ts` reads and both drivers pick them up on the
next send. No code is needed:

```bash
FCM_PROJECT_ID=my-firebase-project
FCM_CLIENT_EMAIL=firebase@project.iam.gserviceaccount.com
# Paste the key from the service account JSON as-is: its literal \n escapes
# are turned back into newlines.
FCM_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"

# Only needed once "enhanced push security" is on for the Expo project:
# Expo then rejects every send and receipt request without it.
EXPO_ACCESS_TOKEN=...
```

The values are read lazily, after the app's config has loaded, never at
import - a value captured at import would be the framework default.

`configureFCM()` / `configureExpo()` override config, for an app that keeps
credentials somewhere else:

```typescript
import { configureExpo, configureFCM } from '@stacksjs/push'

configureFCM({
  projectId: 'my-firebase-project',
  serviceAccount: {
    clientEmail: 'firebase@project.iam.gserviceaccount.com',
    privateKey: '-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----'
  }
})

configureExpo({ accessToken: '...' })
```

FCM access tokens are cached per service account until a minute before they
expire, so a multicast exchanges one token, not one per device.
`fcm.resetConfiguration()` drops both the configured credentials and the cache.

## Usage Examples

```typescript
import { send } from '@stacksjs/push'

// Expo (default driver)
await send('ExponentPushToken[xxxxxx]', {
  title: 'New Order',
  body: 'You have a new order #1234',
  data: { orderId: 1234 },
  badge: 1,
  sound: 'default',
  priority: 'high',
})

// Multiple Expo tokens
await send(
  ['ExponentPushToken[aaa]', 'ExponentPushToken[bbb]'],
  { title: 'Announcement', body: 'Maintenance at 3pm' },
)

// FCM single device
await send('fcm-device-token', notification, { driver: 'fcm' })

// FCM multiple devices
await send(
  ['token1', 'token2', 'token3'],
  { title: 'Alert', body: 'New message' },
  { driver: 'fcm' },
)
```

### Direct driver access
```typescript
import { expo, fcm } from '@stacksjs/push'

// Expo batch
await expo.sendBatch(messages, 100)

// Expo receipt check
const receipts = await expo.getReceipts(['ticket-id-1', 'ticket-id-2'])

// FCM topic
await fcm.sendToTopic('news', { notification: { title: 'Breaking', body: '...' } })

// FCM topic subscription
await fcm.subscribeToTopic(['token1', 'token2'], 'news')
await fcm.unsubscribeFromTopic(['token1'], 'news')
```

## Dependencies
- `@stacksjs/types` -- `PushResult`, `PushMessage`, `PushTicket`
- `@stacksjs/cli` -- `log` for info/warn/error logging
- Web Crypto API -- used by FCM for JWT signing (`crypto.subtle`)

## Gotchas
- Default driver is `'expo'`, not FCM
- Expo token validation accepts both `ExponentPushToken[...]` format and plain alphanumeric strings
- Expo `send()` fans out array tokens into individual payload entries (one per token)
- Expo default `sound` is `'default'` and default `priority` is `'high'` (set in the driver, not the main send)
- FCM `data` values must be `Record<string, string>` (strings only, not arbitrary JSON)
- FCM `send()` fails with a message naming the missing config rather than falling back; the legacy endpoint was decommissioned 2024-06-20 and answers 404
- FCM v1 API does not support native multicast -- `sendMulticast()` sends individually via `Promise.all`
- `subscribeToTopic()` and `unsubscribeFromTopic()` require `serviceAccount` + `projectId`, and throw on a `serverKey`-only config. They return a single boolean for the whole batch, so a partial failure reads as `false`; the per-token status is logged
- The v1 topic API takes the topic as a **query parameter** on subscribe and a **path segment** on unsubscribe
- The main `send()` converts `priority: 'default'` to `'normal'` for FCM
- Expo `sendBatch()` processes chunks sequentially but messages within each chunk in parallel
- FCM v1 JWT tokens expire after 1 hour -- a new token is generated for each `send()` call (no caching)
- FCM v1 includes both Android and APNS-specific priority headers automatically
- `badge` only works on iOS -- Android uses notification channels (set via `channelId` on Expo)
- `sound: null` sends a silent notification


## Browser Web Push

The separate browser subscription API exports `generateVapidKeys`,
`buildVapidHeaders`, `encryptPayload` and `sendWebPush`, plus
VapidKeys, WebPushSubscription, SendWebPushOptions and WebPushResult types.
Read `storage/framework/core/push/src/drivers/web-push.ts` before constructing
the subscription/options. It performs VAPID authorization and payload encryption
natively; it does not add a web-push value to `send(..., { driver })`, whose
choices remain Expo and FCM. The browser must supply its actual subscription.

Expo/FCM read credentials from `config/services.ts` when explicit configure
calls have not overridden them. Inspect structured PushResult success; a resolved
send does not imply final device receipt. Native notify's push fan-out defaults
to Expo; explicit FCM selection uses this package's direct send API.

Evidence: `core/push/tests/web-push.test.ts`,
`config-credentials.test.ts` and `fcm.test.ts`. These tests do not prove
live delivery to a registered physical device.

## Native Apple Push Notification Service (APNs)

Use `send(deviceToken, notification, { driver: 'apns' })` for the hexadecimal
Apple device tokens registered by Craft's iOS bridge. These are not FCM or
Expo tokens. TestFlight uses production APNs; development builds use sandbox.

`config/services.ts` supports `apns: { teamId, keyId, privateKey, topic,
sandbox }`, or call `configureAPNS()` with the same fields. Framework defaults
read APNS_TEAM_ID, APNS_KEY_ID, APNS_PRIVATE_KEY, APNS_TOPIC and
APNS_ENVIRONMENT (`production` or `sandbox`). Use a key enabled for APNs, not
an App Store Connect or Sign in with Apple key.

One server can send for several apps (a white-label app has its own bundle
ID, and one published on another team signs with that team's key): pass
`{ driver: 'apns', apns: { topic, teamId?, keyId?, privateKey? } }` per send.
Fields it sets win over `configureAPNS()` and `config/services.ts`; FCM takes
a complete `{ projectId, serviceAccount }` the same way, never mixed with the
configured project.

The driver uses HTTP/2, ES256 P-256 provider tokens, raw JOSE signatures and a
50-minute token cache per signing identity. Payloads are limited to 4096 bytes. A collapseId can
coalesce retries of one notification. Structured per-device results include
Apple's status, reason and request identifier. Success means Apple accepted
the request; it does not prove an alert appeared on a physical phone.

`notify` accepts `recipient.pushDriver` for explicit native APNs/FCM selection.
Evidence: `core/push/tests/apns.test.ts` exercises signatures, payloads and
HTTP/2 success/rejection responses against a local server.

## Live Activity updates (APNs)

A Live Activity started for remote updates has a push token of its own, and a
suspended app cannot update it. The server does, with `sendLiveActivity`:

```ts
import { craftActivityState, isUnregisteredApplePush, sendLiveActivity } from '@stacksjs/push'

const result = await sendLiveActivity(activityToken, {
  event: 'update',                      // or 'end'
  contentState: craftActivityState({    // the WHOLE state, never a patch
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

- `to` is the activity's push token (hex, longer than a device token), one or
  many. On the phone it comes from Craft: start the activity with
  `remoteUpdates: true`, then `liveActivity.pushToken(id)`. Tokens rotate, so
  the app sends it again when it changes.
- It sends `apns-push-type: liveactivity` to the topic
  `<bundle id>.push-type.liveactivity`. Keep `APNS_TOPIC` the bundle ID: the
  suffix is added. Team, key, private key and environment are the alert ones,
  and the third argument overrides them per send like `{ apns }` does.
- `contentState` is sent as given. ActivityKit decodes it into the app's
  `ContentState` and drops a push that does not decode, without an error
  anywhere. `craftActivityState()` builds the state `craft-native` activities
  decode: it fills the required `distanceMeters`, `durationSeconds` and
  `progress`, leaves `null` and `undefined` out and keeps two actions at most.
  Times in the envelope are seconds (a `Date` or a number); times inside a
  Craft state are milliseconds.
- `result.data.results` has one `{ success, status, reason }` per token in
  order. `isUnregisteredApplePush(entry)` is true for a 410 or `BadDeviceToken`:
  delete that token.
- Never send from the request that changed the data. Queue it, and treat
  missing APNs credentials (`success: false`, "APNs requires...") as nothing to
  do, not as a failure of the change.

Evidence: `core/push/tests/apns-live-activity.test.ts` checks the envelope,
headers, topic, per-token answers and the Craft state against a local HTTP/2
server. No test sends to Apple, and none proves an activity changed on a phone.
