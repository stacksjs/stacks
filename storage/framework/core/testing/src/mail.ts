import type { CapturedMessage, MailQueueOptions } from '@stacksjs/email'
import type { EmailAddress, EmailMessage } from '@stacksjs/types'
import { afterEach } from 'bun:test'
import { getFakeQueue } from '@stacksjs/queue/testing'

type Mail = typeof import('@stacksjs/email')['mail']

function mailRuntime(): typeof import('@stacksjs/email') {
  // The barrel shares its capture store with mail. Load it on first use so
  // importing test helpers leaves application database configuration alone.
  return require('@stacksjs/email')
}

/**
 * Mail fakes for tests (stacksjs/stacks#2581).
 *
 * `docs/testing/mocking.md` documented a `MockMailer` class that never
 * existed. What exists is the `capture` driver, which already records every
 * message in memory with no socket and no disk - it was simply never reachable
 * without editing config by hand and hoping the singleton had not been
 * constructed yet.
 *
 * So this is not a new mock. It is the switch that turns the real one on, and
 * the `afterEach` that turns it back off.
 */

export interface QueuedCapturedMessage extends EmailMessage {
  queuedAt: Date
  queue: string
  connection?: string
  delay?: number
}

export interface MailCriteria {
  to?: string
  cc?: string
  bcc?: string
  from?: string
  subject?: string | RegExp
  text?: string | RegExp
  html?: string | RegExp
  tag?: string
  queue?: string
}

export type MailPredicate<T extends EmailMessage = CapturedMessage> = (message: T) => boolean
export type MailMatcher<T extends EmailMessage = CapturedMessage> = string | RegExp | MailCriteria | MailPredicate<T>

/** `null` when no fake is installed; otherwise the driver to restore. */
let previousDriver: string | null = null
let cleanupHookRegistered = false

function ensureCleanupHook(): void {
  if (cleanupHookRegistered)
    return

  cleanupHookRegistered = true

  try {
    afterEach(() => {
      restoreMail()
    })
  }
  catch {
    // Allow importing @stacksjs/testing outside `bun test` without crashing.
    cleanupHookRegistered = false
  }
}

let capturedQueued: QueuedCapturedMessage[] = []
let savedQueueFns: {
  queue: Mail['queue']
  later: Mail['later']
  queueOn: Mail['queueOn']
} | null = null

/**
 * Send every email into memory instead of a transport.
 *
 * Redirects the shared `mail` singleton - the one the code under test uses -
 * intercepts queued mail calls (`mail.queue`, `mail.later`, `mail.queueOn`),
 * and clears anything a previous test captured.
 */
export function mailFake(): void {
  ensureCleanupHook()
  const { CaptureEmailDriver, mail } = mailRuntime()
  // Cleared even when a fake is already installed: the cleanup hook is
  // registered lazily, and one registered from inside a `beforeEach` never
  // runs, so a suite that fakes in `beforeEach` and restores in `afterAll`
  // would otherwise see every earlier test's mail.
  CaptureEmailDriver.clear()
  capturedQueued = []
  if (previousDriver !== null)
    return

  previousDriver = mail.fake()

  savedQueueFns = {
    queue: mail.queue,
    later: mail.later,
    queueOn: mail.queueOn,
  }

  mail.queue = async (message: EmailMessage, options?: MailQueueOptions): Promise<void> => {
    capturedQueued.push({
      ...message,
      queuedAt: new Date(),
      queue: options?.queue || 'emails',
      connection: options?.connection,
    })
  }

  mail.later = async (delaySeconds: number, message: EmailMessage, options?: MailQueueOptions): Promise<void> => {
    capturedQueued.push({
      ...message,
      queuedAt: new Date(),
      queue: options?.queue || 'emails',
      connection: options?.connection,
      delay: delaySeconds,
    })
  }

  mail.queueOn = async (queueName: string, message: EmailMessage, options?: Omit<MailQueueOptions, 'queue'>): Promise<void> => {
    capturedQueued.push({
      ...message,
      queuedAt: new Date(),
      queue: queueName,
      connection: options?.connection,
    })
  }
}

/** Whether a mail fake is currently installed. */
export function mailIsFaked(): boolean {
  return previousDriver !== null
}

