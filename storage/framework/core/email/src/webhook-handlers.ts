/**
 * High-level webhook processors (stacksjs/stacks#1881).
 *
 * Each `handle<Provider>Webhook(req, config)` function does the
 * full pipeline:
 *
 *   1. Read the raw request body (signature verification needs the
 *      exact bytes the provider signed — not the re-serialized
 *      output of req.json())
 *   2. Verify the provider's signature; reject 401 on failure
 *   3. Parse the event id; consult `email_webhook_events` for dedup
 *   4. Classify the event (hard-bounce vs soft, complaint, etc.)
 *   5. Record a suppression for hard bounces + complaints +
 *      unsubscribes via the #1880 `suppress()` helper
 *   6. Fire the framework events listeners subscribe to
 *
 * The route handlers in `defaults/routes/email-webhooks.ts` are
 * thin shells that call these functions and return the
 * appropriate HTTP response.
 */

import { createHash } from 'node:crypto'
import { suppress } from './suppression'
import { recordWebhookEventOrSkip, releaseWebhookEvent } from './webhook-dedup'
import type { EmailEventClassification, EmailEventPayload, EmailWebhookProvider } from './webhook-events'
import {
  emitEmailBounceHard,
  emitEmailBounceSoft,
  emitEmailComplaint,
  emitEmailUnsubscribe,
  suppressionTypeFor,
} from './webhook-events'
import {
  verifyCommsHqSignature,
  verifyMailgunSignature,
  verifyPostmarkAuth,
  verifyPostShibaSignature,
  verifySendgridSignature,
  verifySesSnsSignature,
} from './webhook-signatures'

export type WebhookResult =
  | {
    status: 200
    body: {
      ok: true
      processed: boolean
      reason?: string
      classification?: EmailEventClassification
    }
  }
  | {
    status: 400 | 401 | 502 | (number & {})
    body: {
      ok: false
      reason: string
      processed?: false
    }
  }

const OK_DUPLICATE: WebhookResult = { status: 200, body: { ok: true, processed: false, reason: 'duplicate' } }

export function resolveDedupKey(
  provider: EmailWebhookProvider | (string & {}),
  rawId: unknown,
  rawBody: string,
): string {
  const id = typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId).trim() : ''
  if (id.length > 0) return id

  return `sha256:${createHash('sha256').update(`${provider}:${rawBody}`).digest('hex')}`
}

function unauthorized(reason: string): WebhookResult {
  return { status: 401, body: { ok: false, reason } }
}

function badRequest(reason: string): WebhookResult {
  return { status: 400, body: { ok: false, reason } }
}

/**
 * Side-effect helper invoked after a verified, deduplicated event:
 *   - records a suppression for hard-bounce / complaint / unsubscribe
 *   - fires the appropriate framework event
 *
 * Soft bounces are NOT auto-suppressed (the next send may succeed)
 * but they DO fire the event so listeners can update retry policy.
 */
async function dispatchClassifiedEvent(
  classification: EmailEventClassification,
  payload: EmailEventPayload,
): Promise<void> {
  const suppressionType = suppressionTypeFor(classification)

  if (suppressionType) {
    await suppress(payload.email, suppressionType, payload.reason)
  }

  switch (classification) {
    case 'bounce-hard': await emitEmailBounceHard(payload); break
    case 'bounce-soft': await emitEmailBounceSoft(payload); break
    case 'complaint':   await emitEmailComplaint(payload);  break
    case 'unsubscribe': await emitEmailUnsubscribe(payload); break
    case 'delivered':   /* no suppression; no built-in emit yet */ break
  }
}

// =============================================================================
// Mailgun
// =============================================================================

interface MailgunWebhookPayload {
  signature: { timestamp: string, token: string, signature: string }
  'event-data': {
    id: string
    event: 'failed' | 'complained' | 'unsubscribed' | 'delivered' | string
    severity?: 'temporary' | 'permanent'
    recipient: string
    reason?: string
    [k: string]: unknown
  }
}

export interface MailgunWebhookConfig {
  signingKey: string
  toleranceSeconds?: number
}

