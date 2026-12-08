import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * Thrown when a webhook signature fails verification.
 *
 * Catch this specifically to differentiate signature failures from generic
 * errors. Returning a 400 (rather than 500) on this class is the standard
 * response for failed webhook auth.
 */
export class InvalidWebhookSignature extends Error {
  /** Machine-readable reason — useful for logging without leaking detail to caller */
  readonly reason: 'malformed' | 'expired' | 'mismatch' | 'missing'

  constructor(message: string, reason: 'malformed' | 'expired' | 'mismatch' | 'missing' = 'mismatch') {
    super(message)
    this.name = 'InvalidWebhookSignature'
    this.reason = reason
  }
}

/**
 * Supported webhook providers with built-in signature schemes.
 */
export type WebhookProvider =
  | 'stripe'
  | 'github'
  | 'generic'
  | 'signed'
  | 'shopify'
  | 'linear'
  | 'slack'
  | 'svix'
  | 'standard-webhooks'

/**
 * Options controlling webhook verification behavior.
 */
export interface VerifyWebhookOptions {
  /**
   * Maximum age (seconds) of a timestamped signature before rejection.
   * Replay-protection — defaults to 300s (5 min) to match Stripe's recommendation.
   * Applies to timestamped providers (stripe, signed, linear, slack, svix, standard-webhooks).
   */
  toleranceSeconds?: number
  /**
   * Algorithm for the generic HMAC scheme. Defaults to 'sha256'.
   * Ignored for providers that fix their own algorithm.
   */
  algorithm?: 'sha256' | 'sha512' | 'sha1'
  /**
   * Override the "current time" reference (epoch ms) for tolerance checks.
   * Primarily for deterministic testing — never set this in production.
   */
  now?: number
  /**
   * Request timestamp header/value for providers that send the timestamp
   * separately from the signature (e.g. `slack`, `linear`, `svix`, `standard-webhooks`).
   */
  timestamp?: string | number
  /**
   * Delivery / message ID header for providers that bind it into the signed
   * payload (e.g. `svix-id` / `webhook-id` for `svix` and `standard-webhooks`).
   */
  id?: string
}

/**
 * Headers required for Svix / Standard Webhooks verification.
 */
export interface SvixWebhookHeaders {
  id: string
  timestamp: string | number
  signature: string
}

/**
 * Options for Linear webhook verification.
 */
export interface VerifyLinearOptions {
  timestamp?: number | string
  toleranceSeconds?: number
  now?: number
}

/**
 * Convert a hex-encoded string to a Buffer in constant time-friendly fashion.
 * `Buffer.from(s, 'hex')` returns an empty buffer on malformed input rather
 * than throwing — we treat that as "malformed signature" upstream.
 */
function hexToBuffer(hex: string): Buffer {
  // Validate hex chars before decoding so we can fail loudly on garbage.
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0)
    throw new InvalidWebhookSignature('Signature is not valid hex', 'malformed')
  return Buffer.from(hex, 'hex')
}

/**
 * Convert a base64-encoded string to a Buffer, rejecting invalid characters or empty output.
 */
function base64ToBuffer(b64: string, label = 'Signature'): Buffer {
  const trimmed = b64.trim()
  if (!trimmed || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 === 1)
    throw new InvalidWebhookSignature(`${label} is not valid base64`, 'malformed')
  const buf = Buffer.from(trimmed, 'base64')
  if (buf.length === 0)
    throw new InvalidWebhookSignature(`${label} is not valid base64`, 'malformed')
  return buf
}

/**
 * Compute an HMAC digest using a string or raw key Buffer.
 */
function hmacWithKey(key: string | Buffer, payload: string | Buffer, algorithm: string): Buffer {
  return createHmac(algorithm, key).update(payload).digest()
}

/**
 * Length-safe constant-time equality for two HMAC digests.
 *
 * `timingSafeEqual` requires equal-length buffers; if lengths differ we still
 * do a constant-time comparison against `a` itself (so the work shape doesn't
 * vary) and then return false.
 */
function bufferEquals(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) {
    timingSafeEqual(a, a)
    return false
  }
  return timingSafeEqual(a, b)
}

/**
 * Compute an HMAC digest of `payload` with `secret` and return it as a Buffer.
 */
function hmac(secret: string, payload: string | Buffer, algorithm: string): Buffer {
  return createHmac(algorithm, secret).update(payload).digest()
}