/**
 * Every message sent since `mailFake()`, oldest first.
 *
 * A copy, so a test holding the result across further sends sees what it
 * asked for.
 */
export function sentEmails(): CapturedMessage[] {
  if (previousDriver === null) {
    throw new Error(
      'sentEmails() was called without mailFake(). '
      + 'Nothing is capturing, so an empty result would look like "no email was sent".',
    )
  }

  return [...mailRuntime().CaptureEmailDriver.all()]
}

/**
 * Every message queued since `mailFake()`, oldest first.
 *
 * Includes both direct `mail.queue()`/`mail.later()`/`mail.queueOn()` calls
 * and any `SendEmailJob` jobs recorded on a faked queue.
 */
export function queuedEmails(): QueuedCapturedMessage[] {
  if (previousDriver === null) {
    throw new Error(
      'queuedEmails() was called without mailFake(). '
      + 'Nothing is capturing, so an empty result would look like "no email was queued".',
    )
  }

  const fromQueueFake: QueuedCapturedMessage[] = []
  const fakeQueue = getFakeQueue()

  if (fakeQueue) {
    for (const dispatched of fakeQueue.dispatched('SendEmailJob')) {
      const data = dispatched.data as { message?: EmailMessage, connection?: string } | undefined

      if (data?.message) {
        fromQueueFake.push({
          ...data.message,
          queuedAt: dispatched.dispatchedAt,
          queue: dispatched.queue,
          connection: data.connection,
          delay: dispatched.options?.delay,
        })
      }
    }
  }

  return [...capturedQueued, ...fromQueueFake]
}

/** The most recent message, or `undefined` if none was sent. */
export function lastEmail(): CapturedMessage | undefined {
  return sentEmails().at(-1)
}

function addressMatches(
  field: string | EmailAddress | Array<string | EmailAddress> | undefined | null,
  address: string,
): boolean {
  if (field === undefined || field === null)
    return false

  const list = Array.isArray(field) ? field : [field]
  return list.some(entry => (typeof entry === 'string' ? entry : entry?.address) === address)
}

function textMatches(actual: string | undefined, expected: string | RegExp): boolean {
  if (typeof actual !== 'string')
    return false

  return typeof expected === 'string' ? actual.includes(expected) : expected.test(actual)
}

function matchesMail<T extends EmailMessage>(message: T, matcher: MailMatcher<T>): boolean {
  if (typeof matcher === 'function')
    return Boolean(matcher(message))

  if (matcher instanceof RegExp)
    return typeof message.subject === 'string' && matcher.test(message.subject)

  if (typeof matcher === 'string') {
    if (addressMatches(message.to, matcher) || addressMatches(message.cc, matcher) || addressMatches(message.bcc, matcher))
      return true
    if (typeof message.subject === 'string' && (message.subject === matcher || message.subject.includes(matcher)))
      return true
    if (message.tag === matcher)
      return true

    return false
  }

  if (matcher.to !== undefined && !addressMatches(message.to, matcher.to))
    return false
  if (matcher.cc !== undefined && !addressMatches(message.cc, matcher.cc))
    return false
  if (matcher.bcc !== undefined && !addressMatches(message.bcc, matcher.bcc))
    return false
  if (matcher.from !== undefined && !addressMatches(message.from, matcher.from))
    return false
  if (matcher.subject !== undefined && !textMatches(message.subject, matcher.subject))
    return false
  if (matcher.text !== undefined && !textMatches(message.text, matcher.text))
    return false
  if (matcher.html !== undefined && !textMatches(message.html, matcher.html))
    return false
  if (matcher.tag !== undefined && message.tag !== matcher.tag)
    return false
  if (matcher.queue !== undefined && (message as unknown as QueuedCapturedMessage).queue !== matcher.queue)
    return false

  return true
}

function describeMatcher<T extends EmailMessage>(matcher: MailMatcher<T>): string {
  if (typeof matcher === 'function')
    return matcher.name || 'predicate'
  if (matcher instanceof RegExp)
    return String(matcher)

  return JSON.stringify(matcher)
}

