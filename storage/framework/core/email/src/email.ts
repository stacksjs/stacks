import type { QueueConnectionName } from '@stacksjs/queue'
import type { EmailAddress, EmailDriver, EmailFailed, EmailMessage, EmailResult, EmailSent } from '@stacksjs/types'
import { config } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import type { Message } from './types'
import { CaptureEmailDriver } from './drivers/capture'
import { CommsHqDriver, resolveDefaultMailDriver } from './drivers/commshq'
import { FailoverEmailDriver } from './drivers/failover'
import { LogEmailDriver } from './drivers/log'
import { MailgunDriver } from './drivers/mailgun'
import { MailtrapDriver } from './drivers/mailtrap'
import { PostShibaDriver } from './drivers/postshiba'
import { RoundRobinEmailDriver } from './drivers/round-robin'
import { SendGridDriver } from './drivers/sendgrid'
import { SESDriver } from './drivers/ses'
import { SMTPDriver } from './drivers/smtp'
import { StacksMailDriver } from './drivers/stacks-mail'
import { realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { claimEmailIdempotency, completeEmailIdempotency, findEmailByIdempotencyKey, releaseEmailIdempotency } from './idempotency'
import type { EmailDriverName, EmailTemplateReference } from './mailable'
import type { MailSent } from './observer'
import { mailSentChannel } from './observer'
import { checkSuppressionFor } from './suppression'

/** Result returned by email handler callbacks */
interface EmailHandlerResult {
  message: string
}

/** Configuration for the sender address */
interface EmailFromAddress {
  name: string
  address: string
}

/** Configuration for the Mail singleton */
interface MailConfig {
  defaultDriver?: EmailDriverName
}

/** Options for queued email dispatch */
export interface MailQueueOptions {
  queue?: string
  connection?: QueueConnectionName
}

/** Payload dispatched to `SendEmailJob` when queueing emails */
export interface SendEmailPayload {
  message: EmailMessage
  driver?: EmailDriverName
  connection?: QueueConnectionName
}

export class EmailDeliveryError extends Error {
  readonly result: EmailFailed

  constructor(result: EmailFailed) {
    super(result.message || `Email delivery failed through ${result.provider || 'the configured provider'}.`)
    this.name = 'EmailDeliveryError'
    this.result = result
  }
}

/**
 * Email notification class for defining email notifications
 */
export class Email {
  public name: string
  public subject: string
  /**
   * Recipient(s). Accepts either a single address or an array — the underlying
   * driver fans out a single send across all recipients in one envelope, which
   * matters for batch notifications (booking digests, marketing) where opening
   * one transport per recipient would burn quota.
   */
  public to: string | readonly string[]
  public from?: EmailFromAddress
  public template: EmailTemplateReference
  public handle?: () => Promise<EmailHandlerResult>
  public onError?: (error: Error) => Promise<EmailHandlerResult>
  public onSuccess?: () => void

  constructor(options: Message) {
    this.name = options.name
    this.subject = options.subject
    this.to = options.to
    this.from = options.from
    this.template = options.template
    this.handle = options.handle
    this.onError = options.onError
    this.onSuccess = options.onSuccess
  }

  private async renderTemplate(): Promise<string> {
    if (!this.template) return ''

    const candidate = this.template.trim()
    const isSafeTemplateName = !candidate.includes('\0')
      && !candidate.includes('..')
      && !candidate.includes('\\')
      && !candidate.startsWith('/')
      && !candidate.includes('<')

    if (isSafeTemplateName) {
      try {
        // Load only from within resources/views/emails (realpath-verified containment).
        const { path: p } = await import('@stacksjs/path')
        const viewsRoot = resolve(p.resourcesPath('views/emails'))
        const templatePath = resolve(viewsRoot, `${candidate}.html`)

        if (templatePath.startsWith(`${viewsRoot}${sep}`)) {
          const file = Bun.file(templatePath)

          if (await file.exists()) {
            const realRoot = realpathSync(viewsRoot)
            const realTarget = realpathSync(templatePath)
            if (realTarget.startsWith(`${realRoot}${sep}`)) {
              return await file.text()
            }
          }
        }
      }
      catch {
        // Template file not found or outside views/emails root; fall back safely below.
      }
    }

    // If template looks like HTML, use it directly; otherwise escape plain text.
    if (this.template.includes('<')) {
      return this.template
    }

    const escaped = this.template
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
    return `<p>${escaped}</p>`
  }

  async send(to?: string | readonly string[]): Promise<EmailHandlerResult> {
    const target = to ?? this.to
    const recipients: string[] = typeof target === 'string'
      ? (target ? [target] : [])
      : [...target]

    if (recipients.length === 0) {
      throw new Error('No recipient specified for email')
    }

    try {
      // Use the mail singleton to send
      await mail.sendOrFail({
        to: recipients,
        from: this.from || {
          name: config.email.from?.name || 'Stacks',
          address: config.email.from?.address || 'no-reply@stacksjs.com',
        },
        subject: this.subject,
        html: await this.renderTemplate(),
      })

      if (this.onSuccess) {
        this.onSuccess()
      }

      if (this.handle) {
        return this.handle()
      }

      return { message: 'Email sent' }
    }
    catch (error: unknown) {
      if (this.onError) {
        return this.onError(error instanceof Error ? error : new Error(String(error)))
      }

      throw error
    }
  }
}

export class Mail {
  private static readonly inFlightIdempotency = new Map<string, Promise<EmailResult>>()
  private drivers: Map<string, EmailDriver> = new Map()
  private defaultDriver: EmailDriverName
  private _alwaysTo?: EmailAddress
  private _alwaysFrom?: EmailAddress
  private _alwaysReplyTo?: EmailAddress

  constructor(options: MailConfig = {}) {
    this.defaultDriver = options.defaultDriver || config.email.default || 'ses'
    this.registerDefaultDrivers()
  }

  private registerDefaultDrivers(): void {
    this.drivers.set('log', new LogEmailDriver())
    this.drivers.set('ses', new SESDriver())
    this.drivers.set('sendgrid', new SendGridDriver())
    this.drivers.set('mailgun', new MailgunDriver())
    this.drivers.set('mailtrap', new MailtrapDriver())
    this.drivers.set('smtp', new SMTPDriver())
    // Self-hosted Stacks Zig Mail Server (HTTP transactional API + SMTP fallback).
    this.drivers.set('stacks-mail', new StacksMailDriver())
    this.drivers.set('mail', new StacksMailDriver())
    // An app connected with `buddy hq:connect commshq` sends through it.
    this.drivers.set('commshq', new CommsHqDriver())
    // First-class PostShiba transactional/marketing email API driver.
    this.drivers.set('postshiba', new PostShibaDriver())
    // Tests-only in-memory capture (stacksjs/stacks#1871 M-12). Cheap
    // to register even when unused — the driver only holds an empty
    // array until something calls `send()`.
    this.drivers.set('capture', new CaptureEmailDriver())

    // Composite drivers (failover & round-robin) resolved from config or env.
    const failoverList = this.resolveConfiguredDriverList('failover', process.env.MAIL_FAILOVER_DRIVERS)

    if (failoverList.length > 0) {
      this.drivers.set('failover', new FailoverEmailDriver(failoverList))
    }

    const roundRobinList = this.resolveConfiguredDriverList('roundRobin', process.env.MAIL_ROUND_ROBIN_DRIVERS)

    if (roundRobinList.length > 0) {
      this.drivers.set('round-robin', new RoundRobinEmailDriver(roundRobinList))
    }
  }

  private resolveConfiguredDriverList(configKey: 'failover' | 'roundRobin', envValue?: string): EmailDriver[] {
    const emailCfg = config.email as unknown as Record<string, unknown> | undefined
    const configuredNames: string[] = []

    const rawCfg = emailCfg?.[configKey]

    if (Array.isArray(rawCfg)) {
      for (const item of rawCfg) {
        if (typeof item === 'string' && item.trim()) configuredNames.push(item.trim())
      }
    }
    else if (envValue) {
      for (const item of envValue.split(',')) {
        if (item.trim()) configuredNames.push(item.trim())
      }
    }

    const resolved: EmailDriver[] = []

    for (const name of configuredNames) {
      const drv = this.drivers.get(name)
      if (drv) resolved.push(drv)
    }

    return resolved
  }

  /**
   * Register a custom or composite (e.g. Failover / RoundRobin) mail driver.
   */
  public registerDriver(name: EmailDriverName, driver: EmailDriver): this {
    this.drivers.set(name, driver)
    return this
  }

  /**
   * Look up a registered driver by name.
   */
  public getDriver(name: EmailDriverName): EmailDriver | undefined {
    return this.drivers.get(name)
  }

  /**
   * Globally redirect every outgoing email to a single recipient address and
   * strip `cc` / `bcc`. Essential in staging / QA environments so test runs
   * cannot accidentally send mail to production users.
   */
  public alwaysTo(address: string | EmailAddress, name?: string): this {
    this._alwaysTo = normalizeSingleAddress(address, name)
    return this
  }

  /**
   * Globally override the `from` address on every outgoing email.
   */
  public alwaysFrom(address: string | EmailAddress, name?: string): this {
    this._alwaysFrom = normalizeSingleAddress(address, name)
    return this
  }

  /**
   * Globally override the `replyTo` address on every outgoing email.
   */
  public alwaysReplyTo(address: string | EmailAddress, name?: string): this {
    this._alwaysReplyTo = normalizeSingleAddress(address, name)
    return this
  }

  /**
   * Clear the global `alwaysTo` redirect while keeping `alwaysFrom` and `alwaysReplyTo`.
   */
  public clearAlwaysTo(): this {
    this._alwaysTo = undefined
    return this
  }

  /**
   * Clear all global address overrides (`alwaysTo`, `alwaysFrom`, `alwaysReplyTo`).
   */
  public clearGlobalOverrides(): this {
    this._alwaysTo = undefined
    this._alwaysFrom = undefined
    this._alwaysReplyTo = undefined
    return this
  }

  public getAlwaysTo(): EmailAddress | undefined {
    return this._alwaysTo
  }

  public getAlwaysFrom(): EmailAddress | undefined {
    return this._alwaysFrom
  }

  public getAlwaysReplyTo(): EmailAddress | undefined {
    return this._alwaysReplyTo
  }

  /**
   * Apply any configured global overrides (`alwaysTo`, `alwaysFrom`, `alwaysReplyTo`)
   * to a message copy without mutating the caller's object.
   */
  private applyGlobalOverrides(message: EmailMessage): EmailMessage {
    const defaultFrom: EmailFromAddress = {
      name: config.email.from?.name || 'Stacks',
      address: config.email.from?.address || 'no-reply@stacksjs.com',
    }

    const outgoing: EmailMessage = {
      ...message,
      from: this._alwaysFrom || message.from || defaultFrom,
    }

    if (this._alwaysTo) {
      outgoing.to = [this._alwaysTo]
      delete outgoing.cc
      delete outgoing.bcc
    }

    if (this._alwaysReplyTo) {
      outgoing.replyTo = this._alwaysReplyTo
    }
    else if (!hasReplyTo(message.replyTo) && config.email.replyTo?.address) {
      // The app's default reply-to (stacksjs/stacks#3659): a message that
      // names its own keeps it, and `alwaysReplyTo` still wins over both.
      outgoing.replyTo = normalizeSingleAddress(config.email.replyTo.address, config.email.replyTo.name)
    }

    return outgoing
  }

  /**
   * Dispatch an email and report the outcome. Does NOT throw when delivery
   * fails: an unreachable host or a rejected message resolves with
   * `{ success: false, message }`.
   *
   * Wrapping this in `try`/`catch` and counting the absence of an exception as
   * a delivery records every failure as a success: a newsletter went out while
   * its SMTP host was unreachable and was logged as delivered to everyone
   * (stacksjs/stacks#2930). Check `result.success`, or call `sendOrFail()`,
   * which throws `EmailDeliveryError` instead. A misconfigured driver still
   * throws from either.
   */
  public async send(message: EmailMessage): Promise<EmailResult> {
    const driver = this.drivers.get(this.defaultDriver)

    if (!driver) {
      // Surface the typo helpfully — listing what's actually available
      // is far more useful than a bare "not available". Most of the
      // time this hits because `MAIL_MAILER` got typo'd in .env or the
      // user picked a driver name from outdated docs.
      const available = [...this.drivers.keys()].sort().join(', ')
      throw new Error(
        `Email driver '${this.defaultDriver}' is not registered. `
        + `Available drivers: [${available}]. `
        + `Check config.email.default or the MAIL_MAILER environment variable.`,
      )
    }

    const outgoing = this.applyGlobalOverrides(message)

    // Atomic idempotency claim (prevents TOCTOU duplicate sends under concurrency).
    const idemKey = message.idempotencyKey

    if (idemKey) {
      const existingInFlight = Mail.inFlightIdempotency.get(idemKey)
      if (existingInFlight)
        return await existingInFlight

      const work = (async (): Promise<EmailResult> => {
        const claim = await claimEmailIdempotency(idemKey, outgoing)

        if (claim === 'duplicate') {
          const cached = await findEmailByIdempotencyKey(idemKey)
          if (cached) return cached

          return {
            success: false,
            message: `Idempotency key '${idemKey}' is already in flight`,
            provider: 'idempotency',
          }
        }

        let result: EmailResult

        try {
          // Suppression check runs after global overrides so `alwaysTo` evaluates
          // against the actual recipient.
          const suppressionType = await checkSuppressionForFirstRecipient(outgoing)
          result = suppressionType
            ? { success: false, message: `suppressed:${suppressionType}`, provider: 'suppression' }
            : await this.deliver(driver, outgoing)
        }
        catch (err) {
          if (claim === 'claimed')
            await releaseEmailIdempotency(idemKey).catch(() => {})
          throw err
        }

        if (claim === 'claimed') {
          if (result.success)
            await this.recordDelivery(idemKey, result)
          else
            await releaseEmailIdempotency(idemKey).catch(() => {})
        }

        return result
      })()

      Mail.inFlightIdempotency.set(idemKey, work)

      try {
        return await work
      }
      finally {
        if (Mail.inFlightIdempotency.get(idemKey) === work)
          Mail.inFlightIdempotency.delete(idemKey)
      }
    }

    // Suppression check (stacksjs/stacks#1880). Runs AFTER
    // global overrides so an `alwaysTo` redirect
    // evaluates against the actual recipient receiving the message.
    const suppressionType = await checkSuppressionForFirstRecipient(outgoing)
    if (suppressionType) {
      return {
        success: false,
        message: `suppressed:${suppressionType}`,
        provider: 'suppression',
      }
    }

    return this.deliver(driver, outgoing)
  }

  private async deliver(driver: EmailDriver, outgoing: EmailMessage): Promise<EmailResult> {
    const started = mailSentChannel.hasSubscribers ? performance.now() : 0
    const result = await driver.send(outgoing)

    if (mailSentChannel.hasSubscribers) {
      mailSentChannel.publish({
        message: outgoing,
        result,
        driver: this.defaultDriver,
        durationMs: started ? performance.now() - started : 0,
      } satisfies MailSent)
    }

    return result
  }

  /**
   * Record a delivered message under its key. The message is out, so a database
   * that cannot be written to now must not turn this into a failure the caller
   * retries, nor give the key back: the claim stays, and says "in flight" until
   * it lapses.
   */
  private async recordDelivery(key: string, result: EmailResult): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await completeEmailIdempotency(key, result)
        return
      }
      catch (error) {
        if (attempt === 3) {
          log.error(`[email] a message was delivered, but its idempotency key could not be recorded: ${error instanceof Error ? error.message : String(error)}`)
          return
        }

        await new Promise(resolve => setTimeout(resolve, attempt * 100))
      }
    }
  }

  /**
   * Dispatch an email and throw `EmailDeliveryError` when it was not delivered.
   *
   * The one to reach for when the next line assumes the email went out: a
   * `try`/`catch` around it means what it looks like. `send()` resolves with a
   * failure instead, for callers that aggregate outcomes.
   */
  public async sendOrFail(message: EmailMessage): Promise<EmailSent> {
    const result = await this.send(message)
    if (!result.success)
      throw new EmailDeliveryError(result)

    return result
  }

  // Create a new Mail instance with a different driver (doesn't mutate the singleton)
  public use(driver: EmailDriverName): Mail {
    if (!this.drivers.has(driver)) {
      throw new Error(`Email driver '${driver}' is not available`)
    }

    const instance = new Mail({ defaultDriver: driver })
    // Carry over custom-registered drivers and global overrides
    for (const [name, drv] of this.drivers.entries()) {
      instance.drivers.set(name, drv)
    }

    instance._alwaysTo = this._alwaysTo
    instance._alwaysFrom = this._alwaysFrom
    instance._alwaysReplyTo = this._alwaysReplyTo
    return instance
  }

  /**
   * Redirect THIS instance to the in-memory capture driver.
   *
   * `use(driver)` deliberately returns a new `Mail` rather than mutating,
   * because production code sending through one transport should not change
   * what everyone else sends through. A test needs exactly the opposite: the
   * singleton `mail` is what the code under test reaches for, so redirecting a
   * copy proves nothing.
   *
   * Returns the previous driver name, which `restoreDriver()` takes back.
   * `@stacksjs/testing`'s `mailFake()` wraps both and wires the restore to
   * `afterEach` (stacksjs/stacks#2581).
   */
  public fake(): EmailDriverName {
    const previous = this.defaultDriver
    this.defaultDriver = 'capture'
    return previous
  }

  /** Put a driver back after `fake()`. */
  public restoreDriver(driver: EmailDriverName): void {
    this.defaultDriver = driver
  }

  /**
   * Queue an email for background sending via the job system.
   * Falls back to synchronous send if the queue system isn't loaded
   * or the dispatch fails; the failure is logged so a dropped queue
   * doesn't silently degrade to inline sends without anyone noticing
   * (stacksjs/stacks#1871 M-11).
   */
  private buildSendEmailPayload(message: EmailMessage, connection?: QueueConnectionName): SendEmailPayload {
    return {
      message,
      driver: this.defaultDriver,
      ...(connection ? { connection } : {}),
    }
  }

  public async queue(message: EmailMessage, options?: MailQueueOptions): Promise<void> {
    const queueName = options?.queue || 'emails'
    const payload = this.buildSendEmailPayload(message, options?.connection)
    await this.dispatchOrFallback(message, async () => {
      const { job } = await import('@stacksjs/queue')
      let pending = job('SendEmailJob', payload).onQueue(queueName)

      if (payload.connection && typeof (pending as unknown as { onConnection?: (c: string) => typeof pending }).onConnection === 'function') {
        pending = (pending as unknown as { onConnection: (c: string) => typeof pending }).onConnection(payload.connection)
      }

      await pending.dispatch()
    }, { context: 'queue', queueName, ...(payload.connection ? { connection: payload.connection } : {}) })
  }

  /**
   * Queue an email for sending after a delay (in seconds).
   * When `delaySeconds > 0`, never silently sends immediately on queue failure —
   * throwing preserves the caller's delay contract.
   */
  public async later(delaySeconds: number, message: EmailMessage, options?: MailQueueOptions): Promise<void> {
    const queueName = options?.queue || 'emails'
    const payload = this.buildSendEmailPayload(message, options?.connection)
    const dispatchDelayed = async (): Promise<void> => {
      const { job } = await import('@stacksjs/queue')
      let pending = job('SendEmailJob', payload)
        .onQueue(queueName)
        .delay(delaySeconds)

      if (payload.connection && typeof (pending as unknown as { onConnection?: (c: string) => typeof pending }).onConnection === 'function') {
        pending = (pending as unknown as { onConnection: (c: string) => typeof pending }).onConnection(payload.connection)
      }

      await pending.dispatch()
    }

    if (typeof delaySeconds === 'number' && delaySeconds > 0) {
      try {
        await dispatchDelayed()
        return
      }
      catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        log.error(
          '[email] Delayed queue dispatch failed; refusing to send immediately to preserve delay contract.',
          { context: 'later', delaySeconds, queueName, ...(payload.connection ? { connection: payload.connection } : {}), reason },
        )
        throw error
      }
    }

    await this.dispatchOrFallback(message, dispatchDelayed, { context: 'later', delaySeconds, queueName, ...(payload.connection ? { connection: payload.connection } : {}) })
  }

  /**
   * Queue an email on a specific named queue.
   */
  public async queueOn(queueName: string, message: EmailMessage, options?: Omit<MailQueueOptions, 'queue'>): Promise<void> {
    const payload = this.buildSendEmailPayload(message, options?.connection)
    await this.dispatchOrFallback(message, async () => {
      const { job } = await import('@stacksjs/queue')
      let pending = job('SendEmailJob', payload).onQueue(queueName)

      if (payload.connection && typeof (pending as unknown as { onConnection?: (c: string) => typeof pending }).onConnection === 'function') {
        pending = (pending as unknown as { onConnection: (c: string) => typeof pending }).onConnection(payload.connection)
      }

      await pending.dispatch()
    }, { context: 'queueOn', queueName, ...(payload.connection ? { connection: payload.connection } : {}) })
  }

  /**
   * Run the queue-dispatch closure; if it throws (queue package not
   * loaded, broker connection lost, serializer crash, …) log the
   * failure and fall back to a synchronous send. Previously the
   * dispatch error was swallowed and apps had no signal that their
   * background-send pipeline had silently degraded to inline sends —
   * worth knowing before a worker's worth of sends starts blocking
   * the request thread. See stacksjs/stacks#1871 M-11.
   */
  private async dispatchOrFallback(
    message: EmailMessage,
    dispatch: () => Promise<void>,
    logExtra: Record<string, unknown>,
  ): Promise<void> {
    try {
      await dispatch()
      return
    }
    catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      log.warn(
        '[email] Queue dispatch failed; falling back to synchronous send. '
        + 'Background email pipeline is degraded - check the queue worker / broker.',
        { ...logExtra, reason },
      )
    }

    await this.sendOrFail(message)
  }
}

