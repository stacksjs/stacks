import { log } from '@stacksjs/cli'
import { config as appConfig, notification as _notification } from '@stacksjs/config'
import type { QueueConnectionName } from '@stacksjs/queue'
import type { ChatMessage, ChatResult, EmailMessage, EmailResult, NotificationOptions, SmsMessage, SmsSendResult } from '@stacksjs/types'
import { mail } from '@stacksjs/email'
import { chat, email, push, sms } from './drivers'
import { BroadcastNotificationDriver } from './drivers/broadcast'
import { DatabaseNotificationDriver } from './drivers/database'
import { makeDeliveryRecord, recordNotificationDelivery } from './delivery'
import {
  type NotificationAction,
  type NotificationEmailTemplate,
  type NotificationFieldsInput,
  type NotificationFrameLocale,
  type NotificationLevel,
  type NotificationUnsubscribe,
  notificationEmailMessage,
  notificationSmsBody,
} from './email-body'
import { filterChannelsByPreferences, type NotificationCategory } from './preferences'
import type { NotificationLocale } from './frame-strings'
import {
  assertCount,
  assertNothingSent,
  assertNotSentTo,
  assertSentOnDemand,
  assertSentTo,
  assertSentToTimes,
  fakeNotifications,
  isNotificationsFaked,
  recordFakeNotification,
  restoreNotifications,
  sentNotifications,
} from './testing'

const config = _notification as NotificationOptions | undefined

export { alertBody, alertDestinations, alertHtml, alertOnFailure, alertSubject, sendAlert } from './alerts'
export type { Alert, AlertDestinations, AlertOnFailureOptions, AlertResult, AlertState, SendAlertDeps } from './alerts'

export type NotificationChannel = 'email' | 'sms' | 'chat' | 'database' | 'push' | 'broadcast'

export type ChatNotificationDriver = 'slack' | 'discord' | 'teams'

export type SmsNotificationDriver = 'twilio' | 'vonage'

export type EmailNotificationDriver =
  | 'ses'
  | 'smtp'
  | 'postmark'
  | 'resend'
  | 'mailgun'
  | 'sendgrid'
  | 'log'
  | 'array'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

/** Optional flags accepted by {@link notify}. */
export interface NotifyOptions {
  /**
   * Skip the user-preference filter (the `notification_preferences` rows,
   * including category unsubscribes). Use for transactional notifications a
   * user cannot switch off in the app (password resets, security alerts,
   * billing failures). It does NOT bypass legal opt-outs: a phone that texted
   * STOP still gets nothing unless {@link NotifyOptions.ignoreOptOut} is set.
   * Default: `false`.
   */
  ignorePreferences?: boolean
  /**
   * Send to a recipient who has legally opted out (a phone that texted STOP,
   * recorded in `sms_opt_outs`). Only for messages the law requires you to
   * send whatever the person's consent, such as a mandated security or
   * safety notice. Never set it for marketing or ordinary transactional
   * mail: carriers filter senders that keep texting after STOP. It does not
   * skip the preference filter; pass `ignorePreferences` as well for that.
   * Email suppression is enforced by the mailer itself, through
   * `email.suppressionPolicy`. Default: `false`.
   */
  ignoreOptOut?: boolean
  /**
   * Optional preference category — passed to the preferences lookup so
   * users can opt out of, e.g., `marketing` while staying opted in to
   * `system`. Ignored when `ignorePreferences` is true.
   *
   * A categorized send is one a person can unsubscribe from, so when the
   * preferences cannot be read it is not sent: each channel's result fails
   * with the lookup error, and the send can be retried later. An
   * uncategorized send goes out anyway.
   */
  category?: NotificationCategory
  /**
   * Queue name to dispatch on when using `notifyQueue` / `notifyLater` or
   * `payload.shouldQueue`. Defaults to `'notifications'`.
   */
  queue?: string
  /**
   * Queue connection name (e.g. `'redis'`, `'sqs'`).
   */
  connection?: QueueConnectionName
  /**
   * Per-channel queue routing map, e.g. `{ email: 'emails', sms: 'sms' }`.
   */
  viaQueues?: Partial<Record<NotificationChannel, string>>
  /**
   * Delay in seconds before processing a queued notification.
   */
  delay?: number
  /**
   * Bypass `payload.shouldQueue` and deliver synchronously immediately.
   */
  immediate?: boolean
}

export type NotifyQueueOptions = NotifyOptions

/**
 * Contract for recipients that declare a preferred locale (Laravel
 * `HasLocalePreference` parity). When `payload.locale` is omitted,
 * `notify()` automatically resolves `recipient.preferredLocale?.()`
 * or `recipient.locale`.
 */
