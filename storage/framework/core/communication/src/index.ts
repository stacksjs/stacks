/**
 * Unified Communication SDK for Stacks
 *
 * Provides a unified interface for email, SMS, push, and phone communication
 */

import type { EmailMessage, SendResult as EmailSendResult } from '@stacksjs/email'
import type { PushDriver, PushNotification, SendOptions as PushSendOptions } from '@stacksjs/push'
import type { PushResult } from '@stacksjs/types'
import { EmailSDK } from '@stacksjs/email'
import { send as sendPushDriver } from '@stacksjs/push'
import { send as sendSmsDriver } from '@stacksjs/sms'

export type CommunicationChannel = 'email' | 'sms' | 'phone' | 'push'
export type NotificationPriority = 'low' | 'normal' | 'high'
export type QuietHoursPolicy = 'drop' | 'defer'
export type SmsMessageType = 'TRANSACTIONAL' | 'PROMOTIONAL'
export type SmsBlockedReason = 'opted-out' | 'quiet-hours'
export type ChannelNotifyTarget = CommunicationChannel | 'all' | 'none'
export type ChannelNotifyStatus =
  | 'deferred'
  | 'dropped'
  | 'blocked'
  | 'queued'
  | 'sending'
  | 'sent'
  | 'delivered'
  | 'undelivered'
  | 'failed'
  | 'unknown'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export type CommunicationTimezone =
  | 'UTC'
  | 'America/New_York'
  | 'America/Chicago'
  | 'America/Denver'
  | 'America/Los_Angeles'
  | 'America/Phoenix'
  | 'America/Toronto'
  | 'Europe/London'
  | 'Europe/Paris'
  | 'Europe/Berlin'
  | 'Asia/Tokyo'
  | 'Asia/Singapore'
  | 'Australia/Sydney'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export interface QuietHoursConfig {
  /** Start time in 24h `HH:MM` format (e.g. `'22:00'`). */
  start: string
  /** End time in 24h `HH:MM` format (e.g. `'07:00'`). */
  end: string
  /** IANA timezone identifier (e.g. `'America/New_York'`, `'Europe/Berlin'`). Defaults to `'UTC'`. */
  timezone?: CommunicationTimezone
}

export interface DeferredNotification {
  user: User
  options: NotificationOptions
  deliverAt: Date
}

export interface NotificationOptions {
  message: string
  subject?: string
  channels: readonly CommunicationChannel[]
  priority?: NotificationPriority
  data?: Record<string, unknown>
  /** Behavior during user quiet hours for non-high priority notifications. Default `'drop'`. */
  onQuietHours?: QuietHoursPolicy
  /** Optional hook invoked when a notification is deferred until quiet hours end. */
  onDefer?: (deferred: DeferredNotification) => Promise<void> | void
  /** Optional reference clock for quiet hours checks (defaults to `new Date()`). */
  now?: Date
  /** Optional push driver override / credentials. */
  push?: PushSendOptions
  /** Bypass SMS opt-out/quiet-hours compliance (e.g. critical OTP/2FA). */
  bypassSmsCompliance?: boolean
}

export interface User {
  email?: string
  phone?: string
  pushToken?: string | readonly string[]
  pushTokens?: readonly string[]
  pushDriver?: PushDriver
  name?: string
  preferences?: {
    channels?: readonly CommunicationChannel[]
    quietHours?: QuietHoursConfig
  }
}

export interface SmsSendOptions {
  to: string
  body: string
  from?: string
  template?: string
  templateData?: Record<string, unknown>
  messageType?: SmsMessageType
  bypassCompliance?: boolean
}

export interface SmsSendResult {
  success: boolean
  messageId?: string
  status?: ChannelNotifyStatus
  blocked?: boolean
  blockedReason?: SmsBlockedReason
  error?: string
}

export interface ChannelNotifyResult {
  channel: ChannelNotifyTarget
  success: boolean
  messageId?: string
  status?: ChannelNotifyStatus
  deliverAt?: Date
  error?: string
}

