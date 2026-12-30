import type { EmailAddress, EmailAttachment, EmailMessage, EmailResult, EmailSuppressedRecipient } from '@stacksjs/types'
import process from 'node:process'
import { config } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { attachmentBase64 } from '../attachment-content'
import { canResend } from '../resend-policy'
import type { SuppressionType } from '../suppression'
import { suppress } from '../suppression'
import type { TemplateOptions } from '../template'
import { templateByName } from '../template'
import { filterStringHeaders } from '../validation'
import { emitEmailBounceHard, emitEmailComplaint, emitEmailSuppressed, emitEmailUnsubscribe, emitMailSuppressed } from '../webhook-events'
import { BaseEmailDriver } from './base'

/**
 * First-class PostShiba email driver (`MAIL_MAILER=postshiba`) and typed API helpers.
 *
 * Sends transactional or marketing email through PostShiba's REST API
 * (`POST /api/v1/emails` or `POST /api/v1/teams/:team/clusters/:cluster/sends`),
 * honors PostShiba's retry safety contract (never retrying `429 throttled`,
 * `409 idempotency_*`, or `502 inject_timeout_unknown` without an idempotency key),
 * and syncs any returned `suppressed` recipients into Stacks' local suppression table.
 */

export interface PostShibaAttachment {
  filename: string
  content_type: string
  content: string
}

export interface PostShibaTemplateRef {
  id: string
  variables?: Record<string, unknown>
}

export interface PostShibaSendBody {
  from?: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  reply_to?: string
  subject?: string
  html?: string
  text?: string
  attachments?: PostShibaAttachment[]
  headers?: Record<string, string>
  unique_args?: Record<string, string | number | boolean | null>
  tenant?: string
  template?: PostShibaTemplateRef
  sandbox?: boolean
}

export interface PostShibaMessageExtensions {
  /** Target a specific PostShiba cluster via `X-Capsule-Cluster-Id` or `/sends`. */
  clusterId?: string
  /** Target a specific PostShiba tenant id or slug. */
  tenant?: string
  /** Pin delivery to an attached PostShiba IP pool (`X-Capsule-Pool`). */
  ipPool?: string
  /** Pin delivery to a specific sending IP on the cluster (`X-Capsule-Ip`). */
  ip?: string
  /** Scalar key/value metadata echoed on every PostShiba delivery webhook. */
  uniqueArgs?: Record<string, string | number | boolean | null>
  /** Hosted PostShiba Liquid template reference (mutually exclusive with html/text). */
  postshibaTemplate?: PostShibaTemplateRef
  /** Compose and validate on `/clusters/:cluster/sends` without queuing delivery. */
  sandbox?: boolean
}

export type PostShibaEmailMessage = EmailMessage & PostShibaMessageExtensions

