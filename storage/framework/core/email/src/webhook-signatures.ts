/**
 * Per-provider webhook signature verification (stacksjs/stacks#1881).
 *
 * Each provider signs its outgoing webhook differently:
 *
 *   - Mailgun: HMAC-SHA256 over `timestamp+token` with the webhook
 *              signing key. Constant-time compare.
 *
 *   - Postmark: HTTP Basic Auth (username `'stacks'` or app-chosen,
 *               password = the webhook secret) PLUS source-IP
 *               allowlist. Postmark doesn't sign the body — they
 *               rely on the auth + IP combo to authenticate.
 *
 *   - SES (SNS): RSA signature (SHA-256, or SHA-1 where the app allows
 *                it) over a canonical message form
 *                using a cert published at a `SigningCertURL`. Cert
 *                URL must match the standard SNS pattern
 *                (`sns.<region>.amazonaws.com` host) to prevent
 *                SSRF against an attacker-controlled URL.
 *
 *   - SendGrid: ECDSA over `timestamp + body` with the public key
 *               from their dashboard. P-256 curve, DER signature.
 *
 * Each function takes the bits it needs (request body, _headers,
 * configured secret) and returns a discriminated `{ ok, reason? }`
 * — the route handler maps `ok: false` to a 401/403 without
 * touching the rest of the pipeline.
 */

import { createHmac, createVerify, timingSafeEqual } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { config } from '@stacksjs/config'
import { log } from '@stacksjs/logging'

export type SignatureVerification =
  | { ok: true }
  | { ok: false, reason: 'missing-config' | 'missing-signature' | 'bad-signature' | 'sha1-signature' | 'expired' | 'untrusted-cert-url' | 'cert-fetch-failed' }

// =============================================================================
// Mailgun
// =============================================================================

export interface MailgunSignatureInput {
  /** Timestamp from `signature.timestamp` in the webhook payload. */
  timestamp: string
  /** Token from `signature.token` in the webhook payload. */
  token: string
  /** Signature from `signature.signature` in the webhook payload. */
  signature: string
  /** Mailgun's webhook signing key (from config or env). */
  signingKey: string
  /**
   * Maximum age of `timestamp` in seconds before the request is
   * rejected as a replay. Default 5 minutes — matches Mailgun's
   * recommended window.
   */
  toleranceSeconds?: number
}

/**
 * Verify a Mailgun webhook signature. Mailgun signs
 * `${timestamp}${token}` with HMAC-SHA256; the hex digest is
 * compared in constant time against the `signature` field.
 *
 * The timestamp is checked against wall clock with a configurable
 * tolerance (default 5 minutes) to reject replays. Constant-time
 * compare prevents signature-timing oracles.
 */
export function verifyMailgunSignature(input: MailgunSignatureInput): SignatureVerification {
  if (!input.signingKey) return { ok: false, reason: 'missing-config' }
  if (!input.timestamp || !input.token || !input.signature)
    return { ok: false, reason: 'missing-signature' }

  const tolerance = input.toleranceSeconds ?? 300
  const ts = Number(input.timestamp)
  if (!Number.isFinite(ts)) return { ok: false, reason: 'bad-signature' }

  const now = Math.floor(Date.now() / 1000)
  if (Math.abs(now - ts) > tolerance) return { ok: false, reason: 'expired' }

  const expected = createHmac('sha256', input.signingKey)
    .update(`${input.timestamp}${input.token}`)
    .digest('hex')

  if (!/^[0-9a-f]+$/i.test(input.signature) || input.signature.length !== expected.length)
    return { ok: false, reason: 'bad-signature' }

  let provided: Buffer
  try { provided = Buffer.from(input.signature, 'hex') }
  catch { return { ok: false, reason: 'bad-signature' } }
  const expectedBuf = Buffer.from(expected, 'hex')
  if (provided.length !== expectedBuf.length) return { ok: false, reason: 'bad-signature' }
  if (!timingSafeEqual(provided, expectedBuf)) return { ok: false, reason: 'bad-signature' }

  return { ok: true }
}

// =============================================================================
// Postmark
// =============================================================================