/**
 * Parse a timestamped signature header value (Stripe's `Stripe-Signature`,
 * and what {@link signWebhook} writes).
 *
 * Format: `t=1712345678,v1=abc...,v1=def...,v0=...`
 *
 * A sender rotating secrets emits multiple v1 entries — we accept the
 * webhook if ANY v1 entry matches the recomputed signature (still in
 * constant time per entry).
 */
function parseTimestampedSignature(header: string, label: string): { timestamp: number, signatures: string[] } {
  const parts = header.split(',')
  let timestamp = Number.NaN
  const signatures: string[] = []

  for (const part of parts) {
    const idx = part.indexOf('=')
    if (idx === -1)
      continue
    const key = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (key === 't')
      timestamp = /^\d+$/.test(value) ? Number.parseInt(value, 10) : Number.NaN
    else if (key === 'v1')
      signatures.push(value)
  }

  if (!Number.isFinite(timestamp) || signatures.length === 0)
    throw new InvalidWebhookSignature(`${label} header is malformed`, 'malformed')

  return { timestamp, signatures }
}

/**
 * Check a timestamped `t=<unix>,v1=<hex>` signature header: HMAC-SHA256 of
 * `${t}.${body}`, any `v1` entry may match (a sender rotating its secret
 * signs with both), and `t` must be within `toleranceSeconds` of now.
 * `label` names the sender and its header in error messages.
 */
function resolveToleranceSeconds(value: number | undefined): number {
  const tolerance = value ?? 300
  if (!Number.isFinite(tolerance) || tolerance < 0)
    throw new RangeError('toleranceSeconds must be a non-negative finite number')
  return tolerance
}

function verifyTimestampedSignature(
  secret: string,
  signatureHeader: string,
  body: string | Buffer,
  options: VerifyWebhookOptions,
  label: { name: string, header: string },
): true {
  if (!secret)
    throw new InvalidWebhookSignature(`${label.name} secret is empty`, 'missing')
  if (!signatureHeader)
    throw new InvalidWebhookSignature(`${label.header} header is missing`, 'missing')

  const { timestamp, signatures } = parseTimestampedSignature(signatureHeader, label.header)

  const tolerance = resolveToleranceSeconds(options.toleranceSeconds)
  const nowSec = Math.floor((options.now ?? Date.now()) / 1000)
  // Both directions: a timestamp from the future is as replayable as an old one.
  if (Math.abs(nowSec - timestamp) > tolerance)
    throw new InvalidWebhookSignature(`${label.name} timestamp is outside tolerance window`, 'expired')

  // The signed payload is `${timestamp}.${payload}` — exact concatenation matters.
  // Keep raw bytes intact when `body` is a Buffer so non-UTF-8 payloads are not mangled.
  const signedPayload = typeof body === 'string'
    ? `${timestamp}.${body}`
    : Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), body])
  const expected = hmac(secret, signedPayload, 'sha256')

  for (const sig of signatures) {
    let candidate: Buffer
    try {
      candidate = hexToBuffer(sig)
    }
    catch {
      // Skip a malformed v1 entry — there may be several, and another may match.
      continue
    }
    if (bufferEquals(expected, candidate))
      return true
  }

  throw new InvalidWebhookSignature(`${label.name} signature did not match`, 'mismatch')
}

/**
 * Verify a Stripe webhook signature.
 *
 * Stripe signs the concatenation `${timestamp}.${rawBody}` with HMAC-SHA256
 * and includes both the timestamp and signature in the `Stripe-Signature`
 * header. Verification:
 *   1. Parse `t` and `v1=` from the header.
 *   2. Compute HMAC-SHA256(`${t}.${body}`, secret).
 *   3. Compare in constant time against any v1 entry.
 *   4. Reject if `t` is further than `toleranceSeconds` from now, to thwart replay.
 *
 * @example
 * ```ts
 * verifyStripe(secret, request.headers.get('stripe-signature')!, rawBody)
 * ```
 */
export function verifyStripe(
  secret: string,
  signatureHeader: string,
  body: string | Buffer,
  options: VerifyWebhookOptions = {},
): true {
  return verifyTimestampedSignature(secret, signatureHeader, body, options, { name: 'Stripe webhook', header: 'Stripe-Signature' })
}