export interface PostShibaClientOptions {
  /** PostShiba API origin. Defaults to `config.services.postshiba.url` or `https://app.postshiba.com`. */
  url?: string
  /** Bearer API key (`POSTSHIBA_API_KEY`). */
  apiKey?: string
  /** Default team obfuscated id (`POSTSHIBA_TEAM_ID`), required for `/teams/:team/...` endpoints. */
  teamId?: string
  /** Default cluster obfuscated id (`POSTSHIBA_CLUSTER_ID`). */
  clusterId?: string
  /** Default tenant id or slug (`POSTSHIBA_TENANT`). */
  tenant?: string
  /** Default IP pool (`POSTSHIBA_IP_POOL`). */
  ipPool?: string
  /** Default sending IP (`POSTSHIBA_IP`). */
  ip?: string
  /** Default sandbox mode (`POSTSHIBA_SANDBOX`). */
  sandbox?: boolean
  /** Request timeout in milliseconds. Defaults to 20000. */
  timeoutMs?: number
  /** Max retries for retryable transport/503 errors. Defaults to 2. */
  maxRetries?: number
  /** Base retry delay in milliseconds. Defaults to 500. */
  retryTimeout?: number
  /** Custom fetch implementation for tests. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
}

export type PostShibaApiResult<T>
  = | { ok: true, status: number, data: T }
    | { ok: false, status?: number, error: string, code?: string, field?: string, retryable?: boolean }

export interface PostShibaBulkMessageInput {
  to: string
  name?: string
  variables?: Record<string, unknown>
  unique_args?: Record<string, string | number | boolean | null>
  headers?: Record<string, string>
}

export interface PostShibaBulkSendInput {
  from?: string
  subject: string
  html?: string
  text?: string
  reply_to?: string
  headers?: Record<string, string>
  unique_args?: Record<string, string | number | boolean | null>
  tenant?: string
  reference?: string
  clusterId?: string
  messages: PostShibaBulkMessageInput[]
}

export interface PostShibaBulkSendRecord {
  id: string
  reference: string | null
  status: 'accepted' | 'processing' | 'completed'
  cluster_id: string
  total_messages: number
  released_count: number
  failed_count: number
  submitted_at: string
  completed_at: string | null
  messages?: Array<{ to: string, message_id: string }>
}

export interface ShieldShibaVerifyInput {
  secret: string
  token: string
  email?: string
}

export interface ShieldShibaVerifyResult {
  success: boolean
  verdict: string
  reasons: string[]
  email?: string
  hostname?: string
  created_at?: string
}

const NON_RETRYABLE_CODES = new Set([
  'throttled',
  'rate_limited',
  'kyc_required',
  'cluster_not_ready',
  'domain_unverified',
  'domain_suspended',
  'credential_missing',
  'firewall',
  'sender_blocked',
  'brand_review',
  'dbl_listed',
  'surbl_listed',
  'invalid',
  'too_many_recipients',
  'payload_too_large',
  'forbidden',
  'team_suspended',
  'network_not_allowed',
  'idempotency_conflict',
  'idempotency_in_progress',
  'idempotency_outcome_unknown',
])

interface ResolvedPostShibaSettings {
  url: string
  apiKey: string
  teamId?: string
  clusterId?: string
  tenant?: string
  ipPool?: string
  ip?: string
  sandbox: boolean
  timeoutMs: number
  maxRetries: number
  retryTimeout: number
}

function resolvePostShibaSettings(options: PostShibaClientOptions = {}): ResolvedPostShibaSettings {
  const svc = (config.services as Record<string, Record<string, unknown> | undefined> | undefined)?.postshiba
  const env = process.env
  const pickStr = (opt: string | undefined, cfg: unknown, envVal: string | undefined): string | undefined => {
    const value = opt !== undefined ? opt : (typeof cfg === 'string' && cfg ? cfg : envVal)
    return value && value.trim() ? value.trim() : undefined
  }
  const url = (pickStr(options.url, svc?.url, env.POSTSHIBA_URL) || 'https://app.postshiba.com').replace(/\/+$/, '')
  const apiKey = pickStr(options.apiKey, svc?.apiKey, env.POSTSHIBA_API_KEY) || ''
  const sandboxRaw = options.sandbox !== undefined ? options.sandbox : (svc?.sandbox ?? env.POSTSHIBA_SANDBOX === 'true')
  return {
    url,
    apiKey,
    teamId: pickStr(options.teamId, svc?.teamId, env.POSTSHIBA_TEAM_ID),
    clusterId: pickStr(options.clusterId, svc?.clusterId, env.POSTSHIBA_CLUSTER_ID),
    tenant: pickStr(options.tenant, svc?.tenant, env.POSTSHIBA_TENANT),
    ipPool: pickStr(options.ipPool, svc?.ipPool, env.POSTSHIBA_IP_POOL),
    ip: pickStr(options.ip, svc?.ip, env.POSTSHIBA_IP),
    sandbox: Boolean(sandboxRaw),
    timeoutMs: Number(options.timeoutMs ?? svc?.timeoutMs ?? env.POSTSHIBA_TIMEOUT_MS ?? 20_000),
    maxRetries: Number(options.maxRetries ?? svc?.maxRetries ?? env.POSTSHIBA_MAX_RETRIES ?? 2),
    retryTimeout: Number(options.retryTimeout ?? svc?.retryTimeout ?? env.POSTSHIBA_RETRY_TIMEOUT ?? 500),
  }
}

function serializePostShibaAttachment(attachment: EmailAttachment): PostShibaAttachment {
  return {
    filename: attachment.filename,
    content_type: attachment.contentType || 'application/octet-stream',
    content: attachmentBase64(attachment),
  }
}

function formatFromAddress(from: EmailAddress | undefined): string | undefined {
  if (!from?.address) return undefined
  if (!from.name) return from.address

  const safeName = from.name.replace(/[\r\n"<>\\]/g, '').trim()
  return safeName ? `${safeName} <${from.address}>` : from.address
}

function sanitizeUniqueArgs(args: Record<string, string | number | boolean | null> | undefined): Record<string, string | number | boolean | null> | undefined {
  if (!args || typeof args !== 'object') return undefined

  const out: Record<string, string | number | boolean | null> = {}
  let count = 0

  for (const [k, v] of Object.entries(args)) {
    if (count >= 32) break
    if (!k || Buffer.byteLength(k, 'utf8') > 64) continue

    if (v === null || typeof v === 'boolean' || typeof v === 'number') {
      out[k] = v
      count++
    }
    else if (typeof v === 'string' && Buffer.byteLength(v, 'utf8') <= 256) {
      out[k] = v
      count++
    }
  }

  return count > 0 ? out : undefined
}

function parsePostShibaSuppressed(value: unknown): EmailSuppressedRecipient[] {
  if (!Array.isArray(value)) return []

  const out: EmailSuppressedRecipient[] = []

  for (const entry of value) {
    if (typeof entry === 'string' && entry.includes('@')) {
      out.push({ address: entry.trim().toLowerCase() })
    }
    else if (entry && typeof entry === 'object' && typeof (entry as { email?: unknown, address?: unknown }).email === 'string') {
      const e = entry as { email: string, reason?: unknown }
      out.push({ address: e.email.trim().toLowerCase(), ...(typeof e.reason === 'string' ? { reason: e.reason } : {}) })
    }
    else if (entry && typeof entry === 'object' && typeof (entry as { address?: unknown }).address === 'string') {
      const e = entry as { address: string, reason?: unknown }
      out.push({ address: e.address.trim().toLowerCase(), ...(typeof e.reason === 'string' ? { reason: e.reason } : {}) })
    }
  }

  return out
}

async function syncPostShibaSuppressions(recipients: EmailSuppressedRecipient[], raw: unknown): Promise<void> {
  for (const { address, reason } of recipients) {
    const type: SuppressionType = reason === 'bounce' || reason === 'complaint' || reason === 'unsubscribe' ? reason : 'manual'

    try {
      await suppress(address, type, reason ? `postshiba: ${reason}` : 'postshiba')
    }
    catch (error) {
      log.warn(`[postshiba] Could not record suppression for ${address}: ${error instanceof Error ? error.message : String(error)}`)
    }

    await emitMailSuppressed({ address, type, provider: 'postshiba' })
    const payload = { email: address, provider: 'postshiba' as const, ...(reason ? { reason } : {}), raw }
    await emitEmailSuppressed(payload)
    if (type === 'bounce') await emitEmailBounceHard(payload)
    else if (type === 'complaint') await emitEmailComplaint(payload)
    else if (type === 'unsubscribe') await emitEmailUnsubscribe(payload)
  }
}

export class PostShibaDriver extends BaseEmailDriver {
  public name = 'postshiba'
  private readonly clientOptions: PostShibaClientOptions

  constructor(options: PostShibaClientOptions = {}) {
    super({ maxRetries: options.maxRetries, retryTimeout: options.retryTimeout })
    this.clientOptions = options
  }

  /** Build the PostShiba REST payload without touching the network. */
  public body(message: PostShibaEmailMessage, html: string | undefined, text?: string): PostShibaSendBody {
    const settings = resolvePostShibaSettings(this.clientOptions)
    const fromAddr = message.from ?? (config.email?.from?.address
      ? { name: config.email.from.name, address: config.email.from.address }
      : undefined)
    const cc = this.formatAddresses(message.cc)
    const bcc = this.formatAddresses(message.bcc)
    const replyToList = this.formatAddressList(message.replyTo)
    const headers: Record<string, string> = { ...(filterStringHeaders(message.headers) ?? {}) }
    const pool = message.ipPool ?? settings.ipPool
    const ip = message.ip ?? settings.ip
    if (pool && !headers['X-Capsule-Pool']) headers['X-Capsule-Pool'] = pool
    if (ip && !headers['X-Capsule-Ip']) headers['X-Capsule-Ip'] = ip

    const uniqueArgs = sanitizeUniqueArgs(message.uniqueArgs)
    const tenant = message.tenant ?? settings.tenant
    const attachments = message.attachments?.length
      ? message.attachments.map(serializePostShibaAttachment)
      : undefined
    const hostedTemplate = message.postshibaTemplate
    const finalText = text ?? message.text
    const sandbox = message.sandbox ?? settings.sandbox

    const payload: PostShibaSendBody = {
      ...(formatFromAddress(fromAddr) ? { from: formatFromAddress(fromAddr) } : {}),
      to: this.formatAddresses(message.to),
      ...(cc.length ? { cc } : {}),
      ...(bcc.length ? { bcc } : {}),
      ...(replyToList[0] ? { reply_to: replyToList[0] } : {}),
      ...(message.subject ? { subject: message.subject } : {}),
      ...(hostedTemplate
        ? { template: hostedTemplate }
        : {
            ...(html ? { html } : {}),
            ...(finalText ? { text: finalText } : {}),
          }),
      ...(attachments ? { attachments } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(uniqueArgs ? { unique_args: uniqueArgs } : {}),
      ...(tenant ? { tenant } : {}),
      ...(sandbox ? { sandbox: true } : {}),
    }
    return payload
  }

  public async send(message: PostShibaEmailMessage, options?: TemplateOptions): Promise<EmailResult> {
    const settings = resolvePostShibaSettings(this.clientOptions)
    log.info('Sending email via PostShiba...', { provider: this.name, to: message.to, subject: message.subject })
    let suppressed: EmailSuppressedRecipient[] = []

    try {
      this.validateMessage(message)

      if (!settings.apiKey) {
        throw new Error('[postshiba] No API key is configured. Set POSTSHIBA_API_KEY or config.services.postshiba.apiKey.')
      }

      let html = message.html
      let text = message.text

      if (!message.postshibaTemplate && message.template) {
        const rendered = await templateByName(message.template, options)

        if (rendered && 'html' in rendered) {
          html = rendered.html || html
          text = text || rendered.text
        }
      }

      const payload = this.body(message, html, text)
      const clusterId = message.clusterId ?? settings.clusterId
      const useClusterSendPath = Boolean((payload.sandbox || message.idempotencyKey) && settings.teamId && clusterId)
      const endpoint = useClusterSendPath
        ? `${settings.url}/api/v1/teams/${encodeURIComponent(settings.teamId!)}/clusters/${encodeURIComponent(clusterId!)}/sends`
        : `${settings.url}/api/v1/emails`

      const headers: Record<string, string> = {
        'Authorization': `Bearer ${settings.apiKey}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      }

      if (!useClusterSendPath && clusterId) {
        headers['X-Capsule-Cluster-Id'] = clusterId
      }

      if (message.idempotencyKey) {
        headers['Idempotency-Key'] = message.idempotencyKey
      }

      const fetcher = this.clientOptions.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init))
      let lastError: Error | null = null

      for (let attempt = 0; attempt <= settings.maxRetries; attempt++) {
        try {
          const response = await fetcher(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(settings.timeoutMs),
          })
          const answer = await response.json().catch(() => null) as {
            queued?: boolean
            message_id?: string
            suppressed?: unknown
            error?: string
            field?: string
            message?: string
            retryable?: boolean
          } | null

          suppressed = parsePostShibaSuppressed(answer?.suppressed)

          if (suppressed.length > 0) {
            await syncPostShibaSuppressions(suppressed, answer)
          }

          if (response.ok) {
            const success = await this.handleSuccess(message, answer?.message_id)
            return {
              ...success,
              ...(suppressed.length > 0 ? { suppressed } : {}),
              metadata: {
                ...success.metadata,
                queued: answer?.queued ?? true,
                ...(suppressed.length > 0 ? { suppressed: suppressed.map(s => s.address) } : {}),
              },
            }
          }

          const code = answer?.error || `http_${response.status}`
          const detail = answer?.message || answer?.error || `PostShiba answered ${response.status}`
          const fieldNote = answer?.field ? ` (${answer.field})` : ''
          const err = new Error(`[postshiba] ${code}${fieldNote}: ${detail}`)
          const isTimeoutUnknownWithKey = code === 'inject_timeout_unknown' && Boolean(message.idempotencyKey && useClusterSendPath)
          const shouldRetry = !NON_RETRYABLE_CODES.has(code)
            && (response.status === 503 || answer?.retryable === true || isTimeoutUnknownWithKey)
            && code !== 'inject_timeout_unknown'
            || isTimeoutUnknownWithKey

          if (shouldRetry && attempt < settings.maxRetries) {
            lastError = err
            await new Promise(resolve => setTimeout(resolve, settings.retryTimeout * (attempt + 1)))
            continue
          }

          throw err
        }
        catch (error) {
          const err = error instanceof Error ? error : new Error(String(error))
          if (err.message.startsWith('[postshiba]')) throw err

          if (canResend(err) && attempt < settings.maxRetries) {
            lastError = err
            await new Promise(resolve => setTimeout(resolve, settings.retryTimeout * (attempt + 1)))
            continue
          }

          throw err
        }
      }

      throw lastError ?? new Error('[postshiba] Email send failed after retries')
    }
    catch (error) {
      const failed = await this.handleError(error, message)
      return suppressed.length > 0
        ? { ...failed, suppressed, metadata: { ...failed.metadata, suppressed: suppressed.map(s => s.address) } }
        : failed
    }
  }
}

async function callPostShibaApi<T>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body: unknown | undefined,
  options: PostShibaClientOptions & { extraHeaders?: Record<string, string>, unauthenticated?: boolean } = {},
): Promise<PostShibaApiResult<T>> {
  const settings = resolvePostShibaSettings(options)
  if (!options.unauthenticated && !settings.apiKey) {
    return { ok: false, error: '[postshiba] No API key is configured. Set POSTSHIBA_API_KEY.' }
  }

  const fetcher = options.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init))
  const headers: Record<string, string> = {
    'Accept': 'application/json',
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(!options.unauthenticated ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
    ...(options.extraHeaders ?? {}),
  }

  try {
    const response = await fetcher(`${settings.url}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(settings.timeoutMs),
    })
    const payload = await response.json().catch(() => null) as Record<string, unknown> | null

    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: typeof payload?.message === 'string' ? payload.message : (typeof payload?.error === 'string' ? payload.error : `PostShiba answered ${response.status}`),
        code: typeof payload?.error === 'string' ? payload.error : undefined,
        field: typeof payload?.field === 'string' ? payload.field : undefined,
        retryable: typeof payload?.retryable === 'boolean' ? payload.retryable : undefined,
      }
    }