export async function handleMailgunWebhook(rawBody: string, config: MailgunWebhookConfig): Promise<WebhookResult> {
  let parsed: MailgunWebhookPayload
  try { parsed = JSON.parse(rawBody) as MailgunWebhookPayload }
  catch { return badRequest('invalid-json') }

  const sig = parsed.signature
  const event = parsed['event-data']
  if (!sig || !event) return badRequest('missing-fields')

  const v = verifyMailgunSignature({
    timestamp: sig.timestamp,
    token: sig.token,
    signature: sig.signature,
    signingKey: config.signingKey,
    toleranceSeconds: config.toleranceSeconds,
  })
  if (!v.ok) return unauthorized(v.reason)

  const tokenKey = `token:${sig.token}`
  const freshToken = await recordWebhookEventOrSkip('mailgun', tokenKey)
  if (!freshToken) return OK_DUPLICATE

  const eventKey = resolveDedupKey('mailgun', event.id, rawBody)
  const fresh = await recordWebhookEventOrSkip('mailgun', eventKey)
  if (!fresh) return OK_DUPLICATE

  const classification = classifyMailgunEvent(event.event, event.severity)
  if (!classification) return { status: 200, body: { ok: true, processed: false, reason: 'unhandled-event' } }

  try {
    await dispatchClassifiedEvent(classification, {
      email: event.recipient,
      provider: 'mailgun',
      reason: event.reason,
      raw: event,
    })
  }
  catch (err) {
    await releaseWebhookEvent('mailgun', eventKey).catch(() => {})
    await releaseWebhookEvent('mailgun', tokenKey).catch(() => {})
    throw err
  }

  return { status: 200, body: { ok: true, processed: true, classification } }
}

function classifyMailgunEvent(event: string, severity: string | undefined): EmailEventClassification | null {
  switch (event) {
    case 'failed':       return severity === 'temporary' ? 'bounce-soft' : 'bounce-hard'
    case 'complained':   return 'complaint'
    case 'unsubscribed': return 'unsubscribe'
    case 'delivered':    return 'delivered'
    default:             return null
  }
}

// =============================================================================
// Postmark
// =============================================================================

interface PostmarkWebhookPayload {
  RecordType: 'Bounce' | 'SpamComplaint' | 'SubscriptionChange' | 'Delivery' | string
  MessageID?: string
  ID?: number | string
  Email?: string
  Recipient?: string
  Type?: string
  TypeCode?: number
  Description?: string
  SuppressSending?: boolean
  [k: string]: unknown
}

export interface PostmarkWebhookConfig {
  username: string
  password: string
  ipAllowlist?: ReadonlyArray<string>
}

export async function handlePostmarkWebhook(
  rawBody: string,
  authorizationHeader: string | null,
  sourceIp: string | undefined,
  config: PostmarkWebhookConfig,
): Promise<WebhookResult> {
  const v = verifyPostmarkAuth({
    authorizationHeader,
    expectedUsername: config.username,
    expectedPassword: config.password,
    sourceIp,
    ipAllowlist: config.ipAllowlist,
  })
  if (!v.ok) return unauthorized(v.reason)

  let parsed: PostmarkWebhookPayload
  try { parsed = JSON.parse(rawBody) as PostmarkWebhookPayload }
  catch { return badRequest('invalid-json') }

  // Scope Postmark dedup keys by RecordType + timestamp when falling back to MessageID
  // so a Delivery event never collides with a later SpamComplaint or SubscriptionChange.
  const postmarkTimestamp = parsed.BouncedAt ?? parsed.DeliveredAt ?? parsed.ChangedAt ?? parsed.ReceivedAt ?? ''
  const rawPostmarkId = parsed.ID !== undefined && parsed.ID !== null && String(parsed.ID).trim() !== ''
    ? `${parsed.RecordType || 'event'}:${String(parsed.ID).trim()}`
    : (parsed.MessageID
        ? `${parsed.RecordType || 'event'}:${String(parsed.MessageID).trim()}${postmarkTimestamp ? `:${String(postmarkTimestamp)}` : ''}`
        : undefined)
  const eventId = resolveDedupKey('postmark', rawPostmarkId, rawBody)
  const email = String(parsed.Email ?? parsed.Recipient ?? '')
  if (!email) return badRequest('missing-recipient')

  const fresh = await recordWebhookEventOrSkip('postmark', eventId)
  if (!fresh) return OK_DUPLICATE

  const classification = classifyPostmarkEvent(parsed)
  if (!classification) return { status: 200, body: { ok: true, processed: false, reason: 'unhandled-event' } }

  try {
    await dispatchClassifiedEvent(classification, {
      email,
      provider: 'postmark',
      reason: parsed.Description,
      raw: parsed,
    })
  }
  catch (err) {
    await releaseWebhookEvent('postmark', eventId).catch(() => {})
    throw err
  }

  return { status: 200, body: { ok: true, processed: true, classification } }
}

