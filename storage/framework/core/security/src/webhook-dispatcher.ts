import { Buffer } from 'node:buffer'
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto'
import { signHttpMessage } from './http-message-sig'
import { validateOutboundSsrfUrl } from './ssrf-dns-guard'

/**
 * Signed outbound webhook dispatcher with SSRF protection (IPv4/IPv6/DNS),
 * dual-secret rotation headers, optional RFC 9421 HTTP Message Signatures,
 * secret-at-rest encryption, secret scrubbing, exponential retry schedule,
 * and automatic circuit-breaker pausing after consecutive delivery failures.
 */

const WEBHOOK_SECRET_PREFIX = 'enc:v1:'
const WEBHOOK_HKDF_SALT = Buffer.from('stacks:webhook-secret:v1', 'utf8')
const SCRUB_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(?:sk|pk|whsec|ofk|of_live|of_test|ghp|gho|xoxb|xoxp)_[A-Za-z0-9_-]{8,}\b/g,
  /-----BEGIN [A-Z ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+ PRIVATE KEY-----/g,
]

function deriveWebhookKey(masterKey: string | Buffer): Buffer {
  const mat = typeof masterKey === 'string' ? Buffer.from(masterKey, 'utf8') : masterKey
  if (!Buffer.isBuffer(mat) || mat.length === 0 || (typeof masterKey === 'string' && masterKey.trim().length === 0)) {
    throw new RangeError('Webhook master encryption key must not be empty')
  }
  return Buffer.from(hkdfSync('sha256', mat, WEBHOOK_HKDF_SALT, Buffer.from('stacks:webhook-secret-key', 'utf8'), 32))
}

export function encryptWebhookSecret(plainSecret: string, masterKey: string | Buffer): string {
  if (!plainSecret) throw new RangeError('Webhook secret must not be empty')
  const key = deriveWebhookKey(masterKey)
  const iv = randomBytes(12)
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
    const encrypted = Buffer.concat([cipher.update(Buffer.from(plainSecret, 'utf8')), cipher.final()])
    const tag = cipher.getAuthTag()
    return `${WEBHOOK_SECRET_PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('base64')}`
  }
  finally {
    key.fill(0)
  }
}

export function decryptWebhookSecret(storedSecret: string, masterKey: string | Buffer): string {
  if (!storedSecret.startsWith(WEBHOOK_SECRET_PREFIX)) {
    return storedSecret
  }
  const body = storedSecret.slice(WEBHOOK_SECRET_PREFIX.length)
  const parts = body.split(':')
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted webhook secret envelope')
  }
  const [ivHex, tagHex, dataB64] = parts as [string, string, string]
  if (!/^[0-9a-f]{24}$/i.test(ivHex) || !/^[0-9a-f]{32}$/i.test(tagHex)) {
    throw new Error('Invalid IV or auth tag in encrypted webhook secret')
  }
  const key = deriveWebhookKey(masterKey)
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'), { authTagLength: 16 })
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'))
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8')
  }
  finally {
    key.fill(0)
  }
}

export function scrubWebhookSecrets(value: unknown, depth = 0): unknown {
  if (depth > 16) return '[REDACTED_DEPTH_LIMIT]'
  if (typeof value === 'string') {
    let out = value
    for (const pattern of SCRUB_PATTERNS) {
      out = out.replace(pattern, '[REDACTED]')
    }
    return out
  }
  if (Array.isArray(value)) {
    return value.map(item => scrubWebhookSecrets(item, depth + 1))
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/(?:secret|token|password|private_?key|api_?key|authorization|cookie)/i.test(k)) {
        out[k] = '[REDACTED]'
      }
      else {
        out[k] = scrubWebhookSecrets(v, depth + 1)
      }
    }
    return out
  }
  return value
}