export interface HasLocalePreference {
  locale?: NotificationLocale
  preferredLocale?: () => NotificationLocale | undefined | Promise<NotificationLocale | undefined>
}

/** Minimal transport contract used by `notify()` — anything that exposes a
 *  `send(EmailMessage)` returning an `EmailResult` works (the @stacksjs/email
 *  Mail singleton, a per-test LogEmailDriver, a custom mock, etc.). */
export interface EmailTransport {
  send: (message: EmailMessage) => Promise<EmailResult>
}

/**
 * What `notify()` sends. `locale` (and `strings`, from
 * {@link NotificationFrameLocale}) put the frame in the reader's language: the
 * email's footer, unsubscribe links and default button label, and a marketing
 * text's opt-out line. The subject and body are sent as given.
 */
export interface NotificationPayload extends NotificationFrameLocale {
  emailTemplate?: NotificationEmailTemplate
  subject?: string
  /** Subtle muted kicker rendered above the email heading. */
  eyebrow?: string
  /** Semantic severity/tone that tints the top accent bar, badge, and CTA. */
  level?: NotificationLevel
  /** Optional status pill shown in the brand header (e.g. "ALERT", "RESOLVED"). */
  badge?: string
  /** Explicit accent hex colour overriding the level/app default. */
  accentColor?: string
  body: string
  /** Structured key-value metadata rows rendered cleanly in the email and text fallback. */
  fields?: NotificationFieldsInput
  /** Optional multi-line monospace block (stack trace, log tail, error output). */
  codeBlock?: string
  /** Optional uppercase label above `codeBlock`. */
  codeLabel?: string
  /** Optional contextual note shown below the CTA. */
  footerNote?: string
  data?: Readonly<Record<string, unknown>>
  /** Where the notification leads. Emailed as a button under the body. */
  action?: NotificationAction
  /**
   * Unsubscribe links for a marketing notification. The email's footer says
   * why it came and links to `url` (and `preferencesUrl`), the text part
   * spells the link out, and the email carries `List-Unsubscribe` (plus
   * `List-Unsubscribe-Post` when `oneClickUrl` is set). Build one per person
   * with `notificationUnsubscribeLinks(userId)`.
   */
  unsubscribe?: NotificationUnsubscribe
  /** Extra email headers. Values with line breaks are dropped by the mailer. */
  headers?: Readonly<Record<string, string>>
  /**
   * The opt-out line a text ends with. A `marketing` text gets
   * "Reply STOP to opt out." by default (in the payload's `locale`); a string
   * replaces it (and adds it to other categories), `false` leaves it out.
   */
  smsOptOut?: string | false
  /**
   * Who a text is from, put first as `{smsSender}: `. Use it whenever several
   * businesses share one sending number (a platform texting for its tenants),
   * so the person can tell them apart. Cut to 30 characters.
   */
  smsSender?: string
  /**
   * When `true`, `notify()` automatically queues delivery via `notifyQueue()`
   * instead of sending synchronously.
   */
  shouldQueue?: boolean
  /** Default queue name when queued. */
  queue?: string
  /** Queue connection name when queued. */
  connection?: QueueConnectionName
  /**
   * Per-channel queue mapping (either a plain object or a method returning
   * a map, e.g. `viaQueues: { email: 'emails', sms: 'sms' }`).
   */
  viaQueues?: Partial<Record<NotificationChannel, string>> | (() => Partial<Record<NotificationChannel, string>>)
  /** Optional delay in seconds when queued. */
  delay?: number
}

export interface NotificationRecipient extends HasLocalePreference {
  /** Optional generic entity identifier (for matching in `Notification.fake()`). */
  id?: string | number
  email?: string
  phone?: string
  /**
   * The channel or user a bot-token chat send posts to. Leave it out for a
   * webhook, whose URL already says where the message goes.
   */
  chatRecipient?: string | readonly string[]
  /**
   * Which chat transport carries the `chat` channel. Defaults to
   * `config.notification.chat.default`, then Slack.
   */
  chatDriver?: ChatNotificationDriver
  userId?: number
  /**
   * Device token(s) for the push channel — Expo tokens
   * (`ExponentPushToken[...]`) or raw FCM registration IDs. A single
   * recipient can have multiple tokens registered (one per device); pass
   * an array and the push driver fans out (multicast on FCM, batch
   * receipts on Expo). Required when `'push'` is in the channel list,
   * same way `email` / `phone` are required for their channels.
   */
  pushTokens?: string | readonly string[]
  /** Match the token issuer; native Apple tokens require apns. Defaults to Expo. */
  pushDriver?: import('@stacksjs/push').PushDriver
  /**
   * WebSocket channel name for the `broadcast` notification channel
   * (stacksjs/stacks#669). When omitted, the driver derives a default:
   * `private-user.{userId}` if `userId` is set, otherwise the public
   * `notifications` channel.
   */
  broadcastChannel?: string
}