/** Messages addressed to `address`, matching any of to/cc/bcc. */
export function emailsTo(address: string): CapturedMessage[] {
  return sentEmails().filter(
    message => addressMatches(message.to, address) || addressMatches(message.cc, address) || addressMatches(message.bcc, address),
  )
}

/**
 * Assert that a matching email was sent (optionally an exact `times` count).
 */
export function assertMailSent(matcherOrPredicate: MailMatcher<CapturedMessage>, times?: number): void {
  const all = sentEmails()
  const matches = all.filter(message => matchesMail(message, matcherOrPredicate))

  if (times !== undefined) {
    if (!Number.isInteger(times) || times < 0)
      throw new TypeError(`assertMailSent expects a non-negative integer count, got ${times}`)

    if (matches.length !== times) {
      throw new Error(
        `Expected ${times} email(s) matching ${describeMatcher(matcherOrPredicate)} to be sent, but ${matches.length} matched (total sent: ${all.length}).`,
      )
    }

    return
  }

  if (matches.length === 0) {
    throw new Error(
      `Expected an email matching ${describeMatcher(matcherOrPredicate)} to be sent, but none matched (total sent: ${all.length}).`,
    )
  }
}

/**
 * Assert that NO sent email matches `matcherOrPredicate`.
 */
export function assertMailNotSent(matcherOrPredicate: MailMatcher<CapturedMessage>): void {
  const matches = sentEmails().filter(message => matchesMail(message, matcherOrPredicate))
  if (matches.length > 0) {
    throw new Error(
      `Expected no email matching ${describeMatcher(matcherOrPredicate)} to be sent, but ${matches.length} matched.`,
    )
  }
}

/**
 * Assert that zero emails were sent.
 */
export function assertNothingSent(): void {
  const all = sentEmails()

  if (all.length > 0) {
    const subjects = all.map(m => m.subject || '(no subject)').join(', ')
    throw new Error(`Expected no emails to be sent, but ${all.length} were sent: ${subjects}.`)
  }
}

/**
 * Assert that an email (optionally matching `matcherOrPredicate`, optionally
 * an exact `times` count) was queued via `mail.queue()`, `mail.later()`, or
 * `mail.queueOn()`.
 */
export function assertMailQueued(
  matcherOrPredicate?: MailMatcher<QueuedCapturedMessage>,
  times?: number,
): void {
  const all = queuedEmails()
  const matches = matcherOrPredicate === undefined
    ? all
    : all.filter(message => matchesMail(message, matcherOrPredicate))

  if (times !== undefined) {
    if (!Number.isInteger(times) || times < 0)
      throw new TypeError(`assertMailQueued expects a non-negative integer count, got ${times}`)

    if (matches.length !== times) {
      const desc = matcherOrPredicate === undefined ? '' : ` matching ${describeMatcher(matcherOrPredicate)}`
      throw new Error(
        `Expected ${times} queued email(s)${desc}, but ${matches.length} matched (total queued: ${all.length}).`,
      )
    }

    return
  }

  if (matches.length === 0) {
    const desc = matcherOrPredicate === undefined ? '' : ` matching ${describeMatcher(matcherOrPredicate)}`
    throw new Error(
      `Expected at least one queued email${desc}, but none matched (total queued: ${all.length}).`,
    )
  }
}

/**
 * Assert the exact number of sent emails.
 */
export function assertMailSentCount(expected: number): void {
  if (!Number.isInteger(expected) || expected < 0)
    throw new TypeError(`assertMailSentCount expects a non-negative integer, got ${expected}`)

  const actual = sentEmails().length
  if (actual !== expected) {
    throw new Error(`Expected ${expected} email(s) to be sent, but ${actual} were sent.`)
  }
}

/** Put the real transport back and drop what was captured. */
export function restoreMail(): void {
  if (previousDriver === null)
    return

  const { CaptureEmailDriver, mail } = mailRuntime()
  mail.restoreDriver(previousDriver)
  previousDriver = null
  CaptureEmailDriver.clear()
  capturedQueued = []

  if (savedQueueFns) {
    mail.queue = savedQueueFns.queue
    mail.later = savedQueueFns.later
    mail.queueOn = savedQueueFns.queueOn
    savedQueueFns = null
  }
}

