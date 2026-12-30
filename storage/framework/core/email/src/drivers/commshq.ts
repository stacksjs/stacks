import type { EmailAddress, EmailAttachment, EmailMessage, EmailResult, EmailSuppressedRecipient } from '@stacksjs/types'
import { config } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import type { TemplateOptions } from '../template'
import { templateByName } from '../template'
import { filterStringHeaders } from '../validation'
import type { SuppressionType } from '../suppression'
import { suppress } from '../suppression'
import { emitEmailBounceHard, emitEmailComplaint, emitEmailSuppressed, emitEmailUnsubscribe, emitMailSuppressed } from '../webhook-events'
import { BaseEmailDriver } from './base'
import { attachmentBase64 } from '../attachment-content'

/**
 * Send through CommsHQ, with the key `buddy hq:connect commshq` wrote.
 *
 * CommsHQ sends the message from the app's own domain once that domain is
 * verified, signed with the domain's DKIM key, and from an address of its own
 * until then. The app says who the mail is from; whether that address may be
 * used yet is the service's decision, and its answer says which was used.
 *
 * The key and the origin are `config.services.commshq`, where every HQ
 * service's are. Nothing here reads SMTP settings: an app connected to
 * CommsHQ needs no mail server of its own.
 */

/** Which mail driver an app sends with when nothing more specific was said. */
export function resolveDefaultMailDriver(input: {
  /** `config.email.default`. */
  configured?: string
  /** True when MAIL_MAILER or MAIL_DRIVER is set: the app chose, and that wins. */
  explicit: boolean
  /** `config.services.commshq.key`. */
  commshqKey?: string
  /** `config.services.commshq.mail`: `false` keeps the app's own mailer. */
  commshqMail?: boolean
  environment?: string
  /** `STACKS_TEST_MAIL`: `configured` lets a test run send with the configured mailer. */
  testMail?: string
}): string {

  // A test run never sends real mail, whatever `.env` names: it is captured
  // in memory, where `mailFake()` and `sentEmails()` read it (Laravel's
  // `MAIL_MAILER=array` in phpunit.xml). Without this a listener that mails
  // outside a `mailFake()` sent through SES, the unconfigured default, with
  // whatever AWS credentials the machine had. `STACKS_TEST_MAIL=configured`
  // keeps the configured mailer for a run that deliberately sends, as
  // `STACKS_TEST_DATABASE=configured` keeps the configured database.
  if (['test', 'testing'].includes(String(input.environment || '')) && input.testMail !== 'configured')
    return 'capture'
  if (input.explicit && input.configured)
    return input.configured
  if (input.commshqMail === false)
    return input.configured || 'ses'
  // Connected, and running where mail should really go out. Elsewhere the
  // configured default stands, which for an app is the log driver: a
  // developer's machine must not send real mail because a key is in `.env`.
  if (input.commshqKey && ['production', 'prod', 'staging', 'stage'].includes(String(input.environment || '')))
    return 'commshq'

  return input.configured || 'ses'
}

export interface CommsHqAttachment {
  filename: string
  content: string
  contentType: string
  contentId?: string
}

interface CommsHqSendBody {
  from?: { name?: string, address: string }
  to: string[]
  cc?: string[]
  bcc?: string[]
  replyTo?: string[]
  subject: string
  html?: string
  text?: string
  headers?: Record<string, string>
  idempotencyKey?: string
  attachments?: CommsHqAttachment[]
  unique_args?: Record<string, string | number | boolean | null>
  ip_pool?: string
  ip?: string
  sandbox?: boolean
  cluster_id?: string
  tenant_id?: string
  template_id?: string
  variables?: Record<string, unknown>
}

type AttachmentWithContentId = EmailAttachment & {
  contentId?: string
  cid?: string
}


function serializeCommsHqAttachment(attachment: AttachmentWithContentId): CommsHqAttachment {
  const rawContentId = attachment.contentId ?? attachment.cid
  const contentId = typeof rawContentId === 'string' && rawContentId.trim().length > 0
    ? rawContentId.trim()
    : undefined
  return {
    filename: attachment.filename,
    content: attachmentBase64(attachment),
    contentType: attachment.contentType || 'application/octet-stream',
    ...(contentId ? { contentId } : {}),
  }
}

export class CommsHqDriver extends BaseEmailDriver {
  public name = 'commshq'