function classifyPostmarkEvent(msg: PostmarkWebhookPayload): EmailEventClassification | null {
  switch (msg.RecordType) {
    case 'Bounce':
      // Postmark TypeCode === 1 is hard bounce; 2-7 are soft variants
      // (transient SMTP, mailbox-full, etc.). Anything else falls through.
      return msg.TypeCode === 1 ? 'bounce-hard' : 'bounce-soft'
    case 'SpamComplaint':       return 'complaint'
    case 'SubscriptionChange':  return msg.SuppressSending ? 'unsubscribe' : null
    case 'Delivery':            return 'delivered'
    default:                    return null
  }
}

// =============================================================================
// SES (via SNS)
// =============================================================================

interface SesNotificationPayload {
  /** Set on messages from an identity's feedback notifications. */
  notificationType?: 'Bounce' | 'Complaint' | 'Delivery' | string
  /** Set instead when a configuration set publishes its events to SNS. */
  eventType?: 'Bounce' | 'Complaint' | 'Delivery' | string
  bounce?: {
    bounceType: 'Permanent' | 'Transient' | 'Undetermined'
    bouncedRecipients: Array<{ emailAddress: string, diagnosticCode?: string }>
  }
  complaint?: {
    complainedRecipients: Array<{ emailAddress: string }>
    complaintFeedbackType?: string
  }
  delivery?: {
    recipients: string[]
  }
}

export interface SesWebhookConfig {
  /**
   * Optional override for the cert-URL host regex. Default matches
   * `sns.<region>.amazonaws.com`. Override only if you proxy SNS
   * through your own infrastructure.
   */
  certUrlHostAllowlist?: RegExp
  /**
   * Inject a cert fetcher for tests / proxied environments. Default
   * uses the global fetch.
   */
  fetchCert?: (url: string) => Promise<string>
  /**
   * Expected SNS TopicArn (or list of allowed TopicArns). Falls back to
   * `process.env.SES_SNS_TOPIC_ARN` when omitted.
   */
  expectedTopicArn?: string | ReadonlyArray<string>
  /**
   * Maximum age of SNS `Timestamp` in seconds. Default 3600 (1 hour).
   */
  toleranceSeconds?: number
  /**
   * When `true`, SubscriptionConfirmation messages will GET the
   * `SubscribeURL` automatically to confirm the subscription. Set
   * `false` to require manual confirmation. Default `true`.
   */
  autoConfirmSubscriptions?: boolean
  /**
   * Accept the SHA-1 signatures of a topic whose `SignatureVersion` is still 1.
   * Falls back to `email.webhooks.ses.allowSha1`. Default `false`.
   */
  allowSha1?: boolean
}

