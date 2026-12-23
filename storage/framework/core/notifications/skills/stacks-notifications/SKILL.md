---
name: stacks-notifications
description: Use for multi-channel notifications (email, SMS, push, chat, database) and factories.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Notifications

Use `notify()` for multi-channel application fan-out and channel packages for provider-specific APIs. Keep the database inbox separate from the delivery log.

## Application Fan-Out (`notify`)

```typescript
import { ensureSuccessfulNotificationResults, notify } from '@stacksjs/notifications'

const results = await notify(
  { userId: 7, email: 'customer@example.com' },
  { subject: 'Order shipped', body: 'Your order is on its way.', data: { orderId: 42 } },
  ['email', 'database'],
)
// Throw on empty or partial failure when a queued worker must retry:
ensureSuccessfulNotificationResults(results)
```

`notify(recipient, payload, channels = ['email'], options = {})` returns `Promise<NotifyResult[]>` using `Promise.allSettled` (one channel failing never blocks others).

| Channel | Required recipient field | Native package / notes |
|---|---|---|
| `email` | `email` | `@stacksjs/email` (renders `body` through framework layout) |
| `sms` | `phone` | `@stacksjs/sms` (checks `sms_opt_outs` STOP gate) |
| `chat` | `chatRecipient` (bot token) / none (webhook) | `@stacksjs/chat` (`recipient.chatDriver` -> `config.notification.chat.default` -> Slack) |
| `database` | `userId` | Durable database notification inbox (`useDatabase()`) |
| `push` | `pushTokens` (`string \| string[]`) | `@stacksjs/push` (default Expo; override via `recipient.pushDriver`) |
| `broadcast` | `broadcastChannel` or `userId` | `@stacksjs/realtime` (`private-user.{userId}` or `notifications`, best-effort) |

Payload: `{ body, subject?, data?, action?, locale?, strings?, unsubscribe?, headers?, smsOptOut?, smsSender? }` (`NotificationAction` for action buttons). Chat maps `body` -> `ChatMessage.content` and `chatRecipient` -> `ChatMessage.to` (read `stacks-chat` for credentials).

## Operator Alerts

```typescript
import { alertOnFailure, sendAlert } from '@stacksjs/notifications'

// Mails config/notification.ts alerts.email and posts to alerts.discord.webhookUrl -> { mailed, posted, errors }
await sendAlert({ title: 'Queue stalled', detail: '12 jobs waiting > 10m', state: 'error' })
schedule.command('buddy report:send').dailyAt('02:30').onFailure(alertOnFailure('Nightly report'))
```

## Subpath Modules & Channel Factories

- `@stacksjs/notifications/templates` - pure localized message catalog (`createNotificationTemplates`, `defineNotificationTemplates`, `accountNotificationTemplates`, `commerceNotificationTemplates`, `subscriptionNotificationTemplates`).
- `@stacksjs/notifications/sequences` - pure multi-step journey timing with waits and quiet hours (`advanceSequence`, `sequenceTimeline`, `nextSendableTime`, `isQuietTime`).
- Factories: `useEmail(driver?)`, `useSMS(provider?)`, `useChat(driver?)`, `useDatabase()`, `usePush()`, `useBroadcast()`, `useNotification(type?, driver?)` / `notification()`.

## When to Read References

- Open [references/channels-and-routing.md](references/channels-and-routing.md) for preference filtering, STOP legal opt-outs, RFC 8058 marketing unsubscribe links/tokens, `payload.locale`/`payload.strings` frame localization, built-in EN/DE template catalog, sequence timing, and retry-safe `useDatabase()` inbox broadcasts.

## Gotchas

- Always check each `NotifyResult.success` (or call `ensureSuccessfulNotificationResults(results)` in queued workers): a resolved `notify()` never implies every channel succeeded, and provider acceptance is not a delivery receipt.
- SMS STOP opt-outs (`sms_opt_outs`) are **never** bypassed by `options.ignorePreferences: true` - only explicit `options.ignoreOptOut: true` (strictly for legally required notices) overrides STOP; email suppressions always follow `email.suppressionPolicy`.
- Always pass `idempotencyKey` (1-255 chars) to `useDatabase().send()` from jobs/retries so concurrent retries return the original row without duplicate `notifications.created` broadcasts.
- Pass the authenticated `userId` to single-row `markAsRead(id, userId)` and `deleteNotification(id, userId)` mutations so callers cannot alter another user's inbox row.
- `useDatabase()` stores `data` as a JSON string and uses `read_at === null` for unread; parse `data` on read and keep provider attempts in the separate delivery log (`recordNotificationDelivery`).
- `account_created` template carries a credential link: send it directly, never through a stored queue that persists the body.
