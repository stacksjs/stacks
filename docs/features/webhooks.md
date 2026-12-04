---
title: Outbound Webhooks
description: Send signed, retried webhooks to your customers' endpoints, and verify them on the receiving side.
---
# Outbound Webhooks

`@stacksjs/notifications/webhooks` sends events to endpoints your customers
register: one queued delivery per subscribed endpoint, signed, retried with
backoff, and logged attempt by attempt. Endpoints that keep failing are
switched off.

## Declare your events

List the events your app sends in `config/notification.ts`:

```typescript
export default {
  // ...
  webhooks: {
    events: {
      'batch.completed': { description: 'A batch geocoding job finished.' },
      'usage.threshold': { description: 'Usage crossed 80% or 100% of the plan.' },
    },
    retentionDays: 30,
  },
} satisfies NotificationConfig
```

Once any are declared, an endpoint can subscribe only to those names (or `*`),
and `dispatchWebhook` throws for any other name, so a misspelt event fails
where it is written instead of quietly reaching nobody. `webhook.test` is
always allowed. With no events declared, any name made of letters, digits,
`.`, `_` and `-` works. `webhookEventCatalogue()` returns the list with its
descriptions, for a subscription form.

`maxAttempts`, `disableAfterFailures`, `timeoutMs` and `maxPayloadBytes` can be
set in the same block.

## Register an endpoint

```typescript
import { createWebhookEndpoint } from '@stacksjs/notifications/webhooks'

const { endpoint, secret } = await createWebhookEndpoint({ type: 'team', id: team.id }, {
  url: 'https://example.com/hooks/stacks',
  events: ['batch.completed', 'usage.threshold'], // or ['*']
})
```

Show `secret` to the customer once. It is stored encrypted with the app key,
because the sender needs the plaintext to sign each delivery.

The URL must be public HTTPS. Private, loopback and link-local addresses are
refused when the endpoint is registered and again at every delivery, since a
name can resolve to a different address later.

## Send an event

```typescript
import { dispatchWebhook } from '@stacksjs/notifications/webhooks'

await dispatchWebhook({ type: 'team', id: team.id }, 'batch.completed', { batchId: 42 }, {
  idempotencyKey: 'batch:42',
})
```

Each subscribed, active endpoint gets a `DeliverWebhookJob` on the `webhooks`
queue. With an `idempotencyKey`, sending the same event for the same owner
again does nothing, even when two sends race in different processes: each
endpoint's first attempt is claimed under an id derived from the key.

The body is a JSON envelope:

```json
{ "id": "msg_…", "type": "batch.completed", "created": 1800000000, "data": { "batchId": 42 } }
```

Every request carries these headers:

| Header | Value |
| --- | --- |
| `X-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">` |
| `X-Webhook-Id` | The message id. It stays the same across retries and redeliveries, so receivers can dedupe on it. |
| `X-Webhook-Event` | The event name |
| `X-Webhook-Attempt` | The attempt number, starting at 1 |

## Retries, limits and disabling

- A delivery succeeds on any 2xx answer. Anything else, a timeout or a refused
  address is a failed attempt. A failed attempt is retried after 30 seconds,
  then 2 minutes, then 8 minutes, and so on (×4 each time, capped at
  12 hours), for up to 8 attempts.
- An endpoint is disabled after 30 failed attempts in a row. A success resets
  the count. `enableWebhookEndpoint(id)` switches it back on. To tell its owner,
  register a handler; it runs once, when the endpoint is switched off, and not
  when an owner disables their own:

  ```ts
  import { onWebhookEndpointDisabled } from '@stacksjs/notifications/webhooks'

  onWebhookEndpointDisabled(async (endpoint) => {
    await mailTeam(endpoint.ownerId, `Webhooks to ${endpoint.url} were switched off: ${endpoint.disabledReason}`)
  })
  ```

  Deliveries run in the queue worker, which loads config but not your routes,
  so set the handler as `notification.webhooks.onEndpointDisabled` in
  `config/notification.ts` for it to run there too. Handlers get the endpoint
  without its secrets.
- Requests time out after 10 seconds, and redirects are not followed. A
  redirect counts as a failed attempt.
- Bodies over 256 KiB are refused when the event is sent. Send a reference the
  receiver can fetch instead.
- The first 2 KiB of each answer is kept with its attempt.

Set any of these in `notification.webhooks`, or at runtime with
`configureWebhooks({ maxAttempts, backoff, disableAfterFailures, timeoutMs, maxPayloadBytes })`.

## Manage endpoints