export interface PostmarkAuthInput {
  /** Value of the `Authorization` request header. */
  authorizationHeader: string | null | undefined
  /** Expected username (caller-chosen, configured in Postmark dashboard). */
  expectedUsername: string
  /** Expected password (the webhook secret, configured in Postmark dashboard). */
  expectedPassword: string
  /**
   * Optional source IP for the IP-allowlist check. Postmark publishes
   * their webhook source IPs at https://postmarkapp.com/support/article/800-…
   * Pass the list configured for your account; omit to skip.
   */
  sourceIp?: string
  ipAllowlist?: ReadonlyArray<string>
}

/**
 * Verify a Postmark webhook. Postmark uses HTTP Basic Auth (the app
 * configures the username + password when registering the webhook in
 * the Postmark dashboard); they don't sign the body. The auth check
 * is constant-time. Optional IP-allowlist check rejects requests
 * from outside Postmark's published source IPs.
 */
export function verifyPostmarkAuth(input: PostmarkAuthInput): SignatureVerification {
  if (!input.expectedUsername || !input.expectedPassword)
    return { ok: false, reason: 'missing-config' }

  if (!input.authorizationHeader || !input.authorizationHeader.startsWith('Basic '))
    return { ok: false, reason: 'missing-signature' }

  let decoded: string

  try {
    decoded = Buffer.from(input.authorizationHeader.slice(6), 'base64').toString('utf8')
  }
  catch { return { ok: false, reason: 'bad-signature' } }

  const colonIndex = decoded.indexOf(':')
  if (colonIndex <= 0) return { ok: false, reason: 'bad-signature' }

  const user = decoded.slice(0, colonIndex)
  const pass = decoded.slice(colonIndex + 1)

  // Constant-time compare both fields. Equal-length pad prevents
  // length-leak via timingSafeEqual's own length check.
  const userMatch = safeStringEquals(user, input.expectedUsername)
  const passMatch = safeStringEquals(pass, input.expectedPassword)
  if (!userMatch || !passMatch) return { ok: false, reason: 'bad-signature' }

  if (input.ipAllowlist && input.ipAllowlist.length > 0) {
    const normalizedSource = normalizeIpForAllowlist(input.sourceIp)
    const normalizedAllowlist = input.ipAllowlist.map(ip => normalizeIpForAllowlist(ip)).filter(Boolean)
    if (!normalizedSource || !normalizedAllowlist.includes(normalizedSource))
      return { ok: false, reason: 'bad-signature' }
  }

  return { ok: true }
}

function normalizeIpForAllowlist(ip: string | undefined): string {
  if (!ip) return ''

  let clean = ip.trim().toLowerCase()
  // Strip brackets around IPv6 literals if present
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1)
  }
  // Unwrap IPv4-mapped IPv6 addresses (e.g. "::ffff:3.134.147.250" -> "3.134.147.250")
  if (clean.startsWith('::ffff:')) {
    const v4 = clean.slice(7)
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(v4)) {
      return v4
    }
  }

  return clean
}

function safeStringEquals(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8')
  const bBuf = Buffer.from(b, 'utf8')

  if (aBuf.length !== bBuf.length) {
    // Still consume time proportional to the longer buffer so the
    // length check doesn't leak.
    const dummy = Buffer.alloc(Math.max(aBuf.length, bBuf.length))
    timingSafeEqual(dummy, dummy)
    return false
  }

  return timingSafeEqual(aBuf, bBuf)
}

// =============================================================================
// SES (via SNS)
// =============================================================================