export type NotifyResult =
  | {
    success: true
    deferred: true
    deliverAt: Date
    results: ChannelNotifyResult[]
  }
  | {
    success: boolean
    deferred?: false
    deliverAt?: undefined
    results: ChannelNotifyResult[]
  }

function parseTimeMinutes(hhmm: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim())
  if (!match)
    throw new TypeError(`Invalid quiet hours time "${hhmm}"; expected HH:MM`)

  const hours = Number.parseInt(match[1]!, 10)
  const minutes = Number.parseInt(match[2]!, 10)
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59)
    throw new RangeError(`Quiet hours time "${hhmm}" is out of range`)

  return hours * 60 + minutes
}

function localClock(timezone?: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: timezone ?? 'UTC',
  })
}

function getLocalClockMinutes(at: Date, clock: Intl.DateTimeFormat): number {
  const parts = clock.formatToParts(at)
  const hour = Number.parseInt(parts.find(p => p.type === 'hour')?.value ?? '0', 10) % 24
  const minute = Number.parseInt(parts.find(p => p.type === 'minute')?.value ?? '0', 10)
  return hour * 60 + minute
}

/**
 * Determine whether `at` falls inside the configured quiet hours window
 * `[start, end)` evaluated in the user's IANA timezone (or UTC
 * if omitted). Uses a half-open interval so the exact `end` minute
 * returned by `calculateQuietHoursEnd()` is outside quiet hours and never
 * causes an infinite deferral loop.
 */
export function isWithinQuietHours(quietHours: QuietHoursConfig, at: Date = new Date()): boolean {
  return inWindow(getLocalClockMinutes(at, localClock(quietHours.timezone)), quietHours)
}

function inWindow(currentMinutes: number, quietHours: QuietHoursConfig): boolean {
  const startMinutes = parseTimeMinutes(quietHours.start)
  const endMinutes = parseTimeMinutes(quietHours.end)

  if (startMinutes === endMinutes)
    return false
  if (startMinutes < endMinutes)
    return currentMinutes >= startMinutes && currentMinutes < endMinutes

  return currentMinutes >= startMinutes || currentMinutes < endMinutes
}

/**
 * Calculate the exact `Date` when the active quiet hours window ends in `quietHours.timezone`.
 * Uses minute-accurate resolution so DST transitions are handled cleanly.
 */
export function calculateQuietHoursEnd(quietHours: QuietHoursConfig, at: Date = new Date()): Date {
  const endMinutes = parseTimeMinutes(quietHours.end)
  const clock = localClock(quietHours.timezone)
  const currentMinutes = getLocalClockMinutes(at, clock)

  let deltaMinutes = endMinutes - currentMinutes
  if (deltaMinutes <= 0)
    deltaMinutes += 24 * 60

  const baseMs = Math.floor(at.getTime() / 60_000) * 60_000
  const candidate = new Date(baseMs + deltaMinutes * 60_000)
  if (getLocalClockMinutes(candidate, clock) === endMinutes)
    return candidate

  // An offset change can skip the end minute entirely or repeat part of the
  // window. Only on transition days, walk real minutes to the first opening.
  const active = inWindow(currentMinutes, quietHours)

  for (let minute = 1; minute <= 48 * 60; minute++) {
    const instant = new Date(baseMs + minute * 60_000)
    const local = getLocalClockMinutes(instant, clock)
    if (local === endMinutes || (active && !inWindow(local, quietHours)))
      return instant
  }

  throw new RangeError('Unable to find the end of quiet hours')
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = Number.isFinite(concurrency)
    ? Math.max(1, Math.floor(concurrency))
    : concurrency === Number.POSITIVE_INFINITY
      ? Math.max(1, items.length)
      : 1
  const results: R[] = Array.from({ length: items.length })
  let cursor = 0

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (true) {
        const index = cursor++
        if (index >= items.length)
          break

        results[index] = await worker(items[index]!, index)
      }
    }),
  )

  return results
}