export async function handleSesWebhook(rawBody: string, config: SesWebhookConfig = {}): Promise<WebhookResult> {
  let snsMessage: import('./webhook-signatures').SesSnsSignatureInput['message']
  try { snsMessage = JSON.parse(rawBody) }
  catch { return badRequest('invalid-json') }

  const rawExpected = config.expectedTopicArn ?? (process.env.SES_SNS_TOPIC_ARN || undefined)
  const expectedTopicArn = Array.isArray(rawExpected)
    ? rawExpected.map(t => t.trim()).filter(Boolean)
    : typeof rawExpected === 'string' && rawExpected.trim().length > 0
      ? rawExpected.trim()
      : undefined
  if (!expectedTopicArn || (Array.isArray(expectedTopicArn) && expectedTopicArn.length === 0))
    return unauthorized('missing-config')

  const v = await verifySesSnsSignature({
    message: snsMessage,
    certUrlHostAllowlist: config.certUrlHostAllowlist,
    fetchCert: config.fetchCert,
    expectedTopicArn,
    toleranceSeconds: config.toleranceSeconds,
    allowSha1: config.allowSha1,
  })
  if (!v.ok) return unauthorized(v.reason)

  // Handle SNS topic management messages
  if (snsMessage.Type === 'SubscriptionConfirmation') {
    if (config.autoConfirmSubscriptions === false) {
      return { status: 200, body: { ok: true, processed: false, reason: 'subscription-pending' } }
    }

    if (!snsMessage.SubscribeURL) {
      return badRequest('missing-subscribe-url')
    }

    const { isTrustedSnsUrl } = await import('./webhook-signatures')
    if (!isTrustedSnsUrl(snsMessage.SubscribeURL, config.certUrlHostAllowlist, false)) {
      return unauthorized('untrusted-cert-url')
    }

    try {
      // GET the validated SubscribeURL without following redirects
      const res = await fetch(snsMessage.SubscribeURL, { redirect: 'error', signal: AbortSignal.timeout(10_000) })
      await res.body?.cancel().catch(() => {})

      if (!res.ok) {
        return { status: 502, body: { ok: false, processed: false, reason: `subscription-confirm-failed:${res.status}` } }
      }
    }
    catch {
      return { status: 502, body: { ok: false, processed: false, reason: 'subscription-confirm-failed' } }
    }

    return { status: 200, body: { ok: true, processed: true, reason: 'subscription-confirmed' } }
  }

  if (snsMessage.Type === 'UnsubscribeConfirmation') {
    return { status: 200, body: { ok: true, processed: true, reason: 'subscription-removed' } }
  }

  // Notification — parse the inner SES message
  let innerMessage: SesNotificationPayload
  try { innerMessage = JSON.parse(snsMessage.Message) }
  catch { return badRequest('invalid-inner-json') }

  const kind = innerMessage.notificationType ?? innerMessage.eventType
  const sesDedupKey = resolveDedupKey('ses', snsMessage.MessageId, rawBody)
  const fresh = await recordWebhookEventOrSkip('ses', sesDedupKey)
  if (!fresh) return OK_DUPLICATE

  // SES bounces / complaints can list multiple recipients. We
  // dispatch one event per recipient so listeners don't have to
  // unpack the SES envelope themselves.
  const dispatched: EmailEventClassification[] = []

  try {
    if (kind === 'Bounce' && innerMessage.bounce && Array.isArray(innerMessage.bounce.bouncedRecipients)) {
      const classification: EmailEventClassification = innerMessage.bounce.bounceType === 'Permanent' ? 'bounce-hard' : 'bounce-soft'

      for (const r of innerMessage.bounce.bouncedRecipients) {
        if (!r?.emailAddress) continue

        await dispatchClassifiedEvent(classification, {
          email: r.emailAddress,
          provider: 'ses',
          reason: r.diagnosticCode,
          raw: innerMessage,
        })
        dispatched.push(classification)
      }
    }
    else if (kind === 'Complaint' && innerMessage.complaint && Array.isArray(innerMessage.complaint.complainedRecipients)) {
      for (const r of innerMessage.complaint.complainedRecipients) {
        if (!r?.emailAddress) continue

        await dispatchClassifiedEvent('complaint', {
          email: r.emailAddress,
          provider: 'ses',
          reason: innerMessage.complaint.complaintFeedbackType,
          raw: innerMessage,
        })
        dispatched.push('complaint')
      }
    }
    else if (kind === 'Delivery' && innerMessage.delivery && Array.isArray(innerMessage.delivery.recipients)) {
      for (const r of innerMessage.delivery.recipients) {
        if (typeof r !== 'string' || !r) continue

        await dispatchClassifiedEvent('delivered', { email: r, provider: 'ses', raw: innerMessage })
        dispatched.push('delivered')
      }
    }
  }
  catch (err) {
    await releaseWebhookEvent('ses', sesDedupKey).catch(() => {})
    throw err
  }

  return {
    status: 200,
    body: {
      ok: true,
      processed: dispatched.length > 0,
      classification: dispatched[0],
    },
  }
}

