import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import type { VerifyWebhookOptions, WebhookProvider } from './webhook'
import { InvalidWebhookSignature, verifyWebhook } from './webhook'

export interface WebhookRequest extends Request {
  _rawBody?: string
  _webhookDeliveryId?: string
  _webhookProvider?: WebhookProvider
}

export interface WebhookHeaderNames {
  /** Override header name carrying the signature. */
  signature?: string
  /** Override header name carrying the timestamp (Slack, Svix, Standard Webhooks). */
  timestamp?: string
  /** Override header name carrying the message/delivery ID. */
  deliveryId?: string
}

/**
 * Pluggable store for deduplicating inbound webhook deliveries.
 */
export interface WebhookIdempotencyStore {
  has: (deliveryId: string) => Promise<boolean> | boolean
  set: (deliveryId: string, ttlSeconds: number) => Promise<void> | void
  /**
   * Optional atomic claim operation: returns `true` if newly recorded,
   * `false` if already present and unexpired.
   */
  acquire?: (deliveryId: string, ttlSeconds: number) => Promise<boolean> | boolean
  /** Optional delete called if downstream processing throws so retries can proceed. */
  delete?: (deliveryId: string) => Promise<void> | void
}

export interface VerifiedWebhookContext<TRequest extends WebhookRequest = WebhookRequest> {
  request: TRequest
  rawBody: string
  deliveryId: string
  provider: WebhookProvider
}

export interface InboundWebhookMiddlewareOptions<TRequest extends WebhookRequest = WebhookRequest> {
  provider: WebhookProvider
  /** Signing secret, list of active secrets (rotation), or async resolver. */
  secret: string | string[] | (() => string | string[] | Promise<string | string[]>)
  /** Timestamp tolerance window in seconds (default 300). */
  toleranceSeconds?: number
  /** Algorithm override for `'generic'` provider. */
  algorithm?: VerifyWebhookOptions['algorithm']
  /**
   * Pluggable store for replay/duplicate delivery suppression.
   * Defaults to an in-memory store per middleware instance.
   * Pass `false` to explicitly disable idempotency deduplication.
   */
  idempotencyStore?: WebhookIdempotencyStore | false
  /** How long (seconds) delivery IDs are remembered. Defaults to 86400 (24h). */
  idempotencyTtlSeconds?: number
  /** Custom header name overrides. */
  headerNames?: WebhookHeaderNames
  /** Optional hook invoked after signature verification & deduplication pass. */
  onVerified?: (ctx: VerifiedWebhookContext<TRequest>) => Promise<void> | void
  /** Maximum allowed webhook payload size in bytes before verification (default 2 MiB). */
  maxBodyBytes?: number
  /** Override current clock (ms) for deterministic tests. */
  now?: () => number
}

export type InboundWebhookMiddleware<TRequest extends WebhookRequest = WebhookRequest> = (
  req: TRequest,
  next: () => Promise<Response> | Response,
) => Promise<Response>

const DEFAULT_IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60
const DEFAULT_MAX_WEBHOOK_BODY_BYTES = 2 * 1024 * 1024
const MAX_MEMORY_IDEMPOTENCY_ENTRIES = 50_000
const IDEMPOTENCY_SWEEP_COOLDOWN_MS = 5_000

class WebhookBodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`Webhook payload exceeds maximum allowed size of ${limit} bytes`)
    this.name = 'WebhookBodyTooLargeError'
  }
}

/**
 * Default in-memory {@link WebhookIdempotencyStore} with TTL expiration
 * and bounded size eviction.
 */
export class MemoryWebhookIdempotencyStore implements WebhookIdempotencyStore {
  private readonly seen = new Map<string, number>()
  private readonly clock: () => number
  private readonly maxEntries: number
  private lastSweepAt = Number.NEGATIVE_INFINITY

  constructor(options: { now?: () => number, maxEntries?: number } = {}) {
    this.clock = options.now ?? (() => Date.now())
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? MAX_MEMORY_IDEMPOTENCY_ENTRIES))
  }

  private prune(now: number): void {
    if (now - this.lastSweepAt >= IDEMPOTENCY_SWEEP_COOLDOWN_MS) {
      this.lastSweepAt = now

      for (const [key, expiresAt] of this.seen) {
        if (expiresAt <= now)
          this.seen.delete(key)
      }
    }

    if (this.seen.size < this.maxEntries)
      return

    const targetSize = Math.max(0, this.maxEntries - Math.max(1, Math.ceil(this.maxEntries * 0.05)))

    while (this.seen.size > targetSize) {
      const oldest = this.seen.keys().next().value
      if (oldest === undefined) break

      this.seen.delete(oldest)
    }
  }

  has(deliveryId: string): boolean {
    const expiresAt = this.seen.get(deliveryId)
    if (expiresAt === undefined)
      return false

    if (!Number.isFinite(expiresAt) || expiresAt <= this.clock()) {
      this.seen.delete(deliveryId)
      return false
    }

    return true
  }

  set(deliveryId: string, ttlSeconds: number): void {
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      this.seen.delete(deliveryId)
      return
    }

    const now = this.clock()
    if (!this.seen.has(deliveryId) && this.seen.size >= this.maxEntries)
      this.prune(now)
    this.seen.set(deliveryId, now + ttlSeconds * 1000)
  }

  acquire(deliveryId: string, ttlSeconds: number): boolean {
    if (this.has(deliveryId))
      return false

    this.set(deliveryId, ttlSeconds)
    return true
  }

  delete(deliveryId: string): void {
    this.seen.delete(deliveryId)
  }

  clear(): void {
    this.seen.clear()
  }

  get size(): number {
    return this.seen.size
  }
}