export type NotifyResult<C extends NotificationChannel = NotificationChannel> =
  | { channel: C, success: true, error?: undefined }
  | { channel: C, success: false, error?: Error }

export function ensureSuccessfulEmailResult(result: EmailResult): void {
  if (!result.success)
    throw new Error(result.message || `Email delivery failed through ${result.provider || 'the configured provider'}.`)
}

/** Require at least one delivered channel and surface partial fan-out failure. */
export function ensureSuccessfulNotificationResults(results: readonly NotifyResult[]): void {
  if (!results.length) throw new Error('No notification channels were delivered')

  const failures = results.filter(result => !result.success)

  if (failures.length) {
    const errors = failures.map(result => result.error instanceof Error ? result.error : new Error(`Notification delivery failed through ${result.channel}`))
    if (errors.length === 1) throw errors[0]

    throw new AggregateError(errors, errors.map(error => error.message).join('; '))
  }
}

function ensureSuccessfulProviderResult(result: { success: boolean, message?: string, error?: string }): void {
  if (!result.success) throw new Error(result.error || result.message || 'Notification provider rejected delivery')
}

export interface ChatTransport {
  send: (message: ChatMessage) => Promise<ChatResult>
}

/**
 * The chat transport `config/notification.ts` names (`chat.default`), read
 * when a notification is sent; `msTeams` is the Teams driver. Declared and
 * typed but read by nothing before, so `notify()` used Slack whatever an app
 * configured, and an app on Discord or Teams could not get a chat
 * notification at all.
 */
export function configuredChatDriver(): ChatNotificationDriver | undefined {
  const configured = (appConfig as { notification?: NotificationOptions }).notification?.chat?.default
  if (configured === 'msTeams')
    return 'teams'
  if (configured === 'slack' || configured === 'discord' || configured === 'teams')
    return configured

  return undefined
}

export function useChat(driver?: ChatNotificationDriver): ChatTransport {
  const resolvedDriver = driver || 'slack'
  if (!['slack', 'discord', 'teams'].includes(resolvedDriver)) throw new Error(`Unsupported chat driver: ${resolvedDriver}`)

  return chat[resolvedDriver as ChatNotificationDriver]
}

/**
 * Return the email transport — by default the @stacksjs/email Mail
 * singleton, which lazy-resolves its driver from `config.email.default`
 * (so `MAIL_MAILER=log` in dev / `ses` in prod just works). Pass an
 * explicit driver name to scope to a specific transport — useful in
 * tests that want to assert against `LogEmailDriver` specifically without
 * touching the global config.
 *
 * Earlier this function returned the *driver namespace* (e.g.
 * `{ SESDriver, default }`), which has no `send`. The `'send' in driver`
 * guard in `notify()` was always false, so the email channel silently
 * no-op'd for every booking confirmation, host alert, etc.
 */
export function useEmail(driver?: EmailNotificationDriver): EmailTransport {
  if (driver) {
    try {
      return mail.use(driver) as unknown as EmailTransport
    }
    catch (err) {
      log.warn(`[notifications] email driver '${driver}' not registered - falling back to default mail singleton (${(err as Error).message})`)
    }
  }

  return mail as unknown as EmailTransport
}

export interface SmsTransport {
  send: (message: SmsMessage) => Promise<SmsSendResult>
}

export function useSMS(driver?: SmsNotificationDriver): SmsTransport {
  if (!driver) return sms
  if (driver !== 'twilio' && driver !== 'vonage') throw new Error(`Unsupported SMS driver: ${driver}`)

  const provider = driver
  return { send: message => sms.send(message, { provider }) }
}

/**
 * Push transport — returns the `@stacksjs/push` namespace whose
 * `send(to, notification, options)` dispatches to Expo or FCM based on
 * `options.driver`. `notify()` calls it with the driver omitted so the
 * push package's own default kicks in (`expo`). Apps that need to
 * force FCM can call `push.send(...)` directly with `{ driver: 'fcm' }`.
 *
 * Previously the `'push'` switch arm in `notify()` threw a hardcoded
 * "not yet wired into a default driver" error even though both drivers
 * exist (stacksjs/stacks#1874 F-1) — this helper is the missing link.
 */
export function usePush(): typeof push {
  return push
}

export function useDatabase(): typeof DatabaseNotificationDriver {
  return DatabaseNotificationDriver
}