/**
 * SMS SDK class wired through `@stacksjs/sms` (Twilio/Vonage + opt-out & quiet-hours compliance)
 */
export class SmsSDK {
  private readonly defaultConcurrency: number
  private readonly sender: typeof sendSmsDriver

  constructor(options?: { region?: string, appId?: string, concurrency?: number, sender?: typeof sendSmsDriver }) {
    const rawConcurrency = options?.concurrency ?? 10
    this.defaultConcurrency = Number.isFinite(rawConcurrency)
      ? Math.max(1, Math.floor(rawConcurrency))
      : rawConcurrency === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : 10
    this.sender = options?.sender ?? sendSmsDriver
  }

  /**
   * Send an SMS message via `@stacksjs/sms`
   */
  async send(options: SmsSendOptions): Promise<SmsSendResult> {
    try {
      let messageBody = options.body
      if (options.template && options.templateData)
        messageBody = this.renderTemplate(options.template, options.templateData)

      const result = await this.sender({
        to: options.to,
        body: messageBody,
        ...(options.from ? { from: options.from } : {}),
        ...(options.bypassCompliance ? { bypassCompliance: true } : {}),
      })

      return {
        success: result.success,
        messageId: result.messageId,
        status: result.status,
        ...(result.blocked ? { blocked: true } : {}),
        ...(result.blockedReason ? { blockedReason: result.blockedReason } : {}),
        ...(result.error ? { error: result.error } : {}),
      }
    }
    catch (error: unknown) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * Send a templated SMS
   */
  async sendTemplate(options: {
    to: string
    template: string
    data: Record<string, unknown>
    messageType?: SmsMessageType
    bypassCompliance?: boolean
  }): Promise<SmsSendResult> {
    return this.send({
      to: options.to,
      body: this.renderTemplate(options.template, options.data),
      messageType: options.messageType,
      bypassCompliance: options.bypassCompliance,
    })
  }

  /**
   * Send bulk SMS messages with bounded concurrency (default 10)
   */
  async sendBulk(messages: readonly SmsSendOptions[], options?: { concurrency?: number }): Promise<SmsSendResult[]> {
    const concurrency = options?.concurrency ?? this.defaultConcurrency
    return mapWithConcurrency(messages, concurrency, msg => this.send(msg))
  }

  private renderTemplate(template: string, data: Record<string, unknown>): string {
    return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, rawKey: string) => {
      if (Object.hasOwn(data, rawKey))
        return String(data[rawKey])

      const trimmedKey = rawKey.trim()
      if (Object.hasOwn(data, trimmedKey))
        return String(data[trimmedKey])

      return match
    })
  }
}

/**
 * Push SDK class wired through `@stacksjs/push`
 */
export class PushSDK {
  private readonly defaultDriver?: PushDriver
  private readonly sender: typeof sendPushDriver

  constructor(options?: { driver?: PushDriver, sender?: typeof sendPushDriver }) {
    this.defaultDriver = options?.driver
    this.sender = options?.sender ?? sendPushDriver
  }