  private settings(): { url: string, key: string } {
    const service = config.services?.commshq
    return {
      url: String(service?.url || process.env.COMMSHQ_URL || 'https://commshq.org').replace(/\/+$/, ''),
      key: String(service?.key || process.env.COMMSHQ_KEY || ''),
    }
  }

  /** What is posted for a message. Kept apart from `send` so it can be read without a network. */
  public body(message: EmailMessage, html: string | undefined, text?: string): CommsHqSendBody {
    const from: EmailAddress | undefined = message.from ?? (config.email?.from?.address
      ? { name: config.email.from.name, address: config.email.from.address }
      : undefined)
    const replyTo = this.formatAddressList(message.replyTo)
    const cc = this.formatAddresses(message.cc)
    const bcc = this.formatAddresses(message.bcc)
    const safeHeaders = filterStringHeaders(message.headers)
    const finalText = text ?? message.text
    const attachments = message.attachments?.length
      ? message.attachments.map(att => serializeCommsHqAttachment(att as AttachmentWithContentId))
      : undefined
    const ext = message as EmailMessage & {
      uniqueArgs?: Record<string, string | number | boolean | null>
      ipPool?: string
      ip?: string
      sandbox?: boolean
      clusterId?: string
      tenant?: string
      hostedTemplateId?: string
      variables?: Record<string, unknown>
    }
    return {
      ...(from ? { from: { name: from.name, address: from.address } } : {}),
      to: this.formatAddresses(message.to),
      ...(cc.length ? { cc } : {}),
      ...(bcc.length ? { bcc } : {}),
      ...(replyTo.length ? { replyTo } : {}),
      subject: message.subject,
      ...(html ? { html } : {}),
      ...(finalText ? { text: finalText } : {}),
      ...(safeHeaders && Object.keys(safeHeaders).length ? { headers: safeHeaders } : {}),
      ...(message.idempotencyKey ? { idempotencyKey: message.idempotencyKey } : {}),
      ...(attachments ? { attachments } : {}),
      ...(ext.uniqueArgs ? { unique_args: ext.uniqueArgs } : {}),
      ...(ext.ipPool ? { ip_pool: ext.ipPool } : {}),
      ...(ext.ip ? { ip: ext.ip } : {}),
      ...(ext.sandbox !== undefined ? { sandbox: ext.sandbox } : {}),
      ...(ext.clusterId ? { cluster_id: ext.clusterId } : {}),
      ...(ext.tenant ? { tenant_id: ext.tenant } : {}),
      ...(ext.hostedTemplateId ? { template_id: ext.hostedTemplateId } : {}),
      ...(ext.variables ? { variables: ext.variables } : {}),
    }
  }

  public async send(message: EmailMessage, options?: TemplateOptions): Promise<EmailResult> {
    const { url, key } = this.settings()
    log.info('Sending email via CommsHQ...', { provider: this.name, to: message.to, subject: message.subject })
    let suppressed: EmailSuppressedRecipient[] = []

    try {
      this.validateMessage(message)
      if (!key)
        throw new Error('[commshq] No key is configured. Run `buddy hq:connect commshq`, which writes COMMSHQ_KEY.')

      let html = message.html
      let text = message.text

      if (message.template) {
        const rendered = await templateByName(message.template, options)

        if (rendered && 'html' in rendered) {
          html = rendered.html || html
          text = text || rendered.text
        }
      }

      const body = this.body(message, html, text)
      const response = await fetch(`${url}/api/v1/send`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      })
      const answer = await response.json().catch(() => null) as { id?: string, error?: string, suppressed?: unknown } | null
      // Recipients CommsHQ skipped because they bounced, complained or
      // unsubscribed (stacksjs/stacks#3660): recorded here, so the next send
      // to them stops before it leaves, and announced, so the app can mark them.
      suppressed = commsHqSuppressed(answer?.suppressed)

      // The legacy response identifies every To recipient as suppressed but
      // does not return the addresses or tell us anything about Cc and Bcc.
      if (response.status === 422 && answer?.suppressed === undefined
        && answer?.error === 'Every recipient in to is suppressed: they bounced, complained or unsubscribed') {
        const addresses = new Set(body.to.map(recipient => (/<([^<>]+)>\s*$/.exec(recipient)?.[1] ?? recipient).trim().toLowerCase()))
        suppressed = [...addresses].map(address => ({ address }))
      }

      await recordCommsHqSuppressions(suppressed, answer)
      if (!response.ok)
        throw new Error(`[commshq] ${answer?.error || `The service answered ${response.status}`}`)

      return withSuppressedRecipients(await this.handleSuccess(message, answer?.id), suppressed)
    }
    catch (error) {
      return withSuppressedRecipients(await this.handleError(error, message), suppressed)
    }
  }
}

