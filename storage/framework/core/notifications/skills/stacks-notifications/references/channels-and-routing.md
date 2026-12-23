# Notifications Preferences, Unsubscribe, Localization, Templates, and Sequences

## Contents
- [Preferences, STOP opt-outs, and delivery tracking](#preferences-stop-opt-outs-and-delivery-tracking)
- [Marketing unsubscribe links and SMS opt-out lines](#marketing-unsubscribe-links-and-sms-opt-out-lines)
- [Localized email/SMS frame (`payload.locale` and `payload.strings`)](#localized-emailsms-frame-payloadlocale-and-payloadstrings)
- [Localized message template catalog](#localized-message-template-catalog)
- [Sequences (waits and quiet hours)](#sequences-waits-and-quiet-hours)
- [Channel factories and database inbox](#channel-factories-and-database-inbox)
- [Sources and evidence](#sources-and-evidence)

## Preferences, STOP opt-outs, and delivery tracking

- When `userId` is set, `notify()` filters disabled channels via `notification_preferences` (absent preference allows the channel). `options.category` selects category preferences; global opt-outs still disable a channel even when a category opts in; omitting `category` reads global preferences only.
- `options.ignorePreferences: true` bypasses preference filtering for required transactional sends. If preferences cannot be read, `notify()` fails every channel on a categorized send (and sends uncategorized ones); `filterChannelsByPreferences` throws and `getNotificationPreferences` returns an empty map.
- **Legal STOP opt-outs are separate from preferences:** every SMS checks `sms_opt_outs` and fails with `"opted out (STOP)"` even when `ignorePreferences: true`. Only `options.ignoreOptOut: true` sends past STOP (strictly for legally mandated security/safety notices, never marketing or routine transactional texts; pass both flags if also bypassing preferences). Email suppression is enforced by the mailer via `email.suppressionPolicy` regardless of either flag.
- Preference helpers: `getNotificationPreferences`, `setNotificationPreference`, `bulkSetPreferences` (transactional, locks user row, atomic bulk save).
- Delivery tracking: every effective channel outcome is recorded via `recordNotificationDelivery(makeDeliveryRecord(...))`. Apply model-driven migrations before relying on persistence; inspect channel results rather than treating the delivery log as provider receipt proof.

## Marketing unsubscribe links and SMS opt-out lines

```ts
await notify(
  { userId, email },
  {
    subject,
    body,
    unsubscribe: notificationUnsubscribeLinks(userId, { notice: 'You get these because marketing email is on.' }),
  },
  ['email'],
  { category: 'marketing' },
)
```

- Adds footer notice, **Unsubscribe** (`url`, default `{APP_URL}/unsubscribe?token=`), **Email preferences** (`/settings`), plain-text link, and RFC 8058 headers `List-Unsubscribe: <oneClickUrl>` + `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (default `{APP_URL}/api/notifications/unsubscribe?token=`). `payload.headers` adds extra headers.
- Pure builders: `notificationEmailMessage`, `notificationEmailHtml`, `notificationEmailText`, `listUnsubscribeHeaders`.
- Tokens: `notificationUnsubscribeToken` / `parseNotificationUnsubscribeToken` (`base64url("{userId}:{channel}:{category}:{hmac}")`, signed with `APP_KEY`, non-expiring; turns off one channel+category preference, unlike `@stacksjs/email` permanent address suppression).
- Route handler helper: `unsubscribeWithToken(await unsubscribeTokenFromRequest(request))` (reads query string before JSON body; returns `null` -> answer 422). Ask confirmation on the web page so link scanners do not auto-unsubscribe.
- Marketing SMS (`notificationSmsBody`): appends `"Reply STOP to opt out."` (`payload.smsOptOut` replaces/adds it; `false` omits it). `payload.smsSender` prefixes `{sender}: ` (collapsed whitespace, max 30 chars, not duplicated if already present) when multiple businesses share a sending number. Wire inbound SMS for STOP persistence (`stacks-sms`).

## Localized email/SMS frame (`payload.locale` and `payload.strings`)

```ts
const language = user.locale // 'de', 'de-AT', 'en', ...
await notify({ userId, email }, { ...templates.render('order_receipt', variables, language), locale: language }, ['email'])
```

- Translates frame copy (transactional notice, copyright, marketing notice, Unsubscribe/Email preferences labels, default `"Open"` button label, marketing SMS opt-out line) and sets `<html lang>`.
- Built-in locales: `en` and `de` (`NOTIFICATION_FRAME_STRINGS`); fallback `de-AT` -> `de` -> `en`.
- Custom locales/overrides: `payload.strings` (`NotificationFrameStrings`: `automatedNotice`, `copyright`, `unsubscribeNotice`, `unsubscribe`, `preferences`, `action`, `smsOptOut`; `{app}` and `{year}` interpolated). `unsubscribe.notice` and `payload.smsOptOut` still take precedence.
- Helper: `notificationFrameStrings(locale, overrides)`. Custom `resources/emails/notification.stx` must read `lang`, `automatedNotice`, `copyrightNotice`, `unsubscribeLabel`, `preferencesLabel`, and pass `lang` to `<EmailLayout lang>`.

## Localized message template catalog

`@stacksjs/notifications/templates` (pure, browser-safe; also exported from root):

```ts
import {
  accountNotificationTemplates,
  commerceNotificationTemplates,
  createNotificationTemplates,
  defineNotificationTemplates,
  subscriptionNotificationTemplates,
} from '@stacksjs/notifications/templates'

const templates = createNotificationTemplates({
  ...accountNotificationTemplates({ resetPassword: '/forgot-password' }),
  ...commerceNotificationTemplates({ orders: '/purchases' }),
  ...subscriptionNotificationTemplates({ billing: '/billing' }),
  ...defineNotificationTemplates({ /* { copy: { en, de }, action?: { path, label: { en, de } } } */ }),
}, { baseUrl: () => process.env.APP_URL || '' })

const { subject, body, action } = templates.render('password_changed', { app: 'HQ', support_email }, locale)
```

- `{{name}}` placeholders (missing renders empty; button with missing path variable is dropped; absolute rendered paths are kept as-is). Locale fallback: exact -> base (`de-AT` -> `de`) -> `fallbackLocale`.
- Introspection: `templates.names`, `templates.has(name)`.
- Built-in EN+DE sets (transactional, send with `ignorePreferences: true`):
  - Account: `password_changed`, `email_changed`, `account_deleted`, `account_created` (carries credential link: send directly, never through a stored body queue)
  - Commerce: `order_receipt`, `order_refunded`, `new_sale`, `account_credit_added` (format `lines` with `receiptLinesText(lines, currency, locale)` from `@stacksjs/commerce/receipt-text`)
  - Subscription: `subscription_trial_ending`, `subscription_payment_failed`, `subscription_ended`

## Sequences (waits and quiet hours)

`@stacksjs/notifications/sequences` (pure; also exported from root) calculates due steps without sending or storing state:

```ts
import { advanceSequence, isQuietTime, nextSendableTime, sequenceTimeline } from '@stacksjs/notifications/sequences'

const quietHours = { start: '21:00', end: '08:00', timeZone: 'Europe/Berlin' }
const { run, next } = advanceSequence(steps, enrollment.step_index, new Date(), {
  quietHours,
  respectsQuietHours: step => step.type === 'email' || step.type === 'sms',
})
```

- Steps have `{ type, minutes? }`. `type: 'wait'` advances the due time (zero wait skipped). Non-wait steps respecting quiet hours are deferred via `nextSendableTime` (midnight-crossing + DST supported); `isQuietTime` checks one instant; `sequenceTimeline(steps, start, options)` previews dates. Consent/STOP still happen in the sender.

## Channel factories and database inbox

### Channel factories
- `useEmail(driver?)` - Mail singleton / `config/email.ts` (unknown drivers warn and fall back)
- `useSMS()` / `useSMS('twilio' | 'vonage')` - configured SMS facade or explicit provider
- `useChat(driver?)` - Slack (default), Discord, or Teams (`msTeams` in `config.notification.chat.default`; unknown drivers throw)
- `useDatabase()` - `DatabaseNotificationDriver`
- `usePush()` / `useBroadcast()` - push namespace and broadcast driver
- `useNotification(type?, driver?)` / `notification()` - older selector for `email | sms | chat | database` only (use `notify()` or dedicated factories for push/broadcast)

### Database inbox & live retry-safe broadcasts
```ts
import { useDatabase } from '@stacksjs/notifications'

const inbox = useDatabase()
await inbox.send({ userId: 7, type: 'order.shipped', data: { orderId: 42 }, idempotencyKey: 'order-42-shipped' })
const unread = await inbox.getUnreadNotifications(7)
const count = await inbox.unreadCount(7)
await inbox.markAllAsRead(7)
```

- Also available: `getUserNotifications(userId)`, `markAsRead(id, userId?)`, `deleteNotification(id, userId?)`, `deleteAllNotifications(userId)`. Always supply authenticated `userId` on single-row mutations to enforce ownership.
- Rows: `id`, `user_id`, `type`, `data` (JSON string), `read_at` (`null` = unread), `created_at`, `updated_at`. Keep the native `Notification` model aligned with `database/src/notification-tables.ts`.
- `idempotencyKey` (1-255 chars) uses `uuid` + recipient row lock so concurrent retries return the original row without duplicate broadcasts.
- New inbox rows broadcast `notifications.created` with `{ id }` on `notificationChannel(userId)` (`private-user.{id}`) after transaction commit (no message body; pass `broadcast: false` to suppress).

## Sources and evidence

- Core sources: `storage/framework/core/notifications/src/index.ts`, `preferences.ts`, `delivery.ts`, `drivers/database.ts`, `frame-strings.ts` (query builder: `bun-query-builder`).
- Tests: `notifications.test.ts`, `delivery-tracking.test.ts`, `sequences.test.ts`, `broadcast.test.ts`, `email-body.test.ts`, `frame-locale.test.ts`. Provider status: `config/src/capabilities.ts`.
