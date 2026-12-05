import type { SubmitResult } from './submissions'
import type { FormDefinition } from './types'
import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { log } from '@stacksjs/logging'
import { notify } from '@stacksjs/notifications'

export interface FormWebhookOptions {
  /** Destination URL. Falls back to `form.settings.webhook?.url ?? form.settings.webhookUrl`. */
  webhookUrl?: string
  /** Shared HMAC-SHA256 secret. Falls back to `form.settings.webhook?.secret ?? form.settings.webhookSecret`. */
  webhookSecret?: string
  /** Number of retry attempts after initial try on network/5xx/429 errors. Default 3. */
  retries?: number
  /** Extra HTTP headers merged onto the outbound request. */
  headers?: Record<string, string>
  /** Injectable fetch implementation (for testing or custom transports). */
  fetch?: typeof fetch
  /** Base backoff delay in ms between retries (multiplied by 2^attempt). Default 250. */
  retryDelayMs?: number
}

export interface FormWebhookDeliveryResult {
  ok: boolean
  skipped?: boolean
  attempts: number
  status?: number
  error?: string
}

export interface DispatchNotificationOptions extends FormWebhookOptions {
  /** Skip email notifications (useful when testing webhook-only delivery). */
  skipEmail?: boolean
}

/**
 * Compute a replay-resistant HMAC-SHA256 signature header (`t=<ts>,v1=<hex>`)
 * for an outbound form webhook JSON body.
 */
export function signWebhookPayload(
  body: string,
  secret: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): { signature: string, timestamp: number, digest: string } {
  const digest = createHmac('sha256', secret)
    .update(`${timestampSeconds}.${body}`)
    .digest('hex')
  return {
    signature: `t=${timestampSeconds},v1=${digest}`,
    timestamp: timestampSeconds,
    digest,
  }
}

/**
 * Verify an inbound `X-Stacks-Signature` header (`t=<ts>,v1=<hex>`) against
 * the raw request body and shared secret.
 */
export function verifyWebhookSignature(
  body: string,
  signatureHeader: string,
  secret: string,
  options: { toleranceSeconds?: number, nowSeconds?: number } = {},
): boolean {
  if (!signatureHeader || !secret)
    return false

  let timestamp: number | null = null
  const signatures: string[] = []
  for (const part of signatureHeader.split(',')) {
    const trimmed = part.trim()
    const eq = trimmed.indexOf('=')
    if (eq <= 0)
      continue
    const key = trimmed.slice(0, eq)
    const value = trimmed.slice(eq + 1)
    if (key === 't' && value && /^\d+$/.test(value)) {
      const parsed = Number(value)
      if (Number.isSafeInteger(parsed))
        timestamp = parsed
    }
    else if (key === 'v1' && value) {
      signatures.push(value)
    }
  }

  if (timestamp === null || signatures.length === 0)
    return false

  const tolerance = options.toleranceSeconds ?? 300
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (tolerance > 0 && Math.abs(nowSeconds - timestamp) > tolerance)
    return false

  const expected = createHmac('sha256', secret)
    .update(`${timestamp}.${body}`)
    .digest('hex')
  const expectedBuf = Buffer.from(expected, 'utf8')

  return signatures.some((sig) => {
    const sigBuf = Buffer.from(sig, 'utf8')
    return sigBuf.length === expectedBuf.length && timingSafeEqual(sigBuf, expectedBuf)
  })
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0)
    return Promise.resolve()
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Deliver an HMAC-SHA256 signed JSON webhook payload for a form submission,
 * retrying transient network/5xx/429 failures with exponential backoff.
 */