function withSuppressedRecipients(result: EmailResult, suppressed: EmailSuppressedRecipient[]): EmailResult {
  if (suppressed.length === 0)
    return result

  return { ...result, suppressed, metadata: { ...result.metadata, suppressed: suppressed.map(entry => entry.address) } }
}

/** A recipient CommsHQ refused, and why when it said. */
export type CommsHqSuppressedRecipient = EmailSuppressedRecipient

/**
 * The `suppressed` list of a CommsHQ send answer: addresses, or
 * `{ address, reason }` entries. Anything else is ignored.
 */
export function commsHqSuppressed(value: unknown): CommsHqSuppressedRecipient[] {
  if (!Array.isArray(value))
    return []

  const out: CommsHqSuppressedRecipient[] = []

  for (const entry of value) {
    if (typeof entry === 'string' && entry.includes('@'))
      out.push({ address: entry })
    else if (entry && typeof entry === 'object' && typeof (entry as { address?: unknown }).address === 'string' && (entry as { address: string }).address.includes('@')) {
      const reason = (entry as { reason?: unknown }).reason
      out.push({ address: (entry as { address: string }).address, ...(typeof reason === 'string' && reason ? { reason } : {}) })
    }
  }

  return out
}

/** The local suppression type for a CommsHQ reason; `manual` when it gave none this framework knows. */
export function commsHqSuppressionType(reason: string | undefined): SuppressionType {
  return reason === 'bounce' || reason === 'complaint' || reason === 'unsubscribe' ? reason : 'manual'
}

async function recordCommsHqSuppressions(recipients: CommsHqSuppressedRecipient[], raw: unknown): Promise<void> {
  for (const { address, reason } of recipients) {
    const type = commsHqSuppressionType(reason)

    try {
      await suppress(address, type, reason ? `commshq: ${reason}` : 'commshq')
    }
    catch (error) {
      log.warn(`[commshq] Could not record that ${address} is suppressed: ${error instanceof Error ? error.message : String(error)}`)
    }

    await emitMailSuppressed({ address, type, provider: 'commshq' })
    const payload = { email: address, provider: 'commshq' as const, ...(reason ? { reason } : {}), raw }
    await emitEmailSuppressed(payload)
    if (type === 'bounce')
      await emitEmailBounceHard(payload)
    else if (type === 'complaint')
      await emitEmailComplaint(payload)
    else if (type === 'unsubscribe')
      await emitEmailUnsubscribe(payload)
  }
}

export interface CommsHqClientOptions {
  /** CommsHQ origin. Defaults to `config.services.commshq.url` or `https://commshq.org`. */
  url?: string
  /** Send key (`COMMSHQ_KEY`). Defaults to `config.services.commshq.key`. */
  key?: string
  /** Request timeout in milliseconds. Defaults to 15000. */
  timeoutMs?: number
  /** Custom fetch implementation for tests. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
}

export type CommsHqApiResult<T>
  = | { ok: true, status: number, data: T }
    | { ok: false, status?: number, error: string }

export interface CommsHqContactInput {
  email: string
  firstName?: string
  lastName?: string
  /** Optional CommsHQ audience public id to attach the contact to. */
  audience?: string
  /** Flat scalar properties stored on the contact. */
  properties?: Record<string, string | number | boolean | null>
}

export interface CommsHqContactResult {
  id: string
  email: string
  created: boolean
  audience: boolean
}

export interface CommsHqSignupFormInput {
  /** HTTPS origin of the site hosting the form, e.g. `https://stacksjs.com`. */
  origin: string
  /** Optional display name for the signup list. */
  listName?: string
}

export interface CommsHqSignupFormResult {
  id: string
  submitUrl: string
  audienceId: string | null
}

function resolveCommsHqSettings(options: CommsHqClientOptions = {}): { url: string, key: string } {
  const service = config.services?.commshq
  return {
    url: String((options.url !== undefined ? options.url : (service?.url || process.env.COMMSHQ_URL)) || 'https://commshq.org').replace(/\/+$/, ''),
    key: String(options.key !== undefined ? options.key : (service?.key || process.env.COMMSHQ_KEY || '')).trim(),
  }
}