function getHeader(headers: Headers, names: string[]): string {
  for (const name of names) {
    const val = headers.get(name)
    if (val !== null && val !== '')
      return val
  }

  return ''
}

function readProviderHeaders(
  provider: WebhookProvider,
  headers: Headers,
  overrides?: WebhookHeaderNames,
): { signature: string, timestamp?: string, id?: string } {
  const sigHeader = overrides?.signature
  const tsHeader = overrides?.timestamp
  const idHeader = overrides?.deliveryId

  switch (provider) {
    case 'stripe':
      return {
        signature: getHeader(headers, sigHeader ? [sigHeader] : ['stripe-signature']),
      }
    case 'github':
      return {
        signature: getHeader(headers, sigHeader ? [sigHeader] : ['x-hub-signature-256']),
      }
    case 'shopify':
      return {
        signature: getHeader(headers, sigHeader ? [sigHeader] : ['x-shopify-hmac-sha256']),
      }
    case 'linear':
      return {
        signature: getHeader(headers, sigHeader ? [sigHeader] : ['linear-signature']),
        timestamp: tsHeader ? getHeader(headers, [tsHeader]) || undefined : undefined,
      }
    case 'slack':
      return {
        signature: getHeader(headers, sigHeader ? [sigHeader] : ['x-slack-signature']),
        timestamp: getHeader(headers, tsHeader ? [tsHeader] : ['x-slack-request-timestamp']),
      }
    case 'svix':
      return {
        signature: getHeader(headers, sigHeader ? [sigHeader] : ['svix-signature', 'webhook-signature']),
        timestamp: getHeader(headers, tsHeader ? [tsHeader] : ['svix-timestamp', 'webhook-timestamp']),
        id: getHeader(headers, idHeader ? [idHeader] : ['svix-id', 'webhook-id']),
      }
    case 'standard-webhooks':
      return {
        signature: getHeader(headers, sigHeader ? [sigHeader] : ['webhook-signature', 'svix-signature']),
        timestamp: getHeader(headers, tsHeader ? [tsHeader] : ['webhook-timestamp', 'svix-timestamp']),
        id: getHeader(headers, idHeader ? [idHeader] : ['webhook-id', 'svix-id']),
      }
    case 'signed':
    case 'generic':
    default:
      return {
        signature: getHeader(headers, sigHeader ? [sigHeader] : ['x-signature', 'x-webhook-signature']),
      }
  }
}

function extractSignedTimestamp(signatureHeader: string): string {
  for (const part of signatureHeader.split(',')) {
    const idx = part.indexOf('=')
    if (idx === -1)
      continue

    const key = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (key === 't' && /^\d+$/.test(value))
      return value
  }

  return ''
}

/**
 * Extract a stable, authenticated delivery identifier for webhook idempotency.
 *
 * Security invariant: the dedupe key is derived STRICTLY from material covered
 * by the provider's cryptographic signature so an attacker cannot bypass replay
 * suppression by mutating or injecting unsigned headers (e.g. `x-delivery-id`,
 * `x-shopify-webhook-id`, `x-github-delivery`, or cross-provider `svix-id`).
 */