function normalizeSingleAddress(address: string | EmailAddress, name?: string): EmailAddress {
  if (typeof address === 'string') {
    return name ? { address, name } : { address }
  }

  return name ? { ...address, name } : { ...address }
}

/**
 * Walk every recipient on a message (to / cc / bcc) and consult
 * the suppression list. Returns the matched suppression type for
 * the FIRST suppressed recipient so the caller can surface a
 * structured "rejected" result. Returns `null` when all recipients
 * pass the policy check.
 *
 * Short-circuits on first match — a 100-recipient broadcast with
 * one suppressed address is still a fast no-op rather than 100
 * round-trips. See stacksjs/stacks#1880.
 */
function hasReplyTo(replyTo: EmailMessage['replyTo']): boolean {
  if (Array.isArray(replyTo))
    return replyTo.length > 0

  return Boolean(replyTo)
}

async function checkSuppressionForFirstRecipient(message: EmailMessage): Promise<string | null> {
  const recipients = collectRecipientAddresses(message)
  if (recipients.length === 0) return null

  for (const addr of recipients) {
    const matched = await checkSuppressionFor(addr, message.tag)
    if (matched) return matched
  }

  return null
}

/**
 * Flatten the message's recipient fields (to / cc / bcc) into a
 * single string-list. Tolerates the four shapes the framework
 * accepts: string, string[], EmailAddress, EmailAddress[].
 */
