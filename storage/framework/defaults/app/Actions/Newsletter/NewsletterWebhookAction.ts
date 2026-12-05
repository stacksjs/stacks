import type { NewsletterWebhookProvider } from '@stacksjs/newsletter'
import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'
import process from 'node:process'
import { Action } from '@stacksjs/actions/runtime'
import { ingestNewsletterWebhook } from '@stacksjs/newsletter'
import { response } from '@stacksjs/router'

const SUPPORTED_PROVIDERS = new Set<NewsletterWebhookProvider>(['ses', 'sendgrid', 'mailgun'])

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

function readHeader(request: any, name: string): string | null {
  const value = (typeof request?.header === 'function' && request.header(name))
    || request?.headers?.get?.(name)
  return typeof value === 'string' ? value : null
}

async function readPayload(request: any): Promise<unknown> {
  if (request?.body !== undefined && request.body !== null && !(request.body instanceof ReadableStream)) {
    if (typeof request.body === 'string')
      return JSON.parse(request.body)
    return request.body
  }

  if (typeof request?.json === 'function')
    return await request.json()

  if (typeof request?.text === 'function') {
    const raw = await request.text()
    return raw ? JSON.parse(raw) : {}
  }

  if (typeof request?.all === 'function')
    return request.all()

  return {}
}

/**
 * Ingest inbound newsletter provider webhooks (SES, SendGrid, Mailgun) and
 * apply bounce, complaint, and unsubscribe state transitions via
 * `ingestNewsletterWebhook()`.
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
    if (expectedSecret) {
      const providedSecret = readHeader(request, 'x-newsletter-webhook-secret') ?? ''
      if (!providedSecret || !safeEquals(providedSecret, expectedSecret)) {
        return response.json({ ok: false, error: 'Unauthorized webhook signature.' }, { status: 401 })
      }
    }

    let payload: unknown
    try {
      payload = await readPayload(request)
    }
    catch {
      return response.json({ ok: false, error: 'Invalid JSON webhook payload.' }, { status: 400 })
    }

    const result = await ingestNewsletterWebhook(rawProvider, payload)
    return response.json({ ok: true, ...result }, { status: 200 })
  },
})