export function extractWebhookDeliveryId(
  provider: WebhookProvider,
  headers: Headers,
  rawBody: string,
  overrideHeader?: string,
  verified?: { id?: string, timestamp?: string, signature?: string },
): string {
  // Svix & Standard Webhooks cryptographically bind `${id}.${timestamp}.${rawBody}`.
  // Use the EXACT header verified by `verifySvix()` (same header precedence).
  if (provider === 'svix' || provider === 'standard-webhooks') {
    const verifiedId = verified?.id || getHeader(
      headers,
      overrideHeader
        ? [overrideHeader]
        : provider === 'standard-webhooks'
          ? ['webhook-id', 'svix-id']
          : ['svix-id', 'webhook-id'],
    )
    if (verifiedId)
      return `${provider}:${verifiedId}`
  }

  // Stripe embeds per-event IDs (`evt_...`) in the signed JSON body.
  // Linear's `webhookId` is the static subscription ID (shared across all events!),
  // so use the per-delivery `Linear-Delivery` header or hash the signed payload.
  if (provider === 'stripe') {
    try {
      const parsed = JSON.parse(rawBody) as { id?: unknown }
      if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string' && parsed.id.length > 0)
        return `${provider}:${parsed.id}`
    }
    catch {
      // Fall through to deterministic SHA-256 hash of signed content.
    }

    const digest = createHash('sha256').update(`${provider}:${rawBody}`).digest('hex')
    return `${provider}:sha256:${digest}`
  }

  // Linear signs only rawBody (Linear-Delivery header is unsigned), so bind dedupe strictly to rawBody digest.
  if (provider === 'linear') {
    const digest = createHash('sha256').update(`${provider}:${rawBody}`).digest('hex')
    return `${provider}:sha256:${digest}`
  }

  // Slack signs `v0:${timestamp}:${rawBody}` — bind dedupe to signed timestamp + body.
  if (provider === 'slack') {
    const ts = verified?.timestamp || getHeader(headers, ['x-slack-request-timestamp'])
    const material = ts ? `${provider}:${ts}:${rawBody}` : `${provider}:${rawBody}`
    const digest = createHash('sha256').update(material).digest('hex')
    return `${provider}:sha256:${digest}`
  }

  // `signed` signs `${t}.${rawBody}` — bind dedupe to signed timestamp + body.
  if (provider === 'signed') {
    const sigHeader = verified?.signature || getHeader(headers, ['x-signature', 'x-webhook-signature'])
    const ts = extractSignedTimestamp(sigHeader)
    const material = ts ? `${provider}:${ts}:${rawBody}` : `${provider}:${rawBody}`
    const digest = createHash('sha256').update(material).digest('hex')
    return `${provider}:sha256:${digest}`
  }

  // GitHub, Shopify, generic: only `rawBody` is authenticated — never trust unsigned headers.
  const digest = createHash('sha256').update(`${provider}:${rawBody}`).digest('hex')
  return `${provider}:sha256:${digest}`
}

async function readStreamTextBounded(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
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
        // Trigger cancel without awaiting here: on a tee'd Request.clone() stream,
        // awaiting branch-1 cancel before branch-2 (req.body) is cancelled can deadlock.
        void reader.cancel().catch(() => {})
        throw new WebhookBodyTooLargeError(maxBytes)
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

  return new TextDecoder().decode(merged)
}

/**
 * Read the raw request body without consuming the stream for downstream handlers,
 * enforcing `maxBodyBytes` before signature verification to prevent OOM DoS.
 */
async function readRawBodySafely(req: WebhookRequest, maxBodyBytes: number): Promise<string> {
  if (typeof req._rawBody === 'string') {
    if (Buffer.byteLength(req._rawBody, 'utf8') > maxBodyBytes)
      throw new WebhookBodyTooLargeError(maxBodyBytes)

    return req._rawBody
  }

  const contentLength = req.headers?.get('content-length')

  if (contentLength !== null && contentLength !== undefined && /^\d+$/.test(contentLength.trim())) {
    if (Number(contentLength.trim()) > maxBodyBytes) {
      await req.body?.cancel().catch(() => {})
      throw new WebhookBodyTooLargeError(maxBodyBytes)
    }
  }

  let rawBody: string

  if (typeof req.clone === 'function') {
    const cloned = req.clone()

    try {
      rawBody = cloned.body
        ? await readStreamTextBounded(cloned.body, maxBodyBytes)
        : await cloned.text()
      if (Buffer.byteLength(rawBody, 'utf8') > maxBodyBytes)
        throw new WebhookBodyTooLargeError(maxBodyBytes)
    }
    catch (err) {
      if (err instanceof WebhookBodyTooLargeError) {
        // Cancel the original tee'd body branch so buffered chunks aren't leaked on 413
        await req.body?.cancel().catch(() => {})
      }

      throw err
    }
  }
  else {
    rawBody = req.body
      ? await readStreamTextBounded(req.body, maxBodyBytes)
      : await req.text()
    if (Buffer.byteLength(rawBody, 'utf8') > maxBodyBytes)
      throw new WebhookBodyTooLargeError(maxBodyBytes)
    // Preserve body readability for custom non-cloneable request objects.
    Object.defineProperty(req, 'text', {
      value: async () => rawBody,
      configurable: true,
    })
    Object.defineProperty(req, 'json', {
      value: async () => JSON.parse(rawBody),
      configurable: true,
    })
  }

  req._rawBody = rawBody
  return rawBody
}