function collectRecipientAddresses(message: EmailMessage): string[] {
  const out: string[] = []
  const pushOne = (v: unknown) => {
    if (typeof v === 'string') { out.push(v); return }
    if (v && typeof v === 'object' && 'address' in v && typeof (v as { address: unknown }).address === 'string')
      out.push((v as { address: string }).address)
  }

  for (const field of ['to', 'cc', 'bcc'] as const) {
    const v = (message as unknown as Record<string, unknown>)[field]
    if (!v) continue

    if (Array.isArray(v)) {
      for (const item of v) pushOne(item)
    }
    else {
      pushOne(v)
    }
  }

  return out
}

// Export a singleton instance — reads default driver from config lazily so
// module-load order doesn't matter. Reading `config.email.default` here at
// eval time hits a TDZ when the auto-imports barrel pulls in app/Jobs files
// (which import @stacksjs/email) while @stacksjs/config is still resolving
// its `await import('~/config/*')` chain. Deferring the read to first method
// call sidesteps the cycle entirely without changing the public API.
let _mail: Mail | undefined

function getMail(): Mail {
  if (!_mail) {
    // An app that named a mailer keeps it. One that did not, and is connected
    // to CommsHQ, sends through CommsHQ where mail really goes out: the same
    // way BugHQ and LogHQ switch on from the key `hq:connect` wrote.
    const driver = resolveDefaultMailDriver({
      configured: (config)?.email?.default || process.env.MAIL_MAILER,
      explicit: Boolean(process.env.MAIL_MAILER || process.env.MAIL_DRIVER),
      commshqKey: (config)?.services?.commshq?.key || process.env.COMMSHQ_KEY,
      commshqMail: (config)?.services?.commshq?.mail,
      environment: process.env.APP_ENV || (config)?.app?.env,
      testMail: process.env.STACKS_TEST_MAIL,
    })
    _mail = new Mail({ defaultDriver: driver })
  }

  return _mail
}

export const mail: Mail = new Proxy({} as Mail, {
  get(_t, prop) {
    return (getMail() as unknown as Record<string | symbol, unknown>)[prop]
  },
  set(_t, prop, value) {
    ;(getMail() as unknown as Record<string | symbol, unknown>)[prop] = value
    return true
  },
}) as Mail
