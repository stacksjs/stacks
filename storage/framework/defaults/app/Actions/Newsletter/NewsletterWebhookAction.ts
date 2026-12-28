import type { NewsletterWebhookProvider } from '@stacksjs/newsletter'
import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'
import process from 'node:process'
import { Action } from '@stacksjs/actions/runtime'
import { config } from '@stacksjs/config'
import {
  verifyMailgunSignature,
  verifySendgridSignature,
  verifySesSnsSignature,
} from '@stacksjs/email'
import { ingestNewsletterWebhook } from '@stacksjs/newsletter'
import { response } from '@stacksjs/router'

const SUPPORTED_PROVIDERS = new Set<NewsletterWebhookProvider>(['ses', 'sendgrid', 'mailgun'])

interface EmailWebhookConfigShape {
  webhooks?: {
    mailgun?: { signingKey?: string }
    ses?: { expectedTopicArn?: string }
    sendgrid?: { publicKeyPem?: string }
  }
}

function emailWebhookConfig(): EmailWebhookConfigShape['webhooks'] {
  return ((config as { email?: EmailWebhookConfigShape } | undefined)?.email?.webhooks) ?? {}
}

function isSupportedProvider(value: string): value is NewsletterWebhookProvider {
  return SUPPORTED_PROVIDERS.has(value as NewsletterWebhookProvider)
}

function safeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length)
    return false
  return timingSafeEqual(bufA, bufB)
}

interface WebhookRequestLike {
  header?: (name: string) => string | null | undefined
  headers?: Headers
  _rawBody?: string
  body?: unknown
  text?: () => Promise<string>
  json?: () => Promise<unknown>
  all?: () => unknown
}

function readHeader(request: WebhookRequestLike | null | undefined, name: string): string | null {
  const value = (typeof request?.header === 'function' && request.header(name))
    || request?.headers?.get?.(name)
  return typeof value === 'string' ? value : null
}

async function readRawAndParsedBody(request: WebhookRequestLike | null | undefined): Promise<{ rawBody: string, payload: unknown }> {
  if (typeof request?._rawBody === 'string') {
    const rawBody = request._rawBody
    return { rawBody, payload: rawBody ? JSON.parse(rawBody) : {} }
  }

  if (request?.body !== undefined && request.body !== null && !(request.body instanceof ReadableStream)) {
    if (typeof request.body === 'string') {
      return { rawBody: request.body, payload: request.body ? JSON.parse(request.body) : {} }
    }
    return { rawBody: JSON.stringify(request.body), payload: request.body }
  }

  if (typeof request?.text === 'function') {
    const rawBody = await request.text()
    return { rawBody, payload: rawBody ? JSON.parse(rawBody) : {} }
  }

  if (typeof request?.json === 'function') {
    const payload = await request.json()
    return { rawBody: JSON.stringify(payload), payload }
  }

  if (typeof request?.all === 'function') {
    const payload = request.all()
    return { rawBody: JSON.stringify(payload), payload }
  }

  return { rawBody: '', payload: {} }
}

async function verifyProviderNativeSignature(
  provider: NewsletterWebhookProvider,
  request: WebhookRequestLike | null | undefined,
  rawBody: string,
  payload: unknown,
): Promise<{ configured: boolean, ok: boolean, reason?: string }> {
  const webhooks = emailWebhookConfig()

  if (provider === 'sendgrid') {
    const publicKeyPem = webhooks?.sendgrid?.publicKeyPem ?? process.env.SENDGRID_WEBHOOK_PUBLIC_KEY ?? ''
    if (!publicKeyPem)
      return { configured: false, ok: false, reason: 'missing-config' }

    const signature = readHeader(request, 'x-twilio-email-event-webhook-signature')
    const timestamp = readHeader(request, 'x-twilio-email-event-webhook-timestamp')
    const result = verifySendgridSignature({ body: rawBody, signature, timestamp, publicKeyPem })
    return { configured: true, ok: result.ok, reason: result.ok ? undefined : result.reason }
  }

  if (provider === 'mailgun') {
    const signingKey = webhooks?.mailgun?.signingKey ?? process.env.MAILGUN_WEBHOOK_SIGNING_KEY ?? ''
    if (!signingKey)
      return { configured: false, ok: false, reason: 'missing-config' }

    const sig = (payload as { signature?: { timestamp?: unknown, token?: unknown, signature?: unknown } } | null)?.signature
    const result = verifyMailgunSignature({
      timestamp: String(sig?.timestamp ?? ''),
      token: String(sig?.token ?? ''),
      signature: String(sig?.signature ?? ''),
      signingKey,
    })
    return { configured: true, ok: result.ok, reason: result.ok ? undefined : result.reason }
  }

  // ses
  const expectedTopicArn = webhooks?.ses?.expectedTopicArn ?? process.env.SES_SNS_TOPIC_ARN ?? ''
  if (!expectedTopicArn)
    return { configured: false, ok: false, reason: 'missing-config' }

  const result = await verifySesSnsSignature({
    message: payload as Parameters<typeof verifySesSnsSignature>[0]['message'],
    expectedTopicArn,
  })
  return { configured: true, ok: result.ok, reason: result.ok ? undefined : result.reason }
}