    return { ok: true, status: response.status, data: payload as T }
  }
  catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), retryable: true }
  }
}

/** Submit a bulk send of up to 1,000 personalized Liquid emails (`POST /api/v1/emails/bulk`). */
export function sendPostShibaBulk(
  input: PostShibaBulkSendInput,
  options: PostShibaClientOptions = {},
): Promise<PostShibaApiResult<PostShibaBulkSendRecord>> {
  const { clusterId, ...payload } = input
  const targetCluster = clusterId ?? options.clusterId
  return callPostShibaApi<PostShibaBulkSendRecord>('POST', '/api/v1/emails/bulk', payload, {
    ...options,
    extraHeaders: targetCluster ? { 'X-Capsule-Cluster-Id': targetCluster } : undefined,
  })
}

/** List the team's recent bulk sends (`GET /api/v1/emails/bulk`). */
export function listPostShibaBulkSends(
  reference?: string,
  options: PostShibaClientOptions = {},
): Promise<PostShibaApiResult<PostShibaBulkSendRecord[]>> {
  const qs = reference ? `?reference=${encodeURIComponent(reference)}` : ''
  return callPostShibaApi<PostShibaBulkSendRecord[]>('GET', `/api/v1/emails/bulk${qs}`, undefined, options)
}

/** Get one bulk send's progress (`GET /api/v1/emails/bulk/:id`). */
export function getPostShibaBulkSend(
  id: string,
  options: PostShibaClientOptions = {},
): Promise<PostShibaApiResult<PostShibaBulkSendRecord>> {
  return callPostShibaApi<PostShibaBulkSendRecord>('GET', `/api/v1/emails/bulk/${encodeURIComponent(id)}`, undefined, options)
}