async function resolveSecrets(
  secret: InboundWebhookMiddlewareOptions['secret'],
): Promise<string[]> {
  const resolved = typeof secret === 'function' ? await secret() : secret
  return (Array.isArray(resolved) ? resolved : [resolved]).filter(s => typeof s === 'string' && s.length > 0)
}

/**
 * Create a generic inbound webhook verification & deduplication middleware.
 *
 * - Reads raw request bytes via `req.clone().text()` and attaches `req._rawBody`
 *   so downstream JSON/body handlers remain completely unaffected.
 * - Verifies provider signature + replay window (returns `401` JSON on failure).
 * - Deduplicates repeat deliveries using a pluggable {@link WebhookIdempotencyStore}
 *   (returns `200 { duplicate: true }` on replays).
 */
export function createInboundWebhookMiddleware<TRequest extends WebhookRequest = WebhookRequest>(
  options: InboundWebhookMiddlewareOptions<TRequest>,
): InboundWebhookMiddleware<TRequest> {
  const store: WebhookIdempotencyStore | null = options.idempotencyStore === false
    ? null
    : (options.idempotencyStore ?? new MemoryWebhookIdempotencyStore({ now: options.now }))
  const ttlSeconds = options.idempotencyTtlSeconds ?? DEFAULT_IDEMPOTENCY_TTL_SECONDS

  if (
    options.maxBodyBytes !== undefined
    && (typeof options.maxBodyBytes !== 'number' || !Number.isFinite(options.maxBodyBytes) || options.maxBodyBytes <= 0)
  ) {
    throw new RangeError(`maxBodyBytes must be a positive finite number, got ${String(options.maxBodyBytes)}`)
  }

  const maxBodyBytes = Math.max(1, Math.floor(options.maxBodyBytes ?? DEFAULT_MAX_WEBHOOK_BODY_BYTES))

  return async (req: TRequest, next: () => Promise<Response> | Response): Promise<Response> => {
    let rawBody: string

    try {
      rawBody = await readRawBodySafely(req, maxBodyBytes)
    }
    catch (err) {
      if (err instanceof WebhookBodyTooLargeError) {
        return new Response(JSON.stringify({ error: err.message, code: 'payload_too_large' }), {
          status: 413,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      throw err
    }

    const secrets = await resolveSecrets(options.secret)
    const { signature, timestamp, id } = readProviderHeaders(options.provider, req.headers, options.headerNames)

    let lastError: InvalidWebhookSignature | null = null
    let verified = false

    if (secrets.length === 0) {
      lastError = new InvalidWebhookSignature('Webhook signing secret is empty', 'missing')
    }
    else {
      for (const secret of secrets) {
        try {
          verifyWebhook(options.provider, secret, signature, rawBody, {
            toleranceSeconds: options.toleranceSeconds,
            algorithm: options.algorithm,
            timestamp,
            id,
            now: options.now?.(),
          })
          verified = true
          break
        }
        catch (err) {
          if (err instanceof InvalidWebhookSignature) {
            lastError = err
            // Missing, malformed, or expired errors won't succeed with another secret.
            if (err.reason !== 'mismatch')
              break
          }
          else {
            throw err
          }
        }
      }
    }

    if (!verified) {
      return new Response(
        JSON.stringify({
          error: 'Invalid webhook signature',
          reason: lastError?.reason ?? 'mismatch',
        }),
        {
          status: 401,
          headers: { 'content-type': 'application/json' },
        },
      )
    }

    const deliveryId = extractWebhookDeliveryId(
      options.provider,
      req.headers,
      rawBody,
      options.headerNames?.deliveryId,
      { id, timestamp, signature },
    )
    req._webhookDeliveryId = deliveryId
    req._webhookProvider = options.provider

    if (store) {
      let acquired: boolean

      if (typeof store.acquire === 'function') {
        acquired = await store.acquire(deliveryId, ttlSeconds)
      }
      else {
        const alreadySeen = await store.has(deliveryId)

        if (alreadySeen) {
          acquired = false
        }
        else {
          await store.set(deliveryId, ttlSeconds)
          acquired = true
        }
      }

      if (!acquired) {
        return new Response(
          JSON.stringify({ duplicate: true, deliveryId }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        )
      }
    }

    try {
      await options.onVerified?.({
        request: req,
        rawBody,
        deliveryId,
        provider: options.provider,
      })

      const res = await next()

      if (res.status >= 500 && store?.delete) {
        try {
          await store.delete(deliveryId)
        }
        catch {
          // Best-effort cleanup so provider retries after 5xx are not suppressed.
        }
      }

      return res
    }
    catch (err) {
      // Allow provider retries if downstream processing threw an unexpected error.
      if (store?.delete) {
        try {
          await store.delete(deliveryId)
        }
        catch {
          // Best-effort cleanup only.
        }
      }

      throw err
    }
  }
}