/**
 * Broadcast transport — returns the `BroadcastNotificationDriver` which
 * fans out a notification payload over the realtime WebSocket layer
 * (`@stacksjs/realtime` `emit()`). See {@link BroadcastNotificationDriver}
 * for channel-naming rules. stacksjs/stacks#669.
 */
export function useBroadcast(): typeof BroadcastNotificationDriver {
  return BroadcastNotificationDriver
}

export function useNotification(typeParam: 'email', driverParam?: EmailNotificationDriver): EmailTransport
export function useNotification(typeParam: 'chat', driverParam?: ChatNotificationDriver): ChatTransport
export function useNotification(typeParam: 'sms', driverParam?: SmsNotificationDriver): SmsTransport
export function useNotification(typeParam: 'database'): typeof DatabaseNotificationDriver
// eslint-disable-next-line ts/no-empty-object-type
export function useNotification(typeParam?: 'email' | 'chat' | 'sms' | 'database' | (string & {}), driverParam?: string): EmailTransport | ChatTransport | SmsTransport | typeof DatabaseNotificationDriver

export function useNotification(typeParam?: string, driverParam?: string): EmailTransport | ChatTransport | SmsTransport | typeof DatabaseNotificationDriver {
  const type = typeParam || config?.default || 'email'
  const driver = driverParam

  switch (type) {
    case 'email':
      return useEmail(driver as EmailNotificationDriver | undefined)
    case 'chat':
      return useChat(driver as ChatNotificationDriver | undefined)
    case 'sms':
      return useSMS(driver as SmsNotificationDriver | undefined)
    case 'database':
      return useDatabase()
    default:
      throw new Error(`Notification type "${type}" is not supported`)
  }
}

/**
 * Send a notification through multiple channels simultaneously.
 * Uses Promise.allSettled so one channel failure doesn't block others.
 *
 * When `recipient.userId` is set and `options.ignorePreferences` is not
 * `true`, the channel list is first filtered through the user's
 * `notification_preferences` rows — any channel they've explicitly
 * disabled is silently skipped. Channels with no preference recorded fall
 * through as enabled (default-allow), so introducing this feature doesn't
 * regress notifications for users who haven't visited the preferences UI.
 *
 * For transactional notifications that must always go out (password
 * resets, security alerts, billing failures), pass
 * `{ ignorePreferences: true }`. That skips preferences only: a phone that
 * texted STOP is still never texted, unless `{ ignoreOptOut: true }` marks a
 * message the law requires you to send.
 *
 * @example
 * ```ts
 * // respects user preferences
 * await notify({ userId: 7, email: 'a@x' }, { body: 'New message' }, ['email', 'sms'])
 *
 * // bypasses preferences (security alert)
 * await notify({ userId: 7, email: 'a@x' }, { body: 'New login' }, ['email'], { ignorePreferences: true })
 *
 * // category-specific opt-out
 * await notify({ userId: 7, email: 'a@x' }, { body: 'Sale!' }, ['email'], { category: 'marketing' })
 * ```
 */
export interface QueuedNotificationDispatch<C extends NotificationChannel = NotificationChannel> {
  recipient: NotificationRecipient
  payload: NotificationPayload
  channels: C[]
  queue: string
  connection?: QueueConnectionName
  delay?: number
  options: NotifyOptions
}

export type NotificationQueueDispatcher = (dispatch: QueuedNotificationDispatch) => Promise<void>

let customQueueDispatcher: NotificationQueueDispatcher | undefined

/**
 * Override the queue dispatcher used by `notifyQueue` / `notifyLater`.
 * Pass `undefined` to restore the default `@stacksjs/queue` dispatcher.
 */
export function setNotificationQueueDispatcher(dispatcher?: NotificationQueueDispatcher): void {
  customQueueDispatcher = dispatcher
}

/**
 * Auto-resolve locale from a recipient implementing {@link HasLocalePreference}
 * when `payload.locale` is not explicitly provided.
 */
export async function resolveRecipientLocale(
  recipient: NotificationRecipient,
  payload: NotificationPayload,
): Promise<NotificationPayload> {
  if (payload.locale && payload.locale.trim() !== '') {
    return payload
  }

  let resolved: string | undefined

  if (typeof recipient.preferredLocale === 'function') {
    const candidate = await recipient.preferredLocale()

    if (typeof candidate === 'string' && candidate.trim() !== '') {
      resolved = candidate.trim()
    }
  }

  if (!resolved && typeof recipient.locale === 'string' && recipient.locale.trim() !== '') {
    resolved = recipient.locale.trim()
  }

  if (resolved) {
    return { ...payload, locale: resolved }
  }

  return payload
}