export function isSafeWebhookUrl(rawUrl: string, resolvedIps: string[] = []): { safe: boolean, reason?: string } {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:')
      return { safe: false, reason: 'Outbound webhook URL must use HTTPS.' }
    if (parsed.username || parsed.password)
      return { safe: false, reason: 'Webhook URL must not embed credentials.' }
  }
  catch {
    return { safe: false, reason: 'Malformed webhook URL.' }
  }
  const ssrf = validateOutboundSsrfUrl(rawUrl, resolvedIps)
  if (!ssrf.allowed) {
    return { safe: false, reason: `Webhook destination blocked by SSRF policy (${ssrf.reason ?? 'blocked'}).` }
  }
  return { safe: true }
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
  endpoint: Pick<OutboundWebhookEndpoint, 'url' | 'secret' | 'previousSecret'> & { id?: string },
  event: string,
  payload: unknown,
  now: Date = new Date(),
  options?: { resolvedIps?: string[], includeRfc9421?: boolean, scrubSecrets?: boolean },
): SignedWebhookEnvelope {
  const timestamp = Math.floor(now.getTime() / 1000)
  const cleanPayload = options?.scrubSecrets ? scrubWebhookSecrets(payload) : payload
  const body = JSON.stringify({ event, timestamp, data: cleanPayload })
  const check = isSafeWebhookUrl(endpoint.url, options?.resolvedIps)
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

  if (!endpoint.secret || endpoint.secret.startsWith('enc:v1:')) {
    return {
      safe: false,
      reason: 'invalid_or_encrypted_webhook_secret',
      url: endpoint.url,
      timestamp,
      body,
      headers: {},
    }
  }

  const sigPrimary = createHmac('sha256', endpoint.secret).update(`${timestamp}.${body}`, 'utf8').digest('hex')
  const signatures = [`v1=${sigPrimary}`]
  if (endpoint.previousSecret && !endpoint.previousSecret.startsWith('enc:v1:')) {
    const sigPrev = createHmac('sha256', endpoint.previousSecret).update(`${timestamp}.${body}`, 'utf8').digest('hex')
    signatures.push(`v1_prev=${sigPrev}`)
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Stacks-Event': event,
    'X-Stacks-Timestamp': String(timestamp),
    'X-Stacks-Signature': signatures.join(','),
  }

  if (options?.includeRfc9421) {
    const parsed = new URL(endpoint.url)
    const rfc = signHttpMessage({
      method: 'POST',
      path: `${parsed.pathname}${parsed.search}`,
      body,
      keyId: endpoint.id ?? 'webhook-v1',
      secret: endpoint.secret,
      createdSec: timestamp,
    })
    Object.assign(headers, rfc.headers)
  }

  return {
    safe: true,
    url: endpoint.url,
    timestamp,
    body,
    headers,
  }
}

export function computeWebhookRetryDelaySeconds(attempt: number, baseSeconds = 15, maxSeconds = 3600): number {
  const safeAttempt = Number.isFinite(attempt) ? Math.max(1, Math.min(30, Math.floor(attempt))) : 1
  const safeBase = Number.isFinite(baseSeconds) && baseSeconds > 0 ? baseSeconds : 15
  const safeMax = Number.isFinite(maxSeconds) && maxSeconds > 0 ? maxSeconds : 3600
  return Math.min(safeMax, safeBase * (2 ** (safeAttempt - 1)))
}

export function recordWebhookOutcome(
  endpoint: OutboundWebhookEndpoint,
  outcome: { event: string, attempt?: number, ok: boolean, status: number, error?: string, maxConsecutiveFailures?: number, now?: Date },
): { endpoint: OutboundWebhookEndpoint, receipt: WebhookDeliveryAttempt } {
  const now = outcome.now ?? new Date()
  const rawAttempt = typeof outcome.attempt === 'number' && Number.isFinite(outcome.attempt) ? outcome.attempt : 1
  const rawMaxFail = typeof outcome.maxConsecutiveFailures === 'number' && Number.isFinite(outcome.maxConsecutiveFailures)
    ? outcome.maxConsecutiveFailures
    : 5
  const attempt = Math.max(1, Math.floor(rawAttempt))
  const maxFailures = Math.max(1, Math.floor(rawMaxFail))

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