export interface SesSnsSignatureInput {
  /** Full parsed SNS message body (the JSON Amazon POSTs). */
  message: {
    Type: 'Notification' | 'SubscriptionConfirmation' | 'UnsubscribeConfirmation'
    MessageId: string
    TopicArn: string
    Subject?: string
    Message: string
    Timestamp: string
    SignatureVersion: string
    Signature: string
    SigningCertURL: string
    Token?: string
    SubscribeURL?: string
    [key: string]: unknown
  }
  /**
   * Async helper to fetch the signing cert. Injected so callers
   * can control the HTTP client (timeouts, retries, mocks for tests).
   * Default fetcher uses the global `fetch` — see {@link defaultCertFetcher}.
   */
  fetchCert?: (url: string) => Promise<string>
  /**
   * Allowed host pattern for `SigningCertURL`. Without this, an
   * attacker could POST an SNS-shaped message pointing at their own
   * cert — defaults to `/^sns\.[a-z0-9-]+\.amazonaws\.com$/` which
   * matches every AWS region.
   */
  certUrlHostAllowlist?: RegExp
  /**
   * Expected SNS TopicArn (or list of allowed TopicArns). Strongly
   * recommended in production so another AWS account's SNS topic
   * cannot forge notifications signed by a legitimate AWS SNS cert.
   */
  expectedTopicArn?: string | ReadonlyArray<string>
  /**
   * Maximum age of `message.Timestamp` in seconds before rejecting as
   * a replay. Default 3600 (1 hour). Set to `Infinity` to disable.
   */
  toleranceSeconds?: number
  /**
   * Explicitly opt in to legacy SNS `SignatureVersion: "1"` (RSA-SHA1).
   * Falls back to `email.webhooks.ses.allowSha1`, then `false` (only
   * SignatureVersion "2" / RSA-SHA256 accepted).
   *
   * An SNS topic signs with version 1 until its `SignatureVersion` attribute
   * is set to 2, so a refused message says so: `sha1-signature`, with a warning
   * that names the setting.
   */
  allowSha1?: boolean
}

const DEFAULT_SNS_HOST_ALLOWLIST = /^sns\.[a-z0-9-]+\.amazonaws\.com$/

export function isTrustedSnsUrl(rawUrl: string, allowlist: RegExp = DEFAULT_SNS_HOST_ALLOWLIST, requirePemPath = false): boolean {
  let parsed: URL
  try { parsed = new URL(rawUrl) }
  catch { return false }
  if (parsed.protocol !== 'https:') return false
  if (parsed.username || parsed.password) return false
  if (parsed.port && parsed.port !== '443') return false
  if (!allowlist.test(parsed.hostname)) return false
  if (requirePemPath && !parsed.pathname.endsWith('.pem')) return false

  return true
}

const MAX_CERT_BYTES = 64 * 1024
const SNS_CERT_CACHE_MAX = 64
const SNS_CERT_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const snsCertCache = new Map<string, { pem: string, expiresAt: number }>()

export function clearSnsCertCache(): void {
  snsCertCache.clear()
}

async function readStreamBounded(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue

      total += value.byteLength

      if (total > maxBytes) {
        void reader.cancel().catch(() => {})
        throw new Error('SNS cert exceeds maximum size')
      }

      chunks.push(new Uint8Array(value))
    }
  }
  finally {
    reader.releaseLock()
  }

  const merged = new Uint8Array(total)
  let offset = 0

  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }

  return merged
}

async function defaultCertFetcher(url: string): Promise<string> {
  const now = Date.now()
  const cached = snsCertCache.get(url)

  if (cached && cached.expiresAt > now) {
    // Refresh LRU order
    snsCertCache.delete(url)
    snsCertCache.set(url, cached)
    return cached.pem
  }

  if (cached) snsCertCache.delete(url)

  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000) })

  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new Error(`SNS cert fetch returned ${res.status}`)
  }

  const declared = Number(res.headers.get('content-length'))

  if (Number.isFinite(declared) && declared > MAX_CERT_BYTES) {
    await res.body?.cancel().catch(() => {})
    throw new Error('SNS cert exceeds maximum size')
  }

  const bytes = res.body
    ? await readStreamBounded(res.body, MAX_CERT_BYTES)
    : new Uint8Array(await res.arrayBuffer())
  if (bytes.byteLength > MAX_CERT_BYTES)
    throw new Error('SNS cert exceeds maximum size')

  const pem = new TextDecoder().decode(bytes)

  snsCertCache.set(url, { pem, expiresAt: now + SNS_CERT_CACHE_TTL_MS })

  while (snsCertCache.size > SNS_CERT_CACHE_MAX) {
    const oldest = snsCertCache.keys().next().value
    if (oldest === undefined) break

    snsCertCache.delete(oldest)
  }

  return pem
}