/**
 * Ingest inbound newsletter provider webhooks (SES, SendGrid, Mailgun) and
 * apply bounce, complaint, and unsubscribe state transitions via
 * `ingestNewsletterWebhook()`.
 *
 * Fails closed (`401 missing-config`) unless either `NEWSLETTER_WEBHOOK_SECRET`
 * or the provider's native signing credential is configured and verified.
 */
export default new Action({
  name: 'NewsletterWebhookAction',
  description: 'Ingest inbound newsletter webhook events for bounces, complaints, and unsubscribes',
  method: 'POST',
  skipCsrf: true,

  async handle(request: RequestInstance) {
    const req = request as unknown as {
      params?: Record<string, string>
      param?: (name: string) => string | undefined
    }
    const rawProvider = String(req.params?.provider ?? req.param?.('provider') ?? '').trim().toLowerCase()
    if (!isSupportedProvider(rawProvider)) {
      return response.json(
        { ok: false, error: `Unsupported newsletter webhook provider '${rawProvider || 'unknown'}'. Expected one of: ses, sendgrid, mailgun.` },
        { status: 400 },
      )
    }

    const expectedSecret = process.env.NEWSLETTER_WEBHOOK_SECRET ?? ''
    const providedSecret = readHeader(request, 'x-newsletter-webhook-secret') ?? ''

    // Fast path: if a shared secret is configured and presented, validate it in constant time.
    let authenticated = false
    if (expectedSecret && providedSecret) {
      if (!safeEquals(providedSecret, expectedSecret)) {
        return response.json(
          { ok: false, reason: 'bad-signature', error: 'Unauthorized webhook signature.' },
          { status: 401 },
        )
      }
      authenticated = true
    }

    let rawBody = ''
    let payload: unknown
    try {
      const parsed = await readRawAndParsedBody(request)
      rawBody = parsed.rawBody
      payload = parsed.payload
    }
    catch {
      // If unauthenticated and neither secret nor provider key is configured, fail closed first.
      if (!authenticated && !expectedSecret) {
        const probe = await verifyProviderNativeSignature(rawProvider, request, '', {})
        if (!probe.configured) {
          return response.json(
            { ok: false, reason: 'missing-config', error: 'Newsletter webhook signing secret is not configured.' },
            { status: 401 },
          )
        }
      }
      return response.json({ ok: false, error: 'Invalid JSON webhook payload.' }, { status: 400 })
    }

    if (!authenticated) {
      const nativeCheck = await verifyProviderNativeSignature(rawProvider, request, rawBody, payload)
      if (nativeCheck.configured) {
        if (!nativeCheck.ok) {
          return response.json(
            { ok: false, reason: nativeCheck.reason ?? 'bad-signature', error: 'Unauthorized webhook signature.' },
            { status: 401 },
          )
        }
        authenticated = true
      }
      else if (expectedSecret) {
        return response.json(
          { ok: false, reason: 'missing-signature', error: 'Unauthorized webhook signature.' },
          { status: 401 },
        )
      }
      else {
        return response.json(
          { ok: false, reason: 'missing-config', error: 'Newsletter webhook signing secret is not configured.' },
          { status: 401 },
        )
      }
    }

    const result = await ingestNewsletterWebhook(rawProvider, payload)
    return response.json({ ok: true, ...result }, { status: 200 })
  },
})