function resolveViaQueues(
  payload: NotificationPayload,
  options: NotifyOptions,
): Partial<Record<NotificationChannel, string>> {
  const fromPayload = typeof payload.viaQueues === 'function'
    ? payload.viaQueues()
    : payload.viaQueues
  return {
    ...fromPayload,
    ...options.viaQueues,
  }
}

async function dispatchToQueue(dispatch: QueuedNotificationDispatch): Promise<void> {
  if (customQueueDispatcher) {
    await customQueueDispatcher(dispatch)
    return
  }

  const { job } = await import('@stacksjs/queue')
  let pending = job('SendNotificationJob' as Parameters<typeof job>[0], {
    recipient: dispatch.recipient,
    payload: dispatch.payload,
    channels: dispatch.channels,
    options: dispatch.options,
    ...(dispatch.connection ? { connection: dispatch.connection } : {}),
  }).onQueue(dispatch.queue)

  if (dispatch.delay && dispatch.delay > 0) {
    pending = pending.delay(dispatch.delay)
  }

  if (dispatch.connection && typeof (pending as unknown as { onConnection?: (c: string) => typeof pending }).onConnection === 'function') {
    pending = (pending as unknown as { onConnection: (c: string) => typeof pending }).onConnection(dispatch.connection)
  }

  await pending.dispatch()
}

/**
 * Queue a notification for asynchronous background delivery.
 *
 * Supports per-channel queue routing via `options.viaQueues` or
 * `payload.viaQueues` (e.g. `{ email: 'emails', sms: 'sms' }`), grouping
 * channels that share the same target queue into one job dispatch.
 */
export async function notifyQueue<const C extends NotificationChannel = 'email'>(
  recipient: NotificationRecipient,
  payload: NotificationPayload,
  channels: readonly C[] = ['email'] as unknown as readonly C[],
  options: NotifyQueueOptions = {},
): Promise<NotifyResult<C>[]> {
  const effectiveChannels: C[] = [...new Set(channels)]
  const localizedPayload = await resolveRecipientLocale(recipient, payload)
  const viaQueues = resolveViaQueues(localizedPayload, options)
  const defaultQueue = options.queue || localizedPayload.queue || 'notifications'
  const connection = options.connection || localizedPayload.connection
  const delay = options.delay ?? localizedPayload.delay

  const queuesByChannel: Partial<Record<NotificationChannel, string>> = {}
  const grouped = new Map<string, C[]>()

  for (const ch of effectiveChannels) {
    const targetQueue = viaQueues[ch] || defaultQueue
    queuesByChannel[ch] = targetQueue
    const list = grouped.get(targetQueue) ?? []
    list.push(ch)
    grouped.set(targetQueue, list)
  }

  if (isNotificationsFaked()) {
    recordFakeNotification({
      recipient,
      payload: localizedPayload,
      channels: effectiveChannels,
      options,
      queued: true,
      queue: defaultQueue,
      queuesByChannel,
      delay,
    })
    return effectiveChannels.map(channel => ({ channel, success: true }))
  }

  const results: NotifyResult<C>[] = []

  for (const [queueName, queueChannels] of grouped.entries()) {
    try {
      await dispatchToQueue({
        recipient,
        payload: localizedPayload,
        channels: queueChannels,
        queue: queueName,
        connection,
        delay,
        options,
      })

      for (const channel of queueChannels) {
        results.push({ channel, success: true })
      }
    }
    catch (error) {
      const reason = error instanceof Error ? error.message : String(error)

      if (typeof delay === 'number' && delay > 0) {
        log.error(`[notify] Delayed queue dispatch failed on queue '${queueName}'; refusing to send immediately to preserve ${delay}s delay: ${reason}`)
        const err = error instanceof Error ? error : new Error(reason)

        for (const channel of queueChannels) {
          results.push({ channel, success: false, error: err })
        }
      }
      else {
        log.warn(`[notify] Queue dispatch failed on queue '${queueName}'; falling back to synchronous delivery: ${reason}`)
        const fallbackResults = await notifyImpl(recipient, localizedPayload, queueChannels, {
          ...options,
          immediate: true,
        })
        results.push(...fallbackResults)
      }
    }
  }

  return results
}

/**
 * Queue a notification for delivery after `delaySeconds`.
 */
export async function notifyLater<const C extends NotificationChannel = 'email'>(
  delaySeconds: number,
  recipient: NotificationRecipient,
  payload: NotificationPayload,
  channels: readonly C[] = ['email'] as unknown as readonly C[],
  options: NotifyQueueOptions = {},
): Promise<NotifyResult<C>[]> {
  return notifyQueue(recipient, payload, channels, {
    ...options,
    delay: delaySeconds,
  })
}