const warnedSha1Topics = new Set<string>()

/** Once per topic: a new topic signs with SHA-1, and every event it sends is refused. */
function warnSha1Topic(topicArn: string): void {
  const topic = String(topicArn)
  if (warnedSha1Topics.has(topic) || warnedSha1Topics.size >= 100)
    return

  warnedSha1Topics.add(topic)
  log.warn(
    `[email/webhooks] refused an SES event: SNS topic ${topic} signs with SHA-1 (SignatureVersion 1), which every topic does until it is told otherwise. `
    + `Bounces and complaints are not being recorded. Set the topic's SignatureVersion to 2 `
    + `(aws sns set-topic-attributes --topic-arn ${topic} --attribute-name SignatureVersion --attribute-value 2), `
    + `or accept SHA-1 with email.webhooks.ses.allowSha1.`,
  )
}

/**
 * Verify an SNS message signature (SES uses SNS for delivery). The
 * cert URL host MUST match `sns.<region>.amazonaws.com` — any other
 * host is treated as untrusted (defense against SSRF via crafted
 * SigningCertURL).
 *
 * Note: this function intentionally only does the structural +
 * cert-URL check + signature verify. SubscriptionConfirmation
 * handling (responding to `SubscribeURL` to complete the topic
 * binding) is the route handler's job since it's a one-time setup
 * action distinct from per-event verification.
 */
export async function verifySesSnsSignature(input: SesSnsSignatureInput): Promise<SignatureVerification> {
  const msg = input.message
  if (!msg || !msg.Signature || !msg.SigningCertURL) return { ok: false, reason: 'missing-signature' }

  if (input.expectedTopicArn !== undefined) {
    const allowedTopics = (Array.isArray(input.expectedTopicArn) ? input.expectedTopicArn : [input.expectedTopicArn])
      .map(t => t.trim())
      .filter(Boolean)
    if (allowedTopics.length === 0)
      return { ok: false, reason: 'missing-config' }
    if (!msg.TopicArn || !allowedTopics.includes(msg.TopicArn))
      return { ok: false, reason: 'bad-signature' }
  }

  const tolerance = input.toleranceSeconds ?? 3600

  if (Number.isFinite(tolerance)) {
    const tsMs = Date.parse(msg.Timestamp)
    if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > tolerance * 1000)
      return { ok: false, reason: 'expired' }
  }

  const allowlist = input.certUrlHostAllowlist ?? DEFAULT_SNS_HOST_ALLOWLIST
  if (!isTrustedSnsUrl(msg.SigningCertURL, allowlist, true))
    return { ok: false, reason: 'untrusted-cert-url' }

  if ((msg.Type === 'SubscriptionConfirmation' || msg.Type === 'UnsubscribeConfirmation') && msg.SubscribeURL) {
    if (!isTrustedSnsUrl(msg.SubscribeURL, allowlist, false))
      return { ok: false, reason: 'untrusted-cert-url' }
  }

  let certPem: string
  try { certPem = await (input.fetchCert ?? defaultCertFetcher)(msg.SigningCertURL) }
  catch { return { ok: false, reason: 'cert-fetch-failed' } }

  // Build the canonical string-to-sign per SNS docs. The field set
  // varies by Message Type — Notifications include Subject if
  // present; SubscriptionConfirmation uses Token + SubscribeURL.
  const canonical = canonicalSnsString(msg)
  if (!canonical) return { ok: false, reason: 'bad-signature' }

  let sigBuf: Buffer
  try { sigBuf = Buffer.from(msg.Signature, 'base64') }
  catch { return { ok: false, reason: 'bad-signature' } }

  if (msg.SignatureVersion !== '1' && msg.SignatureVersion !== '2')
    return { ok: false, reason: 'bad-signature' }

  if (msg.SignatureVersion === '1' && (input.allowSha1 ?? config.email?.webhooks?.ses?.allowSha1) !== true) {
    warnSha1Topic(msg.TopicArn)
    return { ok: false, reason: 'sha1-signature' }
  }

  const algo = msg.SignatureVersion === '2' ? 'SHA256' : 'SHA1'

  try {
    const verifier = createVerify(`RSA-${algo}`)
    verifier.update(canonical, 'utf8')
    const valid = verifier.verify(certPem, sigBuf)
    return valid ? { ok: true } : { ok: false, reason: 'bad-signature' }
  }
  catch {
    return { ok: false, reason: 'bad-signature' }
  }
}

