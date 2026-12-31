import type {
  NotificationChannel,
  NotificationPayload,
  NotificationRecipient,
  NotifyOptions,
} from './index'

export interface RecordedNotification {
  recipient: NotificationRecipient
  payload: NotificationPayload
  channels: NotificationChannel[]
  options: NotifyOptions
  queued: boolean
  queue?: string
  queuesByChannel?: Partial<Record<NotificationChannel, string>>
  delay?: number
  sentAt: Date
  onDemand: boolean
}

export type NotifiableTarget =
  | NotificationRecipient
  | { id?: string | number, userId?: number, email?: string, phone?: string }
  | string
  | number

export type NotificationPredicate = (record: RecordedNotification) => boolean

let faked = false
const recorded: RecordedNotification[] = []

/**
 * Returns `true` when notification faking is active.
 */
export function isNotificationsFaked(): boolean {
  return faked
}

/**
 * Record an intercepted notification while fake mode is enabled.
 */
export function recordFakeNotification(
  entry: Omit<RecordedNotification, 'sentAt' | 'onDemand'> & { onDemand?: boolean },
): RecordedNotification {
  const isOnDemand = entry.onDemand ?? (entry.recipient.userId === undefined && entry.recipient.id === undefined)
  const record: RecordedNotification = {
    ...entry,
    onDemand: isOnDemand,
    sentAt: new Date(),
  }
  recorded.push(record)
  return record
}

/**
 * Determine whether a recorded notification was sent to the given notifiable target.
 */
function matchesNotifiable(recipient: NotificationRecipient, target: NotifiableTarget): boolean {
  if (typeof target === 'number') {
    return recipient.userId === target || recipient.id === target
  }

  if (typeof target === 'string') {
    return (
      recipient.email === target
      || recipient.phone === target
      || String(recipient.id ?? '') === target
      || String(recipient.userId ?? '') === target
      || recipient.chatRecipient === target
      || (Array.isArray(recipient.chatRecipient) && recipient.chatRecipient.includes(target))
    )
  }

  // Object comparison: match on any explicitly provided identity field
  const checks: boolean[] = []

  if (target.userId !== undefined) {
    checks.push(recipient.userId === target.userId || recipient.id === target.userId)
  }

  if ('id' in target && target.id !== undefined) {
    checks.push(recipient.id === target.id || recipient.userId === target.id)
  }

  if (target.email !== undefined) {
    checks.push(recipient.email === target.email)
  }

  if (target.phone !== undefined) {
    checks.push(recipient.phone === target.phone)
  }

  if (checks.length === 0) {
    return recipient === target
  }

  return checks.every(Boolean)
}

function describeNotifiable(target: NotifiableTarget): string {
  if (typeof target === 'string' || typeof target === 'number') {
    return String(target)
  }

  return JSON.stringify(target)
}

/**
 * Return all captured notifications, optionally filtered by a predicate.
 */
export function sentNotifications(predicate?: NotificationPredicate): readonly RecordedNotification[] {
  if (!predicate) return [...recorded]

  return recorded.filter(predicate)
}

/**
 * Assert that at least one matching notification was sent to `notifiable`.
 */
export function assertSentTo(
  notifiable: NotifiableTarget,
  predicate?: NotificationPredicate,
): void {
  const matches = recorded.filter(
    r => matchesNotifiable(r.recipient, notifiable) && (!predicate || predicate(r)),
  )

  if (matches.length === 0) {
    throw new Error(
      `Expected notification to be sent to ${describeNotifiable(notifiable)}, but none matched (total recorded: ${recorded.length}).`,
    )
  }
}

/**
 * Assert that NO matching notification was sent to `notifiable`.
 */
export function assertNotSentTo(
  notifiable: NotifiableTarget,
  predicate?: NotificationPredicate,
): void {
  const matches = recorded.filter(
    r => matchesNotifiable(r.recipient, notifiable) && (!predicate || predicate(r)),
  )

  if (matches.length > 0) {
    throw new Error(
      `Expected no notification to be sent to ${describeNotifiable(notifiable)}, but ${matches.length} matched.`,
    )
  }
}

/**
 * Assert that exactly `times` matching notifications were sent to `notifiable`.
 */
export function assertSentToTimes(
  notifiable: NotifiableTarget,
  times: number,
  predicate?: NotificationPredicate,
): void {
  const matches = recorded.filter(
    r => matchesNotifiable(r.recipient, notifiable) && (!predicate || predicate(r)),
  )

  if (matches.length !== times) {
    throw new Error(
      `Expected ${times} notification(s) to be sent to ${describeNotifiable(notifiable)}, but ${matches.length} matched.`,
    )
  }
}

/**
 * Assert that at least one on-demand (anonymous / non-user) notification was sent.
 */
export function assertSentOnDemand(predicate?: NotificationPredicate): void {
  const matches = recorded.filter(r => r.onDemand && (!predicate || predicate(r)))
  if (matches.length === 0) {
    throw new Error(
      `Expected an on-demand notification to be sent, but none matched (total recorded: ${recorded.length}).`,
    )
  }
}

/**
 * Assert that no notifications were sent at all.
 */
export function assertNothingSent(): void {
  if (recorded.length > 0) {
    throw new Error(
      `Expected no notifications to be sent, but ${recorded.length} were recorded.`,
    )
  }
}

/**
 * Assert the exact total count of sent notifications.
 */
export function assertCount(expected: number): void {
  if (recorded.length !== expected) {
    throw new Error(
      `Expected ${expected} notification(s) to be sent, but ${recorded.length} were recorded.`,
    )
  }
}

/**
 * Stop intercepting notifications and clear the recorded store.
 */
export function restoreNotifications(): void {
  faked = false
  recorded.length = 0
}

export interface NotificationFakeHandle {
  assertSentTo: typeof assertSentTo
  assertNotSentTo: typeof assertNotSentTo
  assertSentToTimes: typeof assertSentToTimes
  assertSentOnDemand: typeof assertSentOnDemand
  assertNothingSent: typeof assertNothingSent
  assertCount: typeof assertCount
  sentNotifications: typeof sentNotifications
  restore: typeof restoreNotifications
}

/**
 * Enable in-memory notification interception for tests. Clears any previously
 * recorded notifications so each call starts with a clean slate.
 */
export function fakeNotifications(): NotificationFakeHandle {
  faked = true
  recorded.length = 0
  return {
    assertSentTo,
    assertNotSentTo,
    assertSentToTimes,
    assertSentOnDemand,
    assertNothingSent,
    assertCount,
    sentNotifications,
    restore: restoreNotifications,
  }
}