/**
 * Verify a webhook signed by {@link signWebhook} (or any sender using the same
 * `t=<unix>,v1=<hex>` scheme over `${t}.${body}`).
 *
 * @example
 * ```ts
 * verifySignedWebhook(secret, request.headers.get('x-signature')!, rawBody)
 * ```
 */
export function verifySignedWebhook(
  secret: string,
  signatureHeader: string,
  body: string | Buffer,
  options: VerifyWebhookOptions = {},
): true {
  return verifyTimestampedSignature(secret, signatureHeader, body, options, { name: 'Webhook', header: 'Signature' })
}

/**
 * The signature a sender attaches to an outgoing webhook.
 */
export interface SignedWebhook {
  /** Unix seconds the signature was made at (the `t` part). */
  timestamp: number
  /** Hex HMAC-SHA256 of `${timestamp}.${body}`, one per secret, in order. */
  signatures: string[]
  /** The header value: `t=<timestamp>,v1=<hex>[,v1=<hex>...]`. */
  header: string
}

/**
 * Sign an outgoing webhook body, for the receiver to check with
 * {@link verifySignedWebhook} (or {@link verifyStripe}, which accepts the
 * same scheme).
 *
 * The signed payload is `${timestamp}.${body}`, so a captured request cannot
 * be replayed later with a fresh timestamp. Pass several secrets while
 * rotating one: the header carries a `v1` entry for each, and a receiver that
 * knows either secret accepts it.
 *
 * Sign the exact string you send: re-serializing the JSON on either side
 * breaks the signature.
 *
 * @example
 * ```ts
 * const body = JSON.stringify(event)
 * const { header } = signWebhook(endpoint.secret, body)
 * await fetch(endpoint.url, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Signature': header } })
 * ```
 */
export function signWebhook(
  secret: string | string[],
  body: string | Buffer,
  options: { timestamp?: number } = {},
): SignedWebhook {
  const secrets = (Array.isArray(secret) ? secret : [secret]).filter(value => typeof value === 'string' && value.length > 0)
  if (!secrets.length)
    throw new InvalidWebhookSignature('Webhook signing secret is empty', 'missing')
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000)
  if (!Number.isInteger(timestamp) || timestamp < 0)
    throw new InvalidWebhookSignature('Webhook timestamp must be whole unix seconds', 'malformed')
  const signedPayload = typeof body === 'string'
    ? `${timestamp}.${body}`
    : Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), body])
  const signatures = secrets.map(value => hmac(value, signedPayload, 'sha256').toString('hex'))
  return { timestamp, signatures, header: [`t=${timestamp}`, ...signatures.map(sig => `v1=${sig}`)].join(',') }
}

/**
 * A new random webhook signing secret: `prefix` + 32 random bytes, base64url.
 * Show it to its owner once; store it encrypted (the sender needs the
 * plaintext to sign), never hashed.
 */
export function generateWebhookSecret(prefix = 'whsec_'): string {
  return `${prefix}${randomBytes(32).toString('base64url')}`
}

/**
 * Verify a GitHub webhook signature.
 *
 * GitHub's `X-Hub-Signature-256` header is `sha256=<hex>` where the hex value
 * is HMAC-SHA256(rawBody, secret). No timestamp is included — replay
 * protection requires application-level idempotency keys (e.g. `X-GitHub-Delivery`).
 *
 * @example
 * ```ts
 * verifyGithub(secret, request.headers.get('x-hub-signature-256')!, rawBody)
 * ```
 */
export function verifyGithub(
  secret: string,
  signatureHeader: string,
  body: string | Buffer,
): true {
  if (!secret)
    throw new InvalidWebhookSignature('GitHub webhook secret is empty', 'missing')
  if (!signatureHeader)
    throw new InvalidWebhookSignature('X-Hub-Signature-256 header is missing', 'missing')

  // Header format: `sha256=<hex>` — strip the prefix.
  const prefix = 'sha256='
  if (!signatureHeader.startsWith(prefix))
    throw new InvalidWebhookSignature('X-Hub-Signature-256 has wrong algorithm prefix', 'malformed')

  const provided = hexToBuffer(signatureHeader.slice(prefix.length))
  const expected = hmac(secret, body, 'sha256')

  if (!bufferEquals(expected, provided))
    throw new InvalidWebhookSignature('GitHub webhook signature did not match', 'mismatch')

  return true
}