async function notifyImpl<const C extends NotificationChannel = 'email'>(
  recipient: NotificationRecipient,
  payload: NotificationPayload,
  channels: readonly C[] = ['email'] as unknown as readonly C[],
  options: NotifyOptions = {},
): Promise<NotifyResult<C>[]> {
  // Auto-resolve recipient's preferred locale when payload.locale isn't set
  const localizedPayload = await resolveRecipientLocale(recipient, payload)

  // Automatically queue if payload opts into `shouldQueue`
  if (localizedPayload.shouldQueue && !options.immediate) {
    return notifyQueue(recipient, localizedPayload, channels, options)
  }

  // Short-circuit into in-memory fake store when Notification.fake() is active
  if (isNotificationsFaked()) {
    const effectiveChannels = [...new Set(channels)]
    recordFakeNotification({
      recipient,
      payload: localizedPayload,
      channels: effectiveChannels,
      options,
      queued: false,
    })
    return effectiveChannels.map(channel => ({ channel, success: true }))
  }

  // Filter channels by user preferences when we have a userId to look up.
  // Default-allow: channels with no preference row recorded pass through.
  let effectiveChannels = [...new Set(channels)]
  let unreadablePreferences: Error | undefined

  if (recipient.userId && !options.ignorePreferences) {
    try {
      effectiveChannels = await filterChannelsByPreferences(
        recipient.userId,
        effectiveChannels,
        options.category,
      )
    }
    catch (err) {
      // A categorized send (marketing, a newsletter) is what people
      // unsubscribe from, and sending one past an opt-out is the violation
      // whatever the cause, so it waits for a lookup that works (#3102).
      // Anything else must not be taken down by a preferences DB hiccup.
      const reason = err instanceof Error ? err.message : String(err)
      if (options.category !== undefined)
        unreadablePreferences = new Error(`[notify] not sent: the '${options.category}' preferences could not be read (${reason})`)
      else
        log.warn(`[notify] preferences filter failed, sending all channels: ${reason}`)
    }
  }

  const results = await Promise.allSettled(
    effectiveChannels.map(async (channel) => {
      if (unreadablePreferences) throw unreadablePreferences

      switch (channel) {
        case 'email': {
          // Fail loudly when the recipient is missing the channel-specific
          // contact — silently no-op'ing meant a forgotten `email` field
          // looked like a successful notification dispatch.
          if (!recipient.email) {
            throw new Error('[notify] email channel requires recipient.email')
          }
          const driver = useEmail()
          // payload.body is plain text. It goes out as text and as HTML in
          // the framework's email layout (notificationEmailHtml), since the
          // SES/SendGrid drivers only render `html`/`text` and a body in a
          // bare <p> reached people as unstyled text.
          const result = await driver.send(await notificationEmailMessage(recipient.email, localizedPayload))
          ensureSuccessfulEmailResult(result)
          break
        }
        case 'sms': {
          // Fail loudly, not silently (stacksjs/stacks#1936). Previously
          // a misconfigured SMS driver (one without a `send()`) let the
          // case fall through and `Promise.allSettled` recorded success —
          // so a broken SMS config looked like a delivered notification.
          if (!recipient.phone) {
            throw new Error('[notify] sms channel requires recipient.phone')
          }
          // STOP compliance: a phone that texted STOP gets nothing, whatever
          // `ignorePreferences` says - preferences are the app's own
          // settings, STOP is a legal opt-out. Only an explicit
          // `ignoreOptOut: true` (a message the law requires, such as a
          // mandated safety notice) goes through. Throws rather than silently
          // succeeding so the delivery log records why nothing was sent.
          if (options.ignoreOptOut !== true) {
            const { isPhoneOptedOut } = await import('@stacksjs/sms')
            if (await isPhoneOptedOut(recipient.phone)) {
              throw new Error('[notify] sms recipient has opted out (STOP)')
            }
          }
          const driver = useSMS()
          ensureSuccessfulProviderResult(await driver.send({
            to: recipient.phone,
            body: notificationSmsBody(localizedPayload, options.category),
            ...(options.ignoreOptOut === true ? { bypassCompliance: true } : {}),
          } as SmsMessage & { bypassCompliance?: boolean }))
          break
        }
        case 'chat': {
          // No recipient check here: a webhook needs none, and requiring one
          // meant the framework's own `notify({}, ..., ['chat'])` alerts (CI
          // failures, runner pressure, feedback) never sent. A bot-token send
          // still refuses to go without a channel; the error says which field.
          const driver = useChat(recipient.chatDriver ?? configuredChatDriver())
          const to = Array.isArray(recipient.chatRecipient)
            ? (recipient.chatRecipient.length ? [...recipient.chatRecipient] : undefined)
            : recipient.chatRecipient as string | undefined
          const result = await driver.send({ to, content: localizedPayload.body, subject: localizedPayload.subject, data: localizedPayload.data })
          if (!result.success && !to)
            throw new Error(`${result.message || 'Chat delivery failed'} (notify() sends recipient.chatRecipient as the channel)`)
          ensureSuccessfulProviderResult(result)
          break
        }
        case 'database': {
          if (!recipient.userId) {
            throw new Error('[notify] database channel requires recipient.userId')
          }
          await DatabaseNotificationDriver.send({
            userId: recipient.userId,
            type: localizedPayload.subject || 'notification',
            data: { body: localizedPayload.body, ...localizedPayload.data },
          })
          break
        }
        case 'push': {
          // Wired up in stacksjs/stacks#1874 F-1. Push tokens are the
          // channel-specific contact (analogous to `recipient.email` for
          // email and `recipient.phone` for SMS) — fail loudly when
          // they're missing rather than silently dropping the dispatch.
          if (!recipient.pushTokens || (Array.isArray(recipient.pushTokens) && recipient.pushTokens.length === 0)) {
            throw new Error('[notify] push channel requires recipient.pushTokens')
          }
          const driver = usePush()
          ensureSuccessfulProviderResult(await driver.send(recipient.pushTokens, {
            title: localizedPayload.subject,
            body: localizedPayload.body,
            data: localizedPayload.data,
          }, { driver: recipient.pushDriver }))
          break
        }
        case 'broadcast': {
          if (!recipient.broadcastChannel && recipient.userId === undefined) {
            throw new Error('[notify] broadcast channel requires recipient.broadcastChannel or recipient.userId')
          }
          const result = await BroadcastNotificationDriver.send({
            channel: recipient.broadcastChannel,
            userId: recipient.userId,
            event: localizedPayload.subject ?? 'notification',
            data: { body: localizedPayload.body, ...localizedPayload.data },
          })
          if (!result.delivered) throw new Error(result.reason || 'Broadcast notification was not delivered')
          break
        }
        default:
          throw new Error(`Unsupported notification channel: ${channel}`)
      }
    }),
  )

  const mappedResults: NotifyResult<C>[] = results.map((result, index) => {
    const channel = effectiveChannels[index]
    if (!channel)
      throw new Error(`Missing notification channel for result ${index}`)

    if (result.status === 'rejected') {
      // Surface channel failures in the log even when the caller doesn't
      // inspect the returned NotifyResult[] — silently failing fan-out
      // notifications used to mask broken SMS/Slack/email config for days.
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason)
      log.warn(`[notify] ${channel} channel failed: ${reason}`)
    }

    if (result.status === 'fulfilled') {
      return { channel, success: true } satisfies NotifyResult<C>
    }

    return {
      channel,
      success: false,
      error: result.reason instanceof Error ? result.reason : new Error(String(result.reason)),
    } satisfies NotifyResult<C>
  })

  await Promise.all(mappedResults.map(result =>
    recordNotificationDelivery(makeDeliveryRecord(recipient, localizedPayload, result, options)),
  ))

  return mappedResults
}