function canonicalSnsString(msg: SesSnsSignatureInput['message']): string | null {
  // Spec: https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html
  // Sorted key order with newline separators, key + \n + value + \n.
  if (typeof msg.Message !== 'string' || typeof msg.MessageId !== 'string' || typeof msg.Timestamp !== 'string' || typeof msg.TopicArn !== 'string')
    return null

  const fields: string[] = []

  if (msg.Type === 'Notification') {
    fields.push('Message', msg.Message)
    fields.push('MessageId', msg.MessageId)

    if (msg.Subject !== undefined) {
      if (typeof msg.Subject !== 'string') return null

      fields.push('Subject', msg.Subject)
    }

    fields.push('Timestamp', msg.Timestamp)
    fields.push('TopicArn', msg.TopicArn)
    fields.push('Type', msg.Type)
  }
  else if (msg.Type === 'SubscriptionConfirmation' || msg.Type === 'UnsubscribeConfirmation') {
    fields.push('Message', msg.Message)
    fields.push('MessageId', msg.MessageId)
    if (typeof msg.SubscribeURL !== 'string' || !msg.SubscribeURL || typeof msg.Token !== 'string' || !msg.Token) return null

    fields.push('SubscribeURL', msg.SubscribeURL)
    fields.push('Timestamp', msg.Timestamp)
    fields.push('Token', msg.Token)
    fields.push('TopicArn', msg.TopicArn)
    fields.push('Type', msg.Type)
  }
  else {
    return null
  }

  let out = ''
  for (const f of fields) out += `${f}\n`
  return out
}

// =============================================================================
// SendGrid
// =============================================================================

export interface SendgridSignatureInput {
  /** Raw request body (string). */
  body: string
  /** Value of the `X-Twilio-Email-Event-Webhook-Signature` header. */
  signature: string | null | undefined
  /** Value of the `X-Twilio-Email-Event-Webhook-Timestamp` header. */
  timestamp: string | null | undefined
  /**
   * Public key from the SendGrid Event Webhook signed setup page,
   * PEM-encoded. SendGrid uses ECDSA on the P-256 curve.
   */
  publicKeyPem: string
  /** Replay tolerance in seconds (default 300). */
  toleranceSeconds?: number
}

/**
 * Verify a SendGrid Event Webhook signature. SendGrid signs
 * `${timestamp}${body}` with ECDSA-SHA256 using the public key from
 * their signed-webhook setup page. Signature is base64 in the
 * `X-Twilio-Email-Event-Webhook-Signature` header.
 */
export function verifySendgridSignature(input: SendgridSignatureInput): SignatureVerification {
  if (!input.publicKeyPem) return { ok: false, reason: 'missing-config' }
  if (!input.signature || !input.timestamp) return { ok: false, reason: 'missing-signature' }

  const tolerance = input.toleranceSeconds ?? 300
  const ts = Number(input.timestamp)
  if (!Number.isFinite(ts)) return { ok: false, reason: 'bad-signature' }
  if (Math.abs(Math.floor(Date.now() / 1000) - ts) > tolerance) return { ok: false, reason: 'expired' }

  let sigBuf: Buffer
  try { sigBuf = Buffer.from(input.signature, 'base64') }
  catch { return { ok: false, reason: 'bad-signature' } }

  try {
    const verifier = createVerify('SHA256')
    verifier.update(`${input.timestamp}${input.body}`, 'utf8')
    const valid = verifier.verify(input.publicKeyPem, sigBuf)
    return valid ? { ok: true } : { ok: false, reason: 'bad-signature' }
  }
  catch {
    return { ok: false, reason: 'bad-signature' }
  }
}

// =============================================================================
// PostShiba & CommsHQ (HMAC-SHA256 over `{timestamp}.{body}`)
// =============================================================================