export async function deliverFormWebhook(
  form: FormDefinition,
  result: Extract<SubmitResult, { ok: true }>,
  submission: { email: string | null, name: string | null, values: Record<string, unknown> },
  options: FormWebhookOptions = {},
): Promise<FormWebhookDeliveryResult> {
  const webhookUrl = options.webhookUrl ?? form.settings.webhook?.url ?? form.settings.webhookUrl
  if (!webhookUrl)
    return { ok: true, skipped: true, attempts: 0 }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(webhookUrl)
  }
  catch {
    return { ok: false, attempts: 0, error: 'Invalid webhook URL' }
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')
    return { ok: false, attempts: 0, error: 'Webhook URL must use http or https' }

  const webhookSecret = options.webhookSecret ?? form.settings.webhook?.secret ?? form.settings.webhookSecret
  const maxRetries = Math.max(0, Math.floor(options.retries ?? form.settings.webhook?.retries ?? form.settings.webhookRetries ?? 3))
  const retryDelayMs = options.retryDelayMs ?? 250
  const fetchImpl = options.fetch ?? globalThis.fetch

  const payload = {
    event: 'form.submission.created',
    timestamp: new Date().toISOString(),
    form: {
      id: form.id,
      uuid: form.uuid,
      name: form.name,
      handle: form.handle,
    },
    submission: {
      id: result.submissionId,
      uuid: result.submissionUuid,
      status: result.status,
      amountCents: result.amountCents,
      email: submission.email,
      name: submission.name,
      values: submission.values,
    },
  }
  const body = JSON.stringify(payload)

  const baseHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'Stacks-Forms-Webhook/1.0',
    'X-Stacks-Event': 'form.submission.created',
    'X-Stacks-Form-Uuid': form.uuid,
    'X-Stacks-Submission-Uuid': result.submissionUuid,
    ...(form.settings.webhook?.headers ?? {}),
    ...(options.headers ?? {}),
  }

  let lastStatus: number | undefined
  let lastError: string | undefined

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    const headers: Record<string, string> = { ...baseHeaders }
    if (webhookSecret) {
      const signed = signWebhookPayload(body, webhookSecret)
      headers['X-Stacks-Signature'] = signed.signature
      headers['X-Stacks-Timestamp'] = String(signed.timestamp)
    }

    try {
      const response = await fetchImpl(parsedUrl.toString(), {
        method: 'POST',
        headers,
        body,
      })
      lastStatus = response.status
      if (response.ok)
        return { ok: true, attempts: attempt, status: response.status }

      lastError = `HTTP ${response.status}`
      if (!isRetryableStatus(response.status) || attempt > maxRetries)
        return { ok: false, attempts: attempt, status: response.status, error: lastError }
    }
    catch (error) {
      lastError = (error as Error).message
      if (attempt > maxRetries)
        return { ok: false, attempts: attempt, status: lastStatus, error: lastError }
    }

    await sleep(retryDelayMs * (2 ** (attempt - 1)))
  }

  return { ok: false, attempts: maxRetries + 1, status: lastStatus, error: lastError }
}

/**
 * Post-submission notifications: staff notice to `settings.notifyEmails`,
 * confirmation to the submitter when the form captured an email, and optional
 * signed outbound webhook delivery. Called by the route AFTER the write
 * succeeds; every failure is logged, none block or undo the submission - the
 * person's answers are already safe.
 */
export async function dispatchSubmissionNotifications(
  form: FormDefinition,
  result: Extract<SubmitResult, { ok: true }>,
  submission: { email: string | null, name: string | null, values: Record<string, unknown> },
  options: DispatchNotificationOptions = {},
): Promise<void> {
  const summary = Object.entries(submission.values)
    .map(([key, value]) => `${key}: ${String(value)}`)
    .join('\n')

  if (!options.skipEmail) {
    for (const staffEmail of form.settings.notifyEmails ?? []) {
      try {
        await notify(
          { email: staffEmail },
          {
            subject: `New ${form.name} submission`,
            body: `${submission.name ?? 'Someone'}${submission.email ? ` <${submission.email}>` : ''} submitted "${form.name}".\n\n${summary}`,
          },
          ['email'],
          { ignorePreferences: true, category: 'forms' },
        )
      }
      catch (error) {
        log.error(`[forms] staff notification to ${staffEmail} failed: ${(error as Error).message}`)
      }
    }

    if (submission.email && result.status === 'complete') {
      try {
        await notify(
          { email: submission.email },
          {
            subject: `We received your ${form.name}`,
            body: `Thanks${submission.name ? `, ${submission.name}` : ''} - your ${form.name} was received.${result.confirmation ? `\n\n${result.confirmation}` : ''}`,
          },
          ['email'],
          { ignorePreferences: true, category: 'forms' },
        )
      }
      catch (error) {
        log.error(`[forms] confirmation to ${submission.email} failed: ${(error as Error).message}`)
      }
    }
  }

  const hasWebhook = Boolean(options.webhookUrl ?? form.settings.webhook?.url ?? form.settings.webhookUrl)
  if (hasWebhook) {
    try {
      const delivery = await deliverFormWebhook(form, result, submission, options)
      if (!delivery.ok) {
        log.error(`[forms] webhook notification failed after ${delivery.attempts} attempt(s): ${delivery.error ?? 'unknown error'}`)
      }
    }
    catch (error) {
      log.error(`[forms] webhook notification failed: ${(error as Error).message}`)
    }
  }
}