// =============================================================================
// SendGrid
// =============================================================================

interface SendgridEvent {
  email: string
  event: 'bounce' | 'dropped' | 'spamreport' | 'unsubscribe' | 'group_unsubscribe' | 'delivered' | string
  sg_event_id?: string
  reason?: string
  type?: string
  [k: string]: unknown
}

export interface SendgridWebhookConfig {
  publicKeyPem: string
  toleranceSeconds?: number
}

export async function handleSendgridWebhook(
  rawBody: string,
  signatureHeader: string | null,
  timestampHeader: string | null,
  config: SendgridWebhookConfig,
): Promise<WebhookResult> {
  const v = verifySendgridSignature({
    body: rawBody,
    signature: signatureHeader,
    timestamp: timestampHeader,
    publicKeyPem: config.publicKeyPem,
    toleranceSeconds: config.toleranceSeconds,
  })
  if (!v.ok) return unauthorized(v.reason)

  let events: SendgridEvent[]
  try { events = JSON.parse(rawBody) as SendgridEvent[] }
  catch { return badRequest('invalid-json') }
  if (!Array.isArray(events)) return badRequest('expected-array')

  // SendGrid posts events in batches. Each entry has its own id;
  // dedup independently so a retry of the batch only re-processes
  // the events that weren't recorded the first time.
  let processed = 0
  const classifications: EmailEventClassification[] = []

  for (const ev of events) {
    if (!ev || !ev.email) continue

    const id = ev.sg_event_id ?? `${ev.event}:${ev.email}:${String(ev.timestamp ?? timestampHeader ?? '')}:${String(ev.sg_message_id ?? '')}`
    const fresh = await recordWebhookEventOrSkip('sendgrid', id)
    if (!fresh) continue

    const classification = classifySendgridEvent(ev.event, ev.type, ev.reason)
    if (!classification) continue

    try {
      await dispatchClassifiedEvent(classification, {
        email: ev.email,
        provider: 'sendgrid',
        reason: ev.reason,
        raw: ev,
      })
    }
    catch (err) {
      await releaseWebhookEvent('sendgrid', id).catch(() => {})
      throw err
    }

    processed++
    classifications.push(classification)
  }

  return {
    status: 200,
    body: { ok: true, processed: processed > 0, classification: classifications[0] },
  }
}

/**
 * SendGrid drops a message for what it already knows about the address, or for
 * something about the message or the account. Only the first says anything
 * about the recipient: a message over the plan's quota used to suppress every
 * address on the list for good.
 */
export function classifySendgridDrop(reason: string | undefined): 'bounce-hard' | 'bounce-soft' | 'complaint' | 'unsubscribe' {
  const text = String(reason ?? '').trim().toLowerCase()
  if (text.includes('spam report')) return 'complaint'
  if (text.includes('unsubscribed')) return 'unsubscribe'
  if (text.includes('bounced address') || text === 'invalid') return 'bounce-hard'

  return 'bounce-soft'
}

function classifySendgridEvent(event: string, type: string | undefined, reason: string | undefined): EmailEventClassification | null {
  switch (event) {
    case 'bounce':            return type === 'blocked' ? 'bounce-soft' : 'bounce-hard'
    case 'dropped':           return classifySendgridDrop(reason)
    case 'spamreport':        return 'complaint'
    case 'unsubscribe':       return 'unsubscribe'
    case 'group_unsubscribe': return 'unsubscribe'
    case 'delivered':         return 'delivered'
    default:                  return null
  }
}

export interface HmacWebhookConfig {
  signingSecret: string
  toleranceSeconds?: number
}