/**
 * Verify a generic HMAC signature where the header is just the hex digest.
 *
 * Useful for custom providers that don't bundle a timestamp or scheme prefix.
 * The signature header may optionally start with the algorithm name and `=`
 * (e.g. `sha256=abc...`) — that prefix is stripped if present.
 *
 * @example
 * ```ts
 * verifyHmac(secret, rawBody, request.headers.get('x-signature')!)
 * verifyHmac(secret, rawBody, sig, 'sha512')
 * ```
 */
export function verifyHmac(
  secret: string,
  body: string | Buffer,
  signatureHeader: string,
  algorithm: 'sha256' | 'sha512' | 'sha1' = 'sha256',
): true {
  if (!secret)
    throw new InvalidWebhookSignature('HMAC secret is empty', 'missing')
  if (!signatureHeader)
    throw new InvalidWebhookSignature('Signature header is missing', 'missing')

  // Tolerate an optional matching `algo=` prefix so callers can pass the raw header through,
  // while rejecting mismatched algorithm prefixes (e.g. `md5=...` when expecting `sha256`).
  const eq = signatureHeader.indexOf('=')
  let hex = signatureHeader
  if (eq !== -1 && /^[a-z0-9]+$/i.test(signatureHeader.slice(0, eq))) {
    const prefix = signatureHeader.slice(0, eq).toLowerCase()
    if (prefix !== algorithm.toLowerCase()) {
      throw new InvalidWebhookSignature(
        `HMAC algorithm prefix "${prefix}" does not match expected "${algorithm}"`,
        'malformed',
      )
    }
    hex = signatureHeader.slice(eq + 1)
  }

  const provided = hexToBuffer(hex)
  const expected = hmac(secret, body, algorithm)

  if (!bufferEquals(expected, provided))
    throw new InvalidWebhookSignature('HMAC signature did not match', 'mismatch')

  return true
}

/**
 * Verify a Shopify webhook signature (`X-Shopify-Hmac-Sha256`).
 *
 * Shopify computes a base64-encoded HMAC-SHA256 digest of the raw request
 * body using the webhook shared secret.
 */
export function verifyShopify(
  payload: string | Buffer,
  signatureHeader: string,
  secret: string,
): true {
  if (!secret)
    throw new InvalidWebhookSignature('Shopify webhook secret is empty', 'missing')
  if (!signatureHeader)
    throw new InvalidWebhookSignature('X-Shopify-Hmac-Sha256 header is missing', 'missing')

  const provided = base64ToBuffer(signatureHeader, 'X-Shopify-Hmac-Sha256')
  const expected = hmac(secret, payload, 'sha256')

  if (!bufferEquals(expected, provided))
    throw new InvalidWebhookSignature('Shopify webhook signature did not match', 'mismatch')

  return true
}

/**
 * Verify a Linear webhook signature (`Linear-Signature`).
 *
 * Linear computes a hex-encoded HMAC-SHA256 of the raw request body and
 * optionally embeds `webhookTimestamp` (epoch ms) in the JSON payload for
 * replay protection.
 */
export function verifyLinear(
  payload: string | Buffer,
  signatureHeader: string,
  secret: string,
  options: VerifyLinearOptions = {},
): true {
  if (!secret)
    throw new InvalidWebhookSignature('Linear webhook secret is empty', 'missing')
  if (!signatureHeader)
    throw new InvalidWebhookSignature('Linear-Signature header is missing', 'missing')

  const provided = hexToBuffer(signatureHeader.trim())
  const expected = hmac(secret, payload, 'sha256')

  if (!bufferEquals(expected, provided))
    throw new InvalidWebhookSignature('Linear webhook signature did not match', 'mismatch')

  // Replay guard: check explicit options.timestamp or payload's webhookTimestamp if present.
  let rawTimestamp: unknown = options.timestamp
  if (rawTimestamp === undefined) {
    try {
      const text = typeof payload === 'string' ? payload : payload.toString('utf8')
      const parsed = JSON.parse(text) as { webhookTimestamp?: unknown }
      if (parsed && typeof parsed === 'object' && parsed.webhookTimestamp !== undefined)
        rawTimestamp = parsed.webhookTimestamp
    }
    catch {
      // Non-JSON payloads simply skip automatic payload timestamp extraction.
    }
  }

  if (rawTimestamp !== undefined && rawTimestamp !== null && rawTimestamp !== '') {
    const numeric = typeof rawTimestamp === 'number'
      ? rawTimestamp
      : (/^\d+$/.test(String(rawTimestamp).trim()) ? Number(String(rawTimestamp).trim()) : Number.NaN)
    if (!Number.isFinite(numeric))
      throw new InvalidWebhookSignature('Linear webhook timestamp is malformed', 'malformed')

    // Linear sends `webhookTimestamp` in epoch milliseconds; accept seconds too if < 1e12.
    const timestampMs = numeric > 1e12 ? numeric : numeric * 1000
    const nowMs = options.now ?? Date.now()
    const toleranceMs = resolveToleranceSeconds(options.toleranceSeconds) * 1000

    if (Math.abs(nowMs - timestampMs) > toleranceMs)
      throw new InvalidWebhookSignature('Linear webhook timestamp is outside tolerance window', 'expired')
  }

  return true
}