/** Redeem a single-use ShieldShiba widget token (`POST /shield/v1/verify`). */
export function verifyShieldShibaToken(
  input: ShieldShibaVerifyInput,
  options: PostShibaClientOptions = {},
): Promise<PostShibaApiResult<ShieldShibaVerifyResult>> {
  return callPostShibaApi<ShieldShibaVerifyResult>('POST', '/shield/v1/verify', input, {
    ...options,
    unauthenticated: true,
  })
}

/** Look up a single recipient's sends, suppressions, and firewall verdict. */
export function lookupPostShibaRecipient(
  teamId: string,
  email: string,
  options: PostShibaClientOptions = {},
): Promise<PostShibaApiResult<Record<string, unknown>>> {
  return callPostShibaApi<Record<string, unknown>>(
    'GET',
    `/api/v1/teams/${encodeURIComponent(teamId)}/recipients?email=${encodeURIComponent(email)}`,
    undefined,
    options,
  )
}

/** List live PostShiba inboxes for a team. */
export function listPostShibaInboxes(
  teamId: string,
  options: PostShibaClientOptions = {},
): Promise<PostShibaApiResult<Record<string, unknown>[]>> {
  return callPostShibaApi<Record<string, unknown>[]>(
    'GET',
    `/api/v1/teams/${encodeURIComponent(teamId)}/inboxes`,
    undefined,
    options,
  )
}

/** List alive inbound messages for a PostShiba inbox. */
export function listPostShibaInboundMessages(
  inboxId: string,
  options: PostShibaClientOptions & { spam?: 'clean' | 'suspect' | 'not_scanned' } = {},
): Promise<PostShibaApiResult<Record<string, unknown>[]>> {
  const qs = options.spam ? `?spam=${encodeURIComponent(options.spam)}` : ''
  return callPostShibaApi<Record<string, unknown>[]>(
    'GET',
    `/api/v1/inboxes/${encodeURIComponent(inboxId)}/inbound_messages${qs}`,
    undefined,
    options,
  )
}

export default PostShibaDriver
