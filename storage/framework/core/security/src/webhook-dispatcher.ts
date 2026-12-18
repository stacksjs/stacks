import { createHmac } from 'node:crypto'

/**
 * Signed outbound webhook dispatcher with SSRF protection, dual-secret
 * rotation headers, exponential retry schedule, and automatic circuit-breaker
 * pausing after consecutive delivery failures.
 */

const BLOCKED_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^172\.(?:1[6-9]|2\d|3[01])\./,
  /^0\./,
  /^::1$/,
  /^fc/i,
  /^fd/i,
  /^fe80/i,
  /\.local$/i,
  /\.internal$/i,
]

export function isSafeWebhookUrl(rawUrl: string): { safe: boolean, reason?: string } {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:')
      return { safe: false, reason: 'Outbound webhook URL must use HTTPS.' }
    if (parsed.username || parsed.password)
      return { safe: false, reason: 'Webhook URL must not embed credentials.' }
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (!host || BLOCKED_HOST_PATTERNS.some(re => re.test(host)))
      return { safe: false, reason: 'Webhook destination blocked by SSRF private-network policy.' }
    return { safe: true }
  }
  catch {
    return { safe: false, reason: 'Malformed webhook URL.' }
  }
}

export interface OutboundWebhookEndpoint {
  id: string
  url: string
  secret: string
  previousSecret?: string | null
  events: string[]
  active: boolean
  consecutiveFailures: number
  pausedReason?: string | null
}

export interface SignedWebhookEnvelope {
  safe: boolean
  reason?: string
  url: string
  timestamp: number
  body: string
  headers: Record<string, string>
}

export interface WebhookDeliveryAttempt {
  endpointId: string
  event: string
  attempt: number
  ok: boolean
  status: number
  nextRetryDelaySeconds: number | null
  endpointPaused: boolean
  error?: string
  deliveredAt: string
}

export function buildSignedWebhookEnvelope(
  endpoint: Pick<OutboundWebhookEndpoint, 'url' | 'secret' | 'previousSecret'>,
  event: string,
  payload: unknown,
  now: Date = new Date(),
): SignedWebhookEnvelope {
  const timestamp = Math.floor(now.getTime() / 1000)
  const body = JSON.stringify({ event, timestamp, data: payload })
  const check = isSafeWebhookUrl(endpoint.url)
  if (!check.safe) {
    return {
      safe: false,
      reason: check.reason,
      url: endpoint.url,
      timestamp,
      body,
      headers: {},
    }
  }

  const sigPrimary = createHmac('sha256', endpoint.secret).update(`${timestamp}.${body}`, 'utf8').digest('hex')
  const signatures = [`v1=${sigPrimary}`]
  if (endpoint.previousSecret) {
    const sigPrev = createHmac('sha256', endpoint.previousSecret).update(`${timestamp}.${body}`, 'utf8').digest('hex')
    signatures.push(`v1_prev=${sigPrev}`)
  }

  return {
    safe: true,
    url: endpoint.url,
    timestamp,
    body,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Stacks-Event': event,
      'X-Stacks-Timestamp': String(timestamp),
      'X-Stacks-Signature': signatures.join(','),
    },
  }
}

export function computeWebhookRetryDelaySeconds(attempt: number, baseSeconds = 15, maxSeconds = 3600): number {
  const safeAttempt = Math.max(1, Math.floor(attempt))
  return Math.min(maxSeconds, baseSeconds * (2 ** (safeAttempt - 1)))
}

export function recordWebhookOutcome(
  endpoint: OutboundWebhookEndpoint,
  outcome: { event: string, attempt?: number, ok: boolean, status: number, error?: string, maxConsecutiveFailures?: number, now?: Date },
): { endpoint: OutboundWebhookEndpoint, receipt: WebhookDeliveryAttempt } {
  const now = outcome.now ?? new Date()
  const attempt = Math.max(1, outcome.attempt ?? 1)
  const maxFailures = Math.max(1, outcome.maxConsecutiveFailures ?? 5)

  if (outcome.ok) {
    const nextEndpoint: OutboundWebhookEndpoint = {
      ...endpoint,
      consecutiveFailures: 0,
      pausedReason: null,
    }
    return {
      endpoint: nextEndpoint,
      receipt: {
        endpointId: endpoint.id,
        event: outcome.event,
        attempt,
        ok: true,
        status: outcome.status,
        nextRetryDelaySeconds: null,
        endpointPaused: false,
        deliveredAt: now.toISOString(),
      },
    }
  }

  const failures = endpoint.consecutiveFailures + 1
  const shouldPause = failures >= maxFailures
  const nextEndpoint: OutboundWebhookEndpoint = {
    ...endpoint,
    consecutiveFailures: failures,
    active: shouldPause ? false : endpoint.active,
    pausedReason: shouldPause ? `Paused automatically after ${failures} consecutive delivery failures.` : endpoint.pausedReason ?? null,
  }

  return {
    endpoint: nextEndpoint,
    receipt: {
      endpointId: endpoint.id,
      event: outcome.event,
      attempt,
      ok: false,
      status: outcome.status,
      nextRetryDelaySeconds: shouldPause ? null : computeWebhookRetryDelaySeconds(attempt),
      endpointPaused: shouldPause,
      error: outcome.error,
      deliveredAt: now.toISOString(),
    },
  }
}
