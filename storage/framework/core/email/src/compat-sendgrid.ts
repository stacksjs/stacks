/**
 * SendGrid Event Webhook & Inbound Parse compatibility formatters plus
 * `X-CommsHQ-Unique-Args` / `X-Capsule-Unique-Args` / `X-SMTPAPI` header
 * extraction so customers migrating from SendGrid or PostShiba keep their
 * existing webhook consumers intact.
 */

export type UniqueArgs = Record<string, string | number | boolean | null>

export interface ExtractedControlHeaders {
  uniqueArgs: UniqueArgs
  ipPool?: string
  ip?: string
  clusterId?: string
  cleanedHeaders: Record<string, string>
}

const MAX_UNIQUE_ARGS_KEYS = 32
const MAX_UNIQUE_ARG_KEY_BYTES = 64
const MAX_UNIQUE_ARG_VAL_BYTES = 256

function mergeUniqueArgs(target: UniqueArgs, source: unknown): void {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return

  for (const [k, v] of Object.entries(source as Record<string, unknown>)) {
    if (Object.keys(target).length >= MAX_UNIQUE_ARGS_KEYS && !(k in target)) break
    if (!k || Buffer.byteLength(k, 'utf8') > MAX_UNIQUE_ARG_KEY_BYTES) continue

    if (v === null || typeof v === 'boolean' || typeof v === 'number') {
      target[k] = v
    }
    else if (typeof v === 'string' && Buffer.byteLength(v, 'utf8') <= MAX_UNIQUE_ARG_VAL_BYTES) {
      target[k] = v
    }
  }
}

/**
 * Parse and strip control & tracking headers before an email is transmitted.
 *
 * Precedence for `unique_args`:
 * 1. `X-SMTPAPI` (`unique_args`), `X-Tenant-Id`, `X-Category`, `X-Campaign-Id`
 * 2. `X-Capsule-Unique-Args` (PostShiba compatibility alias)
 * 3. `X-CommsHQ-Unique-Args` (canonical CommsHQ header, highest precedence)
 */
export function extractControlHeaders(
  headers: Record<string, string> | undefined,
  explicitUniqueArgs?: UniqueArgs,
): ExtractedControlHeaders {
  const uniqueArgs: UniqueArgs = {}
  const cleanedHeaders: Record<string, string> = {}
  let ipPool: string | undefined
  let ip: string | undefined
  let clusterId: string | undefined
  let capsuleArgs: unknown
  let commshqArgs: unknown

  for (const [rawName, value] of Object.entries(headers ?? {})) {
    const lower = rawName.toLowerCase().replace(/_/g, '-')

    if (lower === 'x-smtpapi') {
      try {
        const parsed = JSON.parse(value) as { unique_args?: unknown }
        mergeUniqueArgs(uniqueArgs, parsed?.unique_args)
      }
      catch { /* ignore malformed X-SMTPAPI */ }
      continue
    }

    if (lower === 'x-tenant-id') {
      mergeUniqueArgs(uniqueArgs, { tenant_id: value })
      continue
    }

    if (lower === 'x-category') {
      mergeUniqueArgs(uniqueArgs, { category: value })
      continue
    }

    if (lower === 'x-campaign-id') {
      mergeUniqueArgs(uniqueArgs, { campaign_id: value })
      continue
    }

    if (lower === 'x-capsule-unique-args') {
      try { capsuleArgs = JSON.parse(value) }
      catch { /* ignore */ }
      continue
    }

    if (lower === 'x-commshq-unique-args') {
      try { commshqArgs = JSON.parse(value) }
      catch { /* ignore */ }
      continue
    }

    if (lower === 'x-commshq-pool' || lower === 'x-capsule-pool') {
      if (!ipPool || lower === 'x-commshq-pool') ipPool = value.trim().toLowerCase()
      continue
    }

    if (lower === 'x-commshq-ip' || lower === 'x-capsule-ip') {
      if (!ip || lower === 'x-commshq-ip') ip = value.trim()
      continue
    }

    if (lower === 'x-commshq-cluster-id' || lower === 'x-capsule-cluster-id') {
      if (!clusterId || lower === 'x-commshq-cluster-id') clusterId = value.trim()
      continue
    }

    cleanedHeaders[rawName] = value
  }

  mergeUniqueArgs(uniqueArgs, capsuleArgs)
  mergeUniqueArgs(uniqueArgs, commshqArgs)
  mergeUniqueArgs(uniqueArgs, explicitUniqueArgs)

  return { uniqueArgs, ipPool, ip, clusterId, cleanedHeaders }
}

export type DeliveryWebhookEventType
  = | 'processed'
    | 'delivered'
    | 'deferred'
    | 'bounce'
    | 'dropped'
    | 'spamreport'
    | 'unsubscribe'
    | 'open'
    | 'click'

export interface DeliveryWebhookEventInput {
  id: string
  event: DeliveryWebhookEventType
  email: string
  timestamp: number
  messageId: string
  smtpId?: string
  response?: string
  reason?: string
  status?: string
  attempt?: number
  bounceClassification?: string
  bounceType?: 'bounce' | 'blocked'
  tenantSlug?: string
  from?: string
  subject?: string
  ip?: string
  attribution?: 'verified' | 'inferred'
  uniqueArgs?: UniqueArgs
  test?: boolean
}