export interface NotifyFunction {
  <const C extends NotificationChannel = 'email'>(
    recipient: NotificationRecipient,
    payload: NotificationPayload,
    channels?: readonly C[],
    options?: NotifyOptions,
  ): Promise<NotifyResult<C>[]>
  queue: typeof notifyQueue
  later: typeof notifyLater
}

export const notify: NotifyFunction = Object.assign(notifyImpl, {
  queue: notifyQueue,
  later: notifyLater,
})

/**
 * Laravel-style Notification facade providing `Notification.fake()`,
 * assertions, and send/queue/later helpers.
 */
export const Notification: {
  fake: typeof fakeNotifications
  restore: typeof restoreNotifications
  send: NotifyFunction
  queue: typeof notifyQueue
  later: typeof notifyLater
  assertSentTo: typeof assertSentTo
  assertNotSentTo: typeof assertNotSentTo
  assertSentToTimes: typeof assertSentToTimes
  assertSentOnDemand: typeof assertSentOnDemand
  assertNothingSent: typeof assertNothingSent
  assertCount: typeof assertCount
  sentNotifications: typeof sentNotifications
} = {
  fake: fakeNotifications,
  restore: restoreNotifications,
  send: notify,
  queue: notifyQueue,
  later: notifyLater,
  assertSentTo,
  assertNotSentTo,
  assertSentToTimes,
  assertSentOnDemand,
  assertNothingSent,
  assertCount,
  sentNotifications,
}