/**
 * Verify a Slack webhook signature (`X-Slack-Signature` + `X-Slack-Request-Timestamp`).
 *
 * Slack signs `v0:${timestamp}:${rawBody}` with HMAC-SHA256 and formats the
 * header as `v0=<hex>`. Timestamps outside `toleranceSeconds` (default 300s)
 * are rejected to prevent replay attacks.
 */
export function verifySlack(
  payload: string | Buffer,
  signatureHeader: string,
  timestampHeader: string | number,
  secret: string,
  options: VerifyWebhookOptions = {},
): true {
  if (!secret)
    throw new InvalidWebhookSignature('Slack signing secret is empty', 'missing')
  if (!signatureHeader)
    throw new InvalidWebhookSignature('X-Slack-Signature header is missing', 'missing')
  if (timestampHeader === undefined || timestampHeader === null || String(timestampHeader).trim() === '')
    throw new InvalidWebhookSignature('X-Slack-Request-Timestamp header is missing', 'missing')

  const tsStr = String(timestampHeader).trim()
  if (!/^\d+$/.test(tsStr))
    throw new InvalidWebhookSignature('X-Slack-Request-Timestamp header is malformed', 'malformed')

  const timestamp = Number.parseInt(tsStr, 10)
  const tolerance = resolveToleranceSeconds(options.toleranceSeconds)
  const nowSec = Math.floor((options.now ?? Date.now()) / 1000)

  if (Math.abs(nowSec - timestamp) > tolerance)
    throw new InvalidWebhookSignature('Slack webhook timestamp is outside tolerance window', 'expired')

  const prefix = 'v0='
  if (!signatureHeader.startsWith(prefix))
    throw new InvalidWebhookSignature('X-Slack-Signature header is malformed', 'malformed')

  const provided = hexToBuffer(signatureHeader.slice(prefix.length))
  const basestring = typeof payload === 'string'
    ? `v0:${tsStr}:${payload}`
    : Buffer.concat([Buffer.from(`v0:${tsStr}:`, 'utf8'), payload])
  const expected = hmac(secret, basestring, 'sha256')

  if (!bufferEquals(expected, provided))
    throw new InvalidWebhookSignature('Slack webhook signature did not match', 'mismatch')

  return true
}

/**
 * Verify a Standard Webhooks / Svix signature.
 *
 * Follows the Standard Webhooks specification:
 *   1. Strip optional `whsec_` prefix and base64-decode the signing secret.
 *   2. Reject timestamps outside `toleranceSeconds` (default 300s).
 *   3. Compute HMAC-SHA256(`${id}.${timestamp}.${rawBody}`, decodedKey).
 *   4. Compare in constant time against every `v1,<base64>` entry in the
 *      space-delimited signature header.
 */