async function callCommsHqApi<T>(
  path: string,
  body: unknown,
  options: CommsHqClientOptions = {},
): Promise<CommsHqApiResult<T>> {
  const { url, key } = resolveCommsHqSettings(options)
  if (!key)
    return { ok: false, error: '[commshq] No key is configured. Run `buddy hq:connect commshq`, which writes COMMSHQ_KEY.' }

  const send = options.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init))

  try {
    const response = await send(`${url}${path}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    })
    const payload = await response.json().catch(() => null) as { data?: T, error?: string } | T | null

    if (!response.ok) {
      const error = payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
        ? payload.error
        : `CommsHQ answered ${response.status}`
      return { ok: false, status: response.status, error }
    }

    const data = payload && typeof payload === 'object' && 'data' in payload && payload.data !== undefined
      ? payload.data as T
      : payload as T
    return { ok: true, status: response.status, data }
  }
  catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Add or update a contact in the app's CommsHQ workspace (`POST /api/v1/app/contacts`).
 * Never throws; returns a typed result.
 */
export function upsertCommsHqContact(
  input: CommsHqContactInput,
  options: CommsHqClientOptions = {},
): Promise<CommsHqApiResult<CommsHqContactResult>> {
  return callCommsHqApi<CommsHqContactResult>('/api/v1/app/contacts', input, options)
}

/**
 * Provision or fetch the app's hosted double-opt-in signup form (`POST /api/v1/app/signup-form`).
 * Never throws; returns a typed result.
 */
export function provisionCommsHqSignupForm(
  input: CommsHqSignupFormInput,
  options: CommsHqClientOptions = {},
): Promise<CommsHqApiResult<CommsHqSignupFormResult>> {
  return callCommsHqApi<CommsHqSignupFormResult>('/api/v1/app/signup-form', input, options)
}

export interface CommsHqBulkRecipient {
  email: string
  variables?: Record<string, unknown>
  unique_args?: Record<string, string | number | boolean | null>
}

export interface CommsHqBulkSendInput {
  from: string
  subject?: string
  html?: string
  text?: string
  template_id?: string
  reference?: string
  cluster_id?: string
  recipients: readonly CommsHqBulkRecipient[]
}

/**
 * Queue a paced bulk send (up to 10,000 recipients per request) through CommsHQ (`POST /api/v1/emails/bulk`).
 */
export function sendCommsHqBulk(
  input: CommsHqBulkSendInput,
  options: CommsHqClientOptions = {},
): Promise<CommsHqApiResult<{ id: string, status: string, total_recipients: number }>> {
  return callCommsHqApi('/api/v1/emails/bulk', input, options)
}

/**
 * Redeem and verify a single-use CommsShield anti-bot token server-side (`POST /shield/v1/verify`).
 */
export async function verifyCommsShieldToken(
  input: { token: string, secretKey: string },
  options: Omit<CommsHqClientOptions, 'key'> = {},
): Promise<CommsHqApiResult<{ valid: boolean, passed: boolean, verdict: string, reasons: string[], hostname?: string | null, email?: string | null }>> {
  return callCommsHqApi('/shield/v1/verify', { token: input.token, secret_key: input.secretKey }, { ...options, key: input.secretKey })
}

/**
 * Look up delivery diagnostics and suppression state for a single recipient (`GET /api/v1/recipients?email=...`).
 */
export async function lookupCommsHqRecipient(
  email: string,
  options: CommsHqClientOptions = {},
): Promise<CommsHqApiResult<{ recipient: string, suppressed: boolean, summary: string, customer_explanation: string, next_step: string }>> {
  const { url, key } = resolveCommsHqSettings(options)
  if (!key)
    return { ok: false, error: '[commshq] No key is configured. Run `buddy hq:connect commshq`, which writes COMMSHQ_KEY.' }

  const send = options.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init))
  try {
    const response = await send(`${url}/api/v1/recipients?email=${encodeURIComponent(email)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    })
    const payload = await response.json().catch(() => null) as Record<string, any> | null
    if (!response.ok) return { ok: false, status: response.status, error: String(payload?.error || `CommsHQ answered ${response.status}`) }

    return { ok: true, status: response.status, data: payload as any }
  }
  catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export default CommsHqDriver