/**
 * Format delivery events into a SendGrid/PostShiba-compatible Event Webhook JSON array.
 * Non-colliding `unique_args` keys are copied onto the top-level event object while
 * preserving the canonical `tenant_id` and `unique_args` fields.
 */
export function formatDeliveryWebhookEvents(events: readonly DeliveryWebhookEventInput[]): Record<string, unknown>[] {
  return events.map((ev) => {
    const out: Record<string, unknown> = {
      event: ev.event,
      email: ev.email,
      timestamp: ev.timestamp,
      sg_event_id: `commshq-${ev.id}`,
      sg_message_id: ev.messageId,
      'smtp-id': ev.smtpId || `<${ev.messageId}>`,
    }
    if (ev.response) out.response = ev.response
    if (ev.reason) out.reason = ev.reason
    if (ev.status) out.status = ev.status
    if (ev.attempt !== undefined) out.attempt = String(ev.attempt)
    if (ev.bounceClassification) out.bounce_classification = ev.bounceClassification
    if (ev.event === 'bounce' && ev.bounceType) out.type = ev.bounceType
    if (ev.tenantSlug) out.tenant_id = ev.tenantSlug
    if (ev.from) out.from = ev.from
    if (ev.subject) out.subject = ev.subject
    if (ev.ip) out.ip = ev.ip
    if (ev.attribution) out.attribution = ev.attribution
    if (ev.test) out.test = true

    if (ev.uniqueArgs && Object.keys(ev.uniqueArgs).length > 0) {
      for (const [k, v] of Object.entries(ev.uniqueArgs)) {
        if (!(k in out) && v !== undefined) {
          out[k] = v
        }
      }

      out.unique_args = ev.uniqueArgs
    }

    return out
  })
}

export interface InboundWebhookMessageInput {
  id: string
  inboxId: string
  to: string
  from: string
  subject: string
  text: string
  html: string
  threadId: string
  inReplyTo?: string | null
  headers: Record<string, string>
  envelope: { mail_from: string, rcpt_to: string, plus_tag?: string | null }
  authentication: Record<string, unknown>
  spam: { status: string, why: string | null, score: number | null, reasons: Array<{ code: string, weight: number }> }
  virus: { status: string, why: string | null }
  attachments: Array<{ filename: string, content_type: string, size: number, content_id?: string, disposition?: string, content_base64?: string }>
  rejectedAttachments?: Array<{ filename: string, content_type: string, size: number, reason: string }>
}

/**
 * Format an inbound message as either native structured JSON or SendGrid Inbound
 * Parse `application/x-www-form-urlencoded` body.
 * Automatically omits inline `content_base64` when the serialized JSON body would exceed 4 MB.
 */
export function formatInboundWebhookPayload(
  message: InboundWebhookMessageInput,
  format: 'json' | 'sendgrid_parse' = 'json',
  maxBodyBytes: number = 4 * 1024 * 1024,
): { contentType: string, body: string, attachmentsOmitted: boolean } {
  if (format === 'sendgrid_parse') {
    const params = new URLSearchParams()
    params.set('from', message.from)
    params.set('to', message.to)
    params.set('subject', message.subject)
    params.set('text', message.text)
    params.set('html', message.html)
    params.set('headers', Object.entries(message.headers).map(([k, v]) => `${k}: ${v}`).join('\n'))
    params.set('envelope', JSON.stringify({ to: [message.envelope.rcpt_to], from: message.envelope.mail_from }))
    params.set('spam', JSON.stringify(message.spam))
    params.set('virus', JSON.stringify(message.virus))

    if (message.spam.score !== null) {
      params.set('spam_score', String(message.spam.score))
      params.set('spam_report', message.spam.reasons.map(r => `${r.weight} ${r.code}`).join('\n'))
    }

    params.set('attachments', String(message.attachments.length))
    const attachmentInfo: Record<string, Record<string, unknown>> = {}
    message.attachments.forEach((att, idx) => {
      attachmentInfo[`attachment${idx + 1}`] = {
        filename: att.filename,
        type: att.content_type,
        ...(att.content_id ? { 'content-id': att.content_id } : {}),
      }
    })
    params.set('attachment-info', JSON.stringify(attachmentInfo))
    return {
      contentType: 'application/x-www-form-urlencoded',
      body: params.toString(),
      attachmentsOmitted: false,
    }
  }

  const basePayload = {
    id: message.id,
    inbox_id: message.inboxId,
    to: message.to,
    from: message.from,
    subject: message.subject,
    text: message.text,
    html: message.html,
    thread_id: message.threadId,
    in_reply_to: message.inReplyTo ?? null,
    headers: message.headers,
    envelope: message.envelope,
    authentication: message.authentication,
    spam: message.spam,
    virus: message.virus,
    rejected_attachments: message.rejectedAttachments ?? [],
    attachments: message.attachments,
  }
  const fullJson = JSON.stringify(basePayload)
  if (Buffer.byteLength(fullJson, 'utf8') <= maxBodyBytes) {
    return { contentType: 'application/json; charset=utf-8', body: fullJson, attachmentsOmitted: false }
  }

  const stripped = {
    ...basePayload,
    attachments: message.attachments.map(({ content_base64: _dropped, ...meta }) => meta),
  }
  return {
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify(stripped),
    attachmentsOmitted: true,
  }
}