async function handleSignedSendgridCompatWebhook(
  provider: 'postshiba' | 'commshq',
  rawBody: string,
  signatureHeader: string | null,
  timestampHeader: string | null,
  config: HmacWebhookConfig,
): Promise<WebhookResult> {
  const verify = provider === 'postshiba' ? verifyPostShibaSignature : verifyCommsHqSignature
  const v = verify({
    body: rawBody,
    signature: signatureHeader,
    timestamp: timestampHeader,
    signingSecret: config.signingSecret,
    toleranceSeconds: config.toleranceSeconds,
  })
  if (!v.ok) return unauthorized(v.reason)

  let events: SendgridEvent[]
  try { events = JSON.parse(rawBody) as SendgridEvent[] }
  catch { return badRequest('invalid-json') }
  if (!Array.isArray(events)) return badRequest('expected-array')

  let processed = 0
  const classifications: EmailEventClassification[] = []

  for (const ev of events) {
    if (!ev || !ev.email) continue

    const id = ev.sg_event_id ?? `${ev.event}:${ev.email}:${String(ev.timestamp ?? timestampHeader ?? '')}:${String(ev.sg_message_id ?? '')}`
    const fresh = await recordWebhookEventOrSkip(provider, id)
    if (!fresh) continue

    const classification = classifySendgridEvent(ev.event, ev.type, ev.reason)
    if (!classification) continue

    try {
      await dispatchClassifiedEvent(classification, {
        email: ev.email,
        provider,
        reason: ev.reason,
        raw: ev,
      })
    }
    catch (err) {
      await releaseWebhookEvent(provider, id).catch(() => {})
      throw err
    }

    processed++
    classifications.push(classification)
  }

  return {
    status: 200,
    body: { ok: true, processed: processed > 0, classification: classifications[0] },
  }
}

/** Verify and process a PostShiba delivery event webhook (`X-Capsule-Signature` / `X-Capsule-Timestamp`). */
export function handlePostShibaWebhook(
  rawBody: string,
  signatureHeader: string | null,
  timestampHeader: string | null,
  config: HmacWebhookConfig,
): Promise<WebhookResult> {
  return handleSignedSendgridCompatWebhook('postshiba', rawBody, signatureHeader, timestampHeader, config)
}

/** Verify and process a CommsHQ delivery event webhook (`X-CommsHQ-Signature` / `X-CommsHQ-Timestamp`). */
export function handleCommsHqWebhook(
  rawBody: string,
  signatureHeader: string | null,
  timestampHeader: string | null,
  config: HmacWebhookConfig,
): Promise<WebhookResult> {
  return handleSignedSendgridCompatWebhook('commshq', rawBody, signatureHeader, timestampHeader, config)
}

export interface InboundWebhookVerifyResult {
  status: 200 | 400 | 401
  ok: boolean
  reason?: string
  format?: 'json' | 'sendgrid_parse'
  message?: Record<string, unknown>
}

/** Verify and parse a signed PostShiba/CommsHQ inbound webhook (JSON or SendGrid Inbound Parse). */
export function handlePostShibaInboundWebhook(
  rawBody: string,
  contentType: string | null,
  signatureHeader: string | null,
  timestampHeader: string | null,
  config: HmacWebhookConfig,
): InboundWebhookVerifyResult {
  const v = verifyPostShibaSignature({
    body: rawBody,
    signature: signatureHeader,
    timestamp: timestampHeader,
    signingSecret: config.signingSecret,
    toleranceSeconds: config.toleranceSeconds,
  })
  if (!v.ok) return { status: 401, ok: false, reason: v.reason }

  const ct = String(contentType ?? '').toLowerCase()

  if (ct.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(rawBody)
    const msg: Record<string, unknown> = {}
    for (const [k, val] of params.entries()) msg[k] = val
    return { status: 200, ok: true, format: 'sendgrid_parse', message: msg }
  }

  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 400, ok: false, reason: 'expected-object' }
    }

    return { status: 200, ok: true, format: 'json', message: parsed }
  }
  catch {
    return { status: 400, ok: false, reason: 'invalid-json' }
  }
}