export function notification(): ReturnType<typeof useNotification> {
  return useNotification()
}

export { BroadcastNotificationDriver } from './drivers/broadcast'
export type { BroadcastNotificationOptions, BroadcastNotificationResult } from './drivers/broadcast'
export { makeDeliveryRecord, recordNotificationDelivery, resolveDeliveryRecipient } from './delivery'
export type { NotificationDeliveryRecord, NotificationDeliveryStatus } from './delivery'
export { DatabaseNotificationDriver, notificationChannel } from './drivers/database'
export type { CreateNotificationOptions, DatabaseNotification, UserNotificationChannel } from './drivers/database'
export {
  bulkSetPreferences,
  filterChannelsByPreferences,
  getNotificationPreferences,
  setNotificationPreference,
  wherePreferenceCategory,
} from './preferences'
export type { NotificationCategory, NotificationPreferenceRow, PreferenceChannel } from './preferences'
export { DEFAULT_SMS_OPT_OUT, DEFAULT_UNSUBSCRIBE_NOTICE, emailInlineCodeParts, emailParagraphs, listUnsubscribeHeaders, normalizeNotificationFields, notificationEmailHtml, notificationEmailMessage, notificationEmailText, notificationSmsBody, SMS_SENDER_MAX_LENGTH, smsSenderPrefix } from './email-body'
export type { EmailBodyPart, NotificationAction, NotificationDetailRow, NotificationEmailPayload, NotificationEmailTemplate, NotificationFieldsInput, NotificationFrameLocale, NotificationLevel, NotificationUnsubscribe } from './email-body'
export { NOTIFICATION_FRAME_STRINGS, notificationFrameStrings, notificationLanguageTag } from './frame-strings'
export type { BuiltinNotificationLocale, NotificationFrameStrings, NotificationLocale } from './frame-strings'
export { advanceSequence, isQuietTime, nextSendableTime, sequenceTimeline } from './sequences'
export type { AdvanceSequenceOptions, QuietHours, SequenceAdvance, SequenceStepLike } from './sequences'
export { notificationUnsubscribeLinks, notificationUnsubscribeToken, parseNotificationUnsubscribeToken, unsubscribeTokenFromRequest, unsubscribeWithToken } from './unsubscribe'
export type { ParsedUnsubscribeToken, UnsubscribeChannel, UnsubscribeLinkOptions, UnsubscribeTokenRequest } from './unsubscribe'
export { accountNotificationTemplates, commerceNotificationTemplates, createNotificationTemplates, defineNotificationTemplates, interpolateNotificationText, notificationTemplateVariables, renderNotificationTemplate, resolveNotificationLocale, subscriptionNotificationTemplates } from './templates'
export type { AccountNotificationPaths, AccountNotificationTemplateName, CommerceNotificationPaths, CommerceNotificationTemplateName, NotificationTemplateAction, NotificationTemplateCatalog, NotificationTemplateCatalogOptions, NotificationTemplateCopy, NotificationTemplateDefinition, NotificationTemplateVariables, RenderedNotificationTemplate, RenderNotificationTemplateOptions, SubscriptionNotificationPaths, SubscriptionNotificationTemplateName } from './templates'

export { configureWebhooks, createWebhookEndpoint, databaseWebhookStore, defaultWebhookBackoff, deleteWebhookEndpoint, deliverWebhook, disableWebhookEndpoint, dispatchWebhook, enableWebhookEndpoint, findWebhookDelivery, findWebhookEndpoint, memoryWebhookStore, onWebhookEndpointDisabled, pruneWebhookDeliveries, redeliverWebhook, resetWebhooks, rotateWebhookSecret, sendTestWebhook, signingSecrets, updateWebhookEndpoint, WEBHOOK_TEST_EVENT, WebhookError, webhookDeliveries, webhookEndpoints, webhookEventCatalogue } from './webhooks'
export type { ClaimPendingDeliveryOptions, DispatchWebhookOptions, WebhookAttemptOutcome, WebhookDelivery, WebhookDeliveryStatus, WebhookEndpoint, WebhookEndpointDisabledHandler, WebhookEndpointStatus, WebhookFailureRecordResult, WebhookOwner, WebhookOwnerType, WebhookSettings, WebhookStore } from './webhooks'
export {
  assertCount,
  assertNothingSent,
  assertNotSentTo,
  assertSentOnDemand,
  assertSentTo,
  assertSentToTimes,
  fakeNotifications,
  isNotificationsFaked,
  recordFakeNotification,
  restoreNotifications,
  sentNotifications,
} from './testing'
export type { NotifiableTarget, NotificationFakeHandle, NotificationPredicate, RecordedNotification } from './testing'