export function verifySvix(
  payload: string | Buffer,
  headers: SvixWebhookHeaders,
  secret: string,
  options: VerifyWebhookOptions = {},
): true {
  if (!secret)
    throw new InvalidWebhookSignature('Svix webhook secret is empty', 'missing')
  if (!headers?.id)
    throw new InvalidWebhookSignature('Svix/Standard-Webhooks id header is missing', 'missing')
  if (headers.timestamp === undefined || headers.timestamp === null || String(headers.timestamp).trim() === '')
    throw new InvalidWebhookSignature('Svix/Standard-Webhooks timestamp header is missing', 'missing')
  if (!headers?.signature)
    throw new InvalidWebhookSignature('Svix/Standard-Webhooks signature header is missing', 'missing')

  const tsStr = String(headers.timestamp).trim()
  if (!/^\d+$/.test(tsStr))
    throw new InvalidWebhookSignature('Svix/Standard-Webhooks timestamp header is malformed', 'malformed')

  const timestamp = Number.parseInt(tsStr, 10)
  const tolerance = resolveToleranceSeconds(options.toleranceSeconds)
  const nowSec = Math.floor((options.now ?? Date.now()) / 1000)

  if (Math.abs(nowSec - timestamp) > tolerance)
    throw new InvalidWebhookSignature('Svix webhook timestamp is outside tolerance window', 'expired')

  const rawKey = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret
  const keyBytes = base64ToBuffer(rawKey, 'Svix webhook secret')

  const signedPayload = typeof payload === 'string'
    ? `${headers.id}.${tsStr}.${payload}`
    : Buffer.concat([Buffer.from(`${headers.id}.${tsStr}.`, 'utf8'), payload])
  const expected = hmacWithKey(keyBytes, signedPayload, 'sha256')

  const entries = headers.signature.trim().split(/\s+/).filter(Boolean)
  const v1Candidates: string[] = []
  for (const entry of entries) {
    const commaIdx = entry.indexOf(',')
    if (commaIdx === -1)
      continue
    const version = entry.slice(0, commaIdx)
    const sig = entry.slice(commaIdx + 1)
    if (version === 'v1' && sig.length > 0)
      v1Candidates.push(sig)
  }

  if (v1Candidates.length === 0)
    throw new InvalidWebhookSignature('Svix signature header is malformed', 'malformed')

  for (const candidateB64 of v1Candidates) {
    let candidate: Buffer
    try {
      candidate = base64ToBuffer(candidateB64, 'Svix signature')
    }
    catch {
      continue
    }
    if (bufferEquals(expected, candidate))
      return true
  }

  throw new InvalidWebhookSignature('Svix webhook signature did not match', 'mismatch')
}

/**
 * Verify a webhook signature against the named provider.
 *
 * Dispatches to provider-specific helpers — see {@link verifyStripe},
 * {@link verifyGithub}, and {@link verifyHmac}. Throws
 * {@link InvalidWebhookSignature} on any failure (malformed header, expired
 * timestamp, mismatched HMAC, or missing input).
 *
 * @param provider  'stripe' | 'github' | 'generic' | 'signed' ({@link signWebhook}'s scheme)
 * @param secret    Provider's signing secret (`whsec_...` for Stripe, etc.)
 * @param signature Raw header value as received from the request
 * @param body      Raw request body — must be the bytes-on-the-wire, not parsed JSON
 * @param options   See {@link VerifyWebhookOptions}
 *
 * @example
 * ```ts
 * import { verifyWebhook, InvalidWebhookSignature } from '@stacksjs/security'
 *
 * try {
 *   verifyWebhook('stripe', secret, req.headers.get('stripe-signature')!, rawBody)
 * }
 * catch (e) {
 *   if (e instanceof InvalidWebhookSignature)
 *     return new Response('Invalid signature', { status: 400 })
 *   throw e
 * }
 * ```
 */
export function verifyWebhook(
  provider: WebhookProvider,
  secret: string,
  signature: string,
  body: string | Buffer,
  options: VerifyWebhookOptions = {},
): true {
  switch (provider) {
    case 'stripe':
      return verifyStripe(secret, signature, body, options)
    case 'github':
      return verifyGithub(secret, signature, body)
    case 'generic':
      return verifyHmac(secret, body, signature, options.algorithm ?? 'sha256')
    case 'signed':
      return verifySignedWebhook(secret, signature, body, options)
    case 'shopify':
      return verifyShopify(body, signature, secret)
    case 'linear':
      return verifyLinear(body, signature, secret, {
        timestamp: options.timestamp,
        toleranceSeconds: options.toleranceSeconds,
        now: options.now,
      })
    case 'slack':
      return verifySlack(body, signature, options.timestamp ?? '', secret, options)
    case 'svix':
    case 'standard-webhooks':
      return verifySvix(body, {
        id: options.id ?? '',
        timestamp: options.timestamp ?? '',
        signature,
      }, secret, options)
    default:
      // Exhaustiveness guard — surfacing an unknown provider as a typed error
      // rather than a TypeScript-only check makes the failure obvious at runtime.
      throw new InvalidWebhookSignature(`Unknown webhook provider: ${String(provider)}`, 'malformed')
  }
}