```typescript
import {
  deleteWebhookEndpoint,
  disableWebhookEndpoint,
  enableWebhookEndpoint,
  findWebhookDelivery,
  redeliverWebhook,
  rotateWebhookSecret,
  sendTestWebhook,
  updateWebhookEndpoint,
  webhookDeliveries,
  webhookEndpoints,
} from '@stacksjs/notifications/webhooks'

const endpoints = await webhookEndpoints({ type: 'team', id: team.id }) // oldest first
await updateWebhookEndpoint(endpoint.id, { url: 'https://example.com/v2/hooks', events: ['batch.completed'] })
await sendTestWebhook(endpoint.id) // a `webhook.test` event
const log = await webhookDeliveries(endpoint.id) // every attempt, newest first
await findWebhookDelivery(log[0].id) // one attempt, to check its endpoint before acting on it
await redeliverWebhook(log[0].id) // the same body, under the same message id
const { secret } = await rotateWebhookSecret(endpoint.id, { overlapSeconds: 86_400 })
await disableWebhookEndpoint(endpoint.id, 'Paused by the customer')
await enableWebhookEndpoint(endpoint.id)
await deleteWebhookEndpoint(endpoint.id) // the endpoint and its delivery log
```

A new URL is checked like a registration. A private, loopback or non-HTTPS URL
is refused with a `WebhookError` whose `code` is `invalid`, so a route answers
it with 422. During a rotation's overlap, each
delivery carries a `v1` signature for both secrets, so a receiver holding
either one accepts it. Deleting an endpoint removes its delivery log too, and
an attempt already queued for it is skipped.

These are the building blocks for your customer-facing routes: resolve the
owner from the signed-in user (their team, say), and call them with it. Check
that an endpoint id belongs to that owner before acting on it.

### In the dashboard

Operators manage every owner's endpoints under `/api/dashboard/webhooks`
(admin only outside local development):

| Route | Does |
| --- | --- |
| `GET /webhooks/events` | The declared event catalogue |
| `GET /webhooks/endpoints?owner_type=&owner_id=&status=` | Endpoints, newest first, paginated. Never the secrets. |
| `POST /webhooks/endpoints` | Register one: `owner_type`, `owner_id`, `url`, `events`. Answers the secret once. |
| `PATCH /webhooks/endpoints/{id}` | Change `url` or `events`, or set `status` to `active` or `disabled` |
| `POST /webhooks/endpoints/{id}/rotate` | A new secret, with `overlap_seconds` (default a day) |
| `POST /webhooks/endpoints/{id}/test` | Queue a `webhook.test` event |
| `GET /webhooks/endpoints/{id}/deliveries` | The delivery log, newest first |
| `POST /webhooks/deliveries/{id}/redeliver` | Send an attempt's body again |

### Models

`OutboundWebhookEndpoint` and `OutboundWebhookDelivery` map the
`outbound_webhook_endpoints` and `outbound_webhook_deliveries` tables, for
queries. They are prefixed so they never collide with an app's own
`WebhookEndpoint` model or `webhook_endpoints` table, such as one for
webhooks it receives:

```typescript
const failing = await OutboundWebhookEndpoint.where('status', 'disabled').get()
const recent = await OutboundWebhookDelivery.where('endpoint_id', endpoint.id).orderBy('created_at', 'desc').limit(20).get()
```

The secrets are hidden from serialised output, and every column is guarded:
write through the functions above, which check URLs, encrypt secrets and keep
the retry state consistent. Times are unix milliseconds. `buddy migrate`
creates both tables, and the store creates them on first use if you have not
migrated yet. The migration generator leaves them alone.

### Retention

Finished attempts older than `notification.webhooks.retentionDays` (30) are
deleted every day at 03:45 by the scheduler. Set it to `false` to keep them,
or run the prune yourself:

```bash
buddy webhooks:prune            # uses retentionDays
buddy webhooks:prune --days 7
```

`pruneWebhookDeliveries(days?)` does the same from code. Attempts still
pending are never pruned.

## Verify on the receiving side

```typescript
import { verifySignedWebhook } from '@stacksjs/security'

const raw = await request.text() // the exact bytes, before any JSON parsing
verifySignedWebhook(process.env.WEBHOOK_SECRET!, request.headers.get('x-signature')!, raw)
const event = JSON.parse(raw)
```

`verifySignedWebhook` throws `InvalidWebhookSignature` when the signature does
not match, including for a body that was changed, and when the timestamp is
more than five minutes off. Verify the raw body: re-serialised JSON will not
match. Answer 2xx quickly and do the work afterwards. A slow answer is a failed
attempt and will be retried.