  async send(
    to: string | readonly string[],
    notification: PushNotification,
    options: PushSendOptions = {},
  ): Promise<PushResult> {
    try {
      return await this.sender(to, notification, {
        ...options,
        driver: options.driver ?? this.defaultDriver,
      })
    }
    catch (error: unknown) {
      return {
        success: false,
        provider: options.driver ?? this.defaultDriver ?? 'expo',
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }
}

function snapshotDeferred({ user, options, deliverAt }: DeferredNotification): DeferredNotification {
  // Callbacks stay callable. Clone the data that can change before delivery.
  const { push, onDefer, ...payload } = options
  const { onDeadToken, ...driverOptions } = push ?? {}
  return {
    user: {
      ...user,
      preferences: structuredClone(user.preferences),
      pushToken: structuredClone(user.pushToken),
      pushTokens: user.pushTokens?.slice(),
    },
    options: {
      ...structuredClone(payload),
      ...(push && { push: { ...structuredClone(driverOptions), onDeadToken } }),
      ...(onDefer && { onDefer }),
    },
    deliverAt: new Date(deliverAt),
  }
}

const DEFAULT_MAX_DEFERRED_QUEUE_SIZE = 1_000

/**
 * Unified Communication class
 */
export class Communication {
  public email: EmailSDK
  public sms: SmsSDK
  public push: PushSDK
  private readonly deferredQueue: DeferredNotification[] = []
  private readonly maxDeferredQueueSize: number

  constructor(options?: {
    region?: string
    smsConcurrency?: number
    pushDriver?: PushDriver
    email?: EmailSDK
    sms?: SmsSDK
    push?: PushSDK
    maxDeferredQueueSize?: number
  }) {
    this.email = options?.email ?? new EmailSDK({ region: options?.region })
    this.sms = options?.sms ?? new SmsSDK({ region: options?.region, concurrency: options?.smsConcurrency })
    this.push = options?.push ?? new PushSDK({ driver: options?.pushDriver })
    const rawMax = options?.maxDeferredQueueSize ?? DEFAULT_MAX_DEFERRED_QUEUE_SIZE
    this.maxDeferredQueueSize = Number.isFinite(rawMax) && rawMax >= 1
      ? Math.floor(rawMax)
      : DEFAULT_MAX_DEFERRED_QUEUE_SIZE
  }

  /** Inspect notifications deferred during quiet hours when `onQuietHours: 'defer'` is used. */
  getDeferredNotifications(): readonly DeferredNotification[] {
    return this.deferredQueue.map(snapshotDeferred)
  }

  /** Clear locally queued deferred notifications (after flushing to a scheduler/queue). */
  clearDeferredNotifications(): void {
    this.deferredQueue.length = 0
  }

  /**
   * Send a notification to a user via their preferred channels
   */
  async notify(user: User, options: NotificationOptions): Promise<NotifyResult> {
    const results: ChannelNotifyResult[] = []

    const tokens = user.pushTokens?.length ? user.pushTokens : user.pushToken
    const allowed = user.preferences?.channels
    const channels = [...new Set(options.channels)].filter((channel) => {
      if (allowed && !allowed.includes(channel))
        return false
      if (channel === 'email')
        return Boolean(user.email)
      if (channel === 'push')
        return Boolean(tokens?.length)

      return Boolean(user.phone)
    })
    if (!channels.length)
      return { success: false, results }

    // Check quiet hours (IANA timezone aware + drop/defer policy)
    if (user.preferences?.quietHours && options.priority !== 'high') {
      const now = options.now ?? new Date()

      if (isWithinQuietHours(user.preferences.quietHours, now)) {
        if (options.onQuietHours === 'defer') {
          const deliverAt = calculateQuietHoursEnd(user.preferences.quietHours, now)
          const deferred = snapshotDeferred({ user, options: { ...options, channels }, deliverAt })
          // A retry must evaluate quiet hours at delivery time.
          delete deferred.options.now

          if (options.onDefer) {
            await options.onDefer(deferred)
          }
          else {
            while (this.deferredQueue.length >= this.maxDeferredQueueSize)
              this.deferredQueue.shift()
            this.deferredQueue.push(deferred)
          }

          return {
            success: true,
            deferred: true,
            deliverAt,
            results: [{ channel: 'all', success: true, status: 'deferred', deliverAt }],
          }
        }

        return {
          success: false,
          deferred: false,
          results: [{ channel: 'all', success: false, status: 'dropped', error: 'User is in quiet hours' }],
        }
      }
    }

    // Send via each channel
    for (const channel of channels) {
      try {
        if (channel === 'email' && user.email) {
          const escapedHtml = options.message
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;')
          const emailResult = await this.email.send({
            to: user.email,
            subject: options.subject || 'Notification',
            html: `<p>${escapedHtml}</p>`,
            text: options.message,
          })

          results.push({
            channel: 'email',
            success: emailResult.success,
            messageId: emailResult.messageId,
            error: emailResult.error,
          })
        }
        else if (channel === 'sms' && user.phone) {
          const smsResult = await this.sms.send({
            to: user.phone,
            body: options.message,
            bypassCompliance: options.bypassSmsCompliance,
          })

          results.push({
            channel: 'sms',
            success: smsResult.success,
            messageId: smsResult.messageId,
            status: smsResult.status,
            error: smsResult.error,
          })
        }
        else if (channel === 'push' && tokens) {
          const pushResult = await this.push.send(
            tokens,
            {
              title: options.subject,
              body: options.message,
              data: options.data,
              priority: options.priority === 'high' ? 'high' : 'normal',
            },
            {
              ...options.push,
              driver: options.push?.driver ?? user.pushDriver,
            },
          )
          results.push({
            channel: 'push',
            success: pushResult.success,
            messageId: pushResult.messageId,
            error: pushResult.success ? undefined : pushResult.message,
          })
        }
        else if (channel === 'phone' && user.phone) {
          // Phone calls fall back to urgent transactional SMS
          const smsResult = await this.sms.send({
            to: user.phone,
            body: `[URGENT] ${options.message}`,
            messageType: 'TRANSACTIONAL',
            bypassCompliance: options.bypassSmsCompliance,
          })

          results.push({
            channel: 'phone',
            success: smsResult.success,
            messageId: smsResult.messageId,
            status: smsResult.status,
            error: smsResult.error,
          })
        }
      }
      catch (error: unknown) {
        results.push({
          channel,
          success: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return {
      success: results.some(r => r.success),
      results,
    }
  }

  /**
   * Notify multiple users with bounded concurrency (default 10)
   */
  async notifyBulk(
    items: ReadonlyArray<{ user: User, options: NotificationOptions }>,
    options?: { concurrency?: number },
  ): Promise<NotifyResult[]> {
    return mapWithConcurrency(items, options?.concurrency ?? 10, async (item) => {
      try {
        return await this.notify(item.user, item.options)
      }
      catch (error) {
        return {
          success: false,
          results: [{ channel: 'all', success: false, error: error instanceof Error ? error.message : String(error) }],
        }
      }
    })
  }

  /**
   * Send via the best available channel
   */
  async sendBestChannel(user: User, message: string, options?: { subject?: string }): Promise<NotifyResult> {
    // Priority: email > push > sms > phone
    const channels: CommunicationChannel[] = []

    if (user.email)
      channels.push('email')
    const hasPushToken = Array.isArray(user.pushToken)
      ? user.pushToken.length > 0
      : Boolean(user.pushToken)
    if (hasPushToken || user.pushTokens?.length)
      channels.push('push')
    if (user.phone)
      channels.push('sms')

    if (channels.length === 0) {
      return {
        success: false,
        results: [{ channel: 'none', success: false, error: 'No contact method available' }],
      }
    }

    // Try first channel, fall back to others
    for (const channel of channels) {
      const result = await this.notify(user, {
        message,
        subject: options?.subject,
        channels: [channel],
      })

      if (result.success)
        return result
    }

    return {
      success: false,
      results: [{ channel: 'all', success: false, error: 'All channels failed' }],
    }
  }
}

// Export singleton instance
export const communication = new Communication()

// Export convenience functions
export const notify = (user: User, options: NotificationOptions) => communication.notify(user, options)
export const sendEmail = (message: EmailMessage) => communication.email.send(message)
export const sendSms = (options: SmsSendOptions) => communication.sms.send(options)
export const sendPush = (to: string | readonly string[], notification: PushNotification, options?: PushSendOptions): Promise<PushResult> =>
  communication.push.send(to, notification, options)

// Re-export types
export type { EmailMessage, EmailSendResult, PushDriver, PushNotification, PushResult, PushSendOptions }

export default Communication
