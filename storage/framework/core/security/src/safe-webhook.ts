import { createHmac } from 'node:crypto'
import { canonicalSecurityJson } from './hash-chain'
import { assertPublicOutboundUrl } from './outbound'

/**
 * SSRF-guarded, HMAC-SHA256 signed outbound webhook dispatcher with replay
 * timestamps and bounded timeouts.
 */

export interface SafeWebhookDeliveryReceipt {
  ok: boolean
  status: number
  timestamp: number
  signatureHeader: string
  error?: string
}

export async function safeWebhookDispatch(input: {
  url: string
  secret: string
  payload: unknown
  signatureHeaderName?: string
  timestampHeaderName?: string
  timeoutMs?: number
  now?: Date
  fetchImpl?: typeof fetch
}): Promise<SafeWebhookDeliveryReceipt> {

  const timestamp = Math.floor((input.now ?? new Date()).getTime() / 1000)
  const body = canonicalSecurityJson(input.payload)
  const digest = createHmac('sha256', input.secret).update(`${timestamp}.${body}`, 'utf8').digest('hex')
  const signatureHeader = `sha256=${digest}`

  try {
    await assertPublicOutboundUrl(input.url)
  }
  catch (error) {
    return {
      ok: false,
      status: 0,
      timestamp,
      signatureHeader,
      error: error instanceof Error ? error.message : 'Blocked unsafe outbound webhook URL.',
    }
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), Math.max(500, Math.min(30_000, input.timeoutMs ?? 5000)))

  try {
    const fetcher = input.fetchImpl ?? fetch
    const res = await fetcher(input.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [input.timestampHeaderName ?? 'X-Stacks-Timestamp']: String(timestamp),
        [input.signatureHeaderName ?? 'X-Stacks-Signature']: signatureHeader,
      },
      body,
      redirect: 'error',
      signal: controller.signal,
    })
    return {
      ok: res.ok,
      status: res.status,
      timestamp,
      signatureHeader,
      ...(!res.ok ? { error: `Webhook returned HTTP ${res.status}.` } : {}),
    }
  }
  catch (error) {
    return {
      ok: false,
      status: 0,
      timestamp,
      signatureHeader,
      error: error instanceof Error ? error.message : 'Webhook dispatch failed.',
    }
  }
  finally {
    clearTimeout(timeout)
  }
}