export interface HmacTimestampSignatureInput {
  /** Raw request body (string). */
  body: string
  /** Value of `X-Capsule-Timestamp` or `X-CommsHQ-Timestamp`. */
  timestamp: string | null | undefined
  /** Value of `X-Capsule-Signature` or `X-CommsHQ-Signature` (`sha256=<hex>` or bare `<hex>`). */
  signature: string | null | undefined
  /** Endpoint signing secret. */
  signingSecret: string
  /** Replay tolerance in seconds (default 300). */
  toleranceSeconds?: number
}

/**
 * Verify a PostShiba (`X-Capsule-Timestamp` / `X-Capsule-Signature`) or
 * CommsHQ (`X-CommsHQ-Timestamp` / `X-CommsHQ-Signature`) webhook signature.
 * Computes HMAC-SHA256 over `${timestamp}.${body}` and compares in constant time.
 */
export function verifyPostShibaSignature(input: HmacTimestampSignatureInput): SignatureVerification {
  if (!input.signingSecret) return { ok: false, reason: 'missing-config' }
  if (!input.signature || !input.timestamp) return { ok: false, reason: 'missing-signature' }

  const tolerance = input.toleranceSeconds ?? 300
  const ts = Number(input.timestamp)
  if (!Number.isFinite(ts)) return { ok: false, reason: 'bad-signature' }
  if (Math.abs(Math.floor(Date.now() / 1000) - ts) > tolerance) return { ok: false, reason: 'expired' }

  const rawHex = input.signature.trim().replace(/^sha256=/i, '')
  if (!/^[0-9a-f]{64}$/i.test(rawHex)) return { ok: false, reason: 'bad-signature' }

  const expected = createHmac('sha256', input.signingSecret)
    .update(`${input.timestamp}.${input.body}`, 'utf8')
    .digest('hex')

  const providedBuf = Buffer.from(rawHex, 'hex')
  const expectedBuf = Buffer.from(expected, 'hex')
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return { ok: false, reason: 'bad-signature' }
  }

  return { ok: true }
}

/** Alias for CommsHQ outbound & inbound webhooks using the identical HMAC-SHA256 `{timestamp}.{body}` scheme. */
export const verifyCommsHqSignature: typeof verifyPostShibaSignature = verifyPostShibaSignature

export interface CachedSnsCertFetcherOptions {
  /** Cache TTL in milliseconds (default: 1 hour). */
  ttlMs?: number
  /** Maximum distinct cert URLs cached in memory (default: 32). */
  maxEntries?: number
  /** Custom underlying fetcher (e.g. SSRF-guarded `fetchPublicUrl`). */
  fetchCert: (url: string) => Promise<string>
}

/**
 * Wrap an AWS SNS certificate fetcher with a bounded in-memory TTL cache so
 * high-volume SES/SNS webhook deliveries do not pay an HTTPS round-trip per
 * notification. Deduplicates concurrent in-flight fetches for the same URL.
 */
export function createCachedSnsCertFetcher(options: CachedSnsCertFetcherOptions): (url: string) => Promise<string> {
  const ttlMs = Number.isFinite(options.ttlMs) && (options.ttlMs ?? 0) > 0 ? Math.floor(options.ttlMs!) : 3_600_000
  const maxEntries = Number.isFinite(options.maxEntries) && (options.maxEntries ?? 0) > 0 ? Math.floor(options.maxEntries!) : 32
  const cache = new Map<string, { pem: string, expiresAt: number }>()
  const inflight = new Map<string, Promise<string>>()

  return async (url: string): Promise<string> => {
    const now = Date.now()
    const hit = cache.get(url)

    if (hit && hit.expiresAt > now) {
      cache.delete(url)
      cache.set(url, hit)
      return hit.pem
    }

    cache.delete(url)

    let pending = inflight.get(url)

    if (!pending) {
      pending = options.fetchCert(url).then((pem) => {
        if (cache.size >= maxEntries) {
          const oldest = cache.keys().next().value
          if (oldest !== undefined) cache.delete(oldest)
        }

        cache.set(url, { pem, expiresAt: Date.now() + ttlMs })
        return pem
      }).finally(() => {
        inflight.delete(url)
      })

      inflight.set(url, pending)
    }
    return await pending
  }
}
