import type { CloseConversationInput, ConversationPage, ConversationSummary, CustomerSession, MessagePage, MessageQuery, ReplyInput, SupportClient, SupportClientOptions, SupportErrorCode, SupportMessage } from './types'

export type * from './types'

const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024
const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

/** A safe error: provider bodies and credentials never become error messages. */
export class SupportError extends Error {
  constructor(
    public readonly code: SupportErrorCode,
    public readonly status: number = 0,
    public readonly source: 'local' | 'upstream' = 'local',
  ) {
    super(`HQ.support request failed (${code}).`)
    this.name = 'SupportError'
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmpty(value: unknown, max = 255): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max
}

function validate(value: unknown, max = 255): asserts value is string {
  if (!nonEmpty(value, max))
    throw new SupportError('validation')
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.')
  if (parts.length !== 4)
    return null
  const out: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part))
      return null
    const n = Number(part)
    if (n < 0 || n > 255)
      return null
    out.push(n)
  }
  return out as [number, number, number, number]
}

function isBlockedPrivateIpv4(octets: [number, number, number, number], allowLoopbackExact: boolean): boolean {
  const [a, b, c, d] = octets
  if (allowLoopbackExact && a === 127 && b === 0 && c === 0 && d === 1)
    return false
  if (a === 0 || a === 10 || a === 127)
    return true
  if (a === 169 && b === 254)
    return true
  if (a === 172 && b >= 16 && b <= 31)
    return true
  if (a === 192 && b === 168)
    return true
  if (a === 100 && b >= 64 && b <= 127)
    return true
  if (a >= 224)
    return true
  return false
}

function isBlockedSsrfHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  const unwrapped = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower

  // Local dev loopbacks are explicitly allowed (checked by protocol rule too).
  if (unwrapped === 'localhost' || unwrapped === '127.0.0.1' || unwrapped === '::1')
    return false

  // Cloud metadata & internal-only DNS suffixes (strip trailing FQDN dots)
  const fqdnStripped = unwrapped.replace(/\.+$/, '')
  if (
    fqdnStripped === 'metadata.google.internal'
    || fqdnStripped === 'metadata.goog'
    || fqdnStripped.endsWith('.internal')
    || fqdnStripped.endsWith('.local')
  ) {
    return true
  }

  // IPv4 literal check
  const ipv4 = parseIpv4Octets(unwrapped)
  if (ipv4)
    return isBlockedPrivateIpv4(ipv4, true)

  // IPv6 literal checks (link-local fe80::/10, ULA fc00::/7, multicast ff00::/8, unspecified, IPv4-mapped)
  if (unwrapped.includes(':')) {
    if (unwrapped === '::' || unwrapped === '0:0:0:0:0:0:0:0')
      return true
    if (/^fe[89ab][0-9a-f]:/.test(unwrapped))
      return true
    if (/^f[cd][0-9a-f]{2}:/.test(unwrapped))
      return true
    if (/^ff[0-9a-f]{2}:/.test(unwrapped))
      return true
    const mappedMatch = unwrapped.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/)
    if (mappedMatch) {
      const mapped = parseIpv4Octets(mappedMatch[1]!)
      return mapped ? isBlockedPrivateIpv4(mapped, false) : true
    }
    const mappedHex = unwrapped.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (mappedHex) {
      const hi = Number.parseInt(mappedHex[1]!, 16)
      const lo = Number.parseInt(mappedHex[2]!, 16)
      return isBlockedPrivateIpv4([(hi >> 8) & 0xFF, hi & 0xFF, (lo >> 8) & 0xFF, lo & 0xFF], false)
    }
  }

  return false
}

function serviceUrl(input: string, allowPrivateHosts = false): string {
  let url: URL
  try { url = new URL(input) }
  catch { throw new SupportError('configuration') }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(local && url.protocol === 'http:')))
    throw new SupportError('configuration')
  if (!allowPrivateHosts && isBlockedSsrfHost(url.hostname))
    throw new SupportError('configuration')
  return url.toString().replace(/\/$/, '')
}

function summary(value: unknown): value is ConversationSummary {
  return record(value) && nonEmpty(value.id) && typeof value.subject === 'string'
    && nonEmpty(value.status) && nonEmpty(value.customer_id) && nonEmpty(value.updated_at)
    && Number.isSafeInteger(value.unread_count) && (value.unread_count as number) >= 0
}

function session(value: unknown): value is CustomerSession {
  return record(value) && nonEmpty(value.token, 16384) && nonEmpty(value.expiresAt)
    && Number.isFinite(Date.parse(value.expiresAt)) && record(value.contact) && nonEmpty(value.contact.id)
}

function message(value: unknown): value is SupportMessage {
  return record(value) && nonEmpty(value.id) && nonEmpty(value.conversation_id) && typeof value.body === 'string'
    && (value.visibility === 'public' || value.visibility === 'internal') && nonEmpty(value.created_at)
}

function page(value: unknown): value is ConversationPage {
  return record(value) && Array.isArray(value.conversations) && value.conversations.every(summary)
    && (value.nextCursor === null || typeof value.nextCursor === 'string')
}

function messagePage(value: unknown): value is MessagePage {
  return record(value) && Array.isArray(value.messages) && value.messages.every(message)
    && (value.nextCursor === null || typeof value.nextCursor === 'string')
}

function statusCode(status: number): SupportErrorCode {
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 409) return 'conflict'
  if (status === 429 || status === 402) return 'quota_exceeded'
  if (status === 400 || status === 422) return 'validation'
  return 'unavailable'
}

async function readBoundedJson(response: Response, maxBytes: number, signal: AbortSignal): Promise<unknown> {
  const declaredLength = response.headers?.get('content-length')
  if (declaredLength !== null && declaredLength !== undefined) {
    const parsedLength = Number(declaredLength)
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await response.body?.cancel().catch(() => {})
      throw new SupportError('bad_response', response.status, 'upstream')
    }
  }

  let rawText: string
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done)
          break
        if (!value || value.byteLength === 0)
          continue
        totalBytes += value.byteLength
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new SupportError('bad_response', response.status, 'upstream')
        }
        chunks.push(value)
      }
    }
    catch (error) {
      if (error instanceof SupportError)
        throw error
      if (signal.aborted)
        throw new SupportError('timeout', 0, 'upstream')
      throw new SupportError('bad_response', response.status, 'upstream')
    }
    finally {
      reader.releaseLock()
    }
    const merged = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    rawText = textDecoder.decode(merged)
  }
  else {
    try {
      rawText = await response.text()
    }
    catch {
      if (signal.aborted)
        throw new SupportError('timeout', 0, 'upstream')
      throw new SupportError('bad_response', response.status, 'upstream')
    }
    if (textEncoder.encode(rawText).byteLength > maxBytes)
      throw new SupportError('bad_response', response.status, 'upstream')
  }

  try {
    return JSON.parse(rawText)
  }
  catch {
    throw new SupportError('bad_response', response.status, 'upstream')
  }
}

/** No automatic write retries: a timed-out request may already have committed. */
export function createSupportClient(options: SupportClientOptions): SupportClient {
  if (!nonEmpty(options.key, 4096) || !nonEmpty(options.project) || (options.readKey !== undefined && !nonEmpty(options.readKey, 4096)))
    throw new SupportError('configuration')
  const base = `${serviceUrl(options.url ?? 'https://hq.support', options.allowPrivateHosts)}/api/v1/projects/${encodeURIComponent(options.project)}`
  const fetcher = options.fetch ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 10000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120000)
    throw new SupportError('configuration')
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0)
    throw new SupportError('configuration')

  async function request<T>(path: string, check: (value: unknown) => value is T, input?: unknown, retryKey?: string, read = false): Promise<T> {
    const headers = new Headers({ Accept: 'application/json', Authorization: `Bearer ${read ? options.readKey ?? options.key : options.key}` })
    if (input !== undefined) headers.set('Content-Type', 'application/json')
    if (retryKey) headers.set('Idempotency-Key', retryKey)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetcher(`${base}${path}`, {
        method: input === undefined ? 'GET' : 'POST', headers, signal: controller.signal,
        body: input === undefined ? undefined : JSON.stringify(input), redirect: 'error',
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new SupportError(statusCode(response.status), response.status, 'upstream')
      }
      const value = await readBoundedJson(response, maxResponseBytes, controller.signal)
      if (!check(value)) throw new SupportError('bad_response', response.status, 'upstream')
      return value
    }
    catch (error) {
      if (error instanceof SupportError) throw error
      throw new SupportError(controller.signal.aborted ? 'timeout' : 'network', 0, 'upstream')
    }
    finally { clearTimeout(timer) }
  }

  function sendMessage(id: string, input: ReplyInput): Promise<{ message: SupportMessage }> {
    validate(id)
    validate(input.body, 20000)
    validate(input.idempotencyKey, 200)
    if (!['public', 'internal'].includes(input.visibility)) throw new SupportError('validation')
    return request(`/conversations/${encodeURIComponent(id)}/messages`, (value): value is { message: SupportMessage } => record(value) && message(value.message), input, input.idempotencyKey)
  }

  return {
    createSession(identity) {
      validate(identity.externalId)
      return request('/sessions', session, identity)
    },
    track(event) {
      validate(event.externalId)
      validate(event.event, 200)
      validate(event.idempotencyKey, 200)
      return request('/events', (value): value is { id: string, accepted: true } => record(value) && nonEmpty(value.id) && value.accepted === true, event, event.idempotencyKey)
    },
    conversations: {
      create(input) {
        validate(input.externalId)
        validate(input.subject, 200)
        validate(input.body, 20000)
        validate(input.idempotencyKey, 200)
        return request('/conversations', (value): value is { conversation: ConversationSummary } => record(value) && summary(value.conversation), input, input.idempotencyKey)
      },
      get(id) {
        validate(id)
        return request(`/conversations/${encodeURIComponent(id)}`, (value): value is { conversation: ConversationSummary } => record(value) && summary(value.conversation), undefined, undefined, true)
      },
      reply: sendMessage,
      sendMessage,
      listMessages(id: string, query: MessageQuery = {}) {
        validate(id)
        const params = new URLSearchParams()
        if (query.cursor !== undefined) { validate(query.cursor, 2048); params.set('cursor', query.cursor) }
        if (query.limit !== undefined) {
          if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > 100) throw new SupportError('validation')
          params.set('limit', String(query.limit))
        }
        return request(`/conversations/${encodeURIComponent(id)}/messages${params.size ? `?${params}` : ''}`, messagePage, undefined, undefined, true)
      },
      close(id: string, input: CloseConversationInput) {
        validate(id)
        validate(input.idempotencyKey, 200)
        if (input.reason !== undefined) validate(input.reason, 500)
        const body = input.reason !== undefined ? { reason: input.reason } : {}
        return request(`/conversations/${encodeURIComponent(id)}/close`, (value): value is { conversation: ConversationSummary } => record(value) && summary(value.conversation), body, input.idempotencyKey)
      },
      list(query = {}) {
        const params = new URLSearchParams()
        if (query.cursor !== undefined) { validate(query.cursor, 2048); params.set('cursor', query.cursor) }
        if (query.status !== undefined) { validate(query.status); params.set('status', query.status) }
        if (query.limit !== undefined) {
          if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > 100) throw new SupportError('validation')
          params.set('limit', String(query.limit))
        }
        return request(`/conversations${params.size ? `?${params}` : ''}`, page, undefined, undefined, true)
      },
    },
  }
}

export interface VerifyWebhookSignatureOptions {
  /** Raw UTF-8 request body string or bytes (never re-serialized JSON). */
  payload: string | Uint8Array
  /**
   * Signature header value (`t=<unix_seconds>,v1=<hex_hmac>` or raw `sha256=<hex>` / `<hex>`).
   * Multiple `v1=` values in one header are supported for secret rotation.
   */
  signature: string
  /** Shared webhook signing secret. */
  secret: string
  /** Optional separate timestamp header (unix seconds) when not embedded in `signature`. */
  timestamp?: string | number
  /** Maximum allowed replay age / clock skew in seconds. Defaults to 300. Set 0 to skip age validation. */
  toleranceSeconds?: number
  /** Reference clock in epoch ms (defaults to `Date.now()`). */
  nowMs?: number
}

async function hmacSha256Hex(secret: string, messageText: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, textEncoder.encode(messageText)))
  return [...mac].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0)
    return false
  let diff = 0
  for (let i = 0; i < a.length; i++)
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/** Sign a webhook payload as `t=<unix_seconds>,v1=<hmac_sha256_hex>`. */
export async function signSupportWebhookPayload(
  payload: string | Uint8Array,
  secret: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  if (!secret || !Number.isSafeInteger(timestampSeconds) || timestampSeconds < 0)
    throw new SupportError('validation')
  const raw = typeof payload === 'string' ? payload : textDecoder.decode(payload)
  const digest = await hmacSha256Hex(secret, `${timestampSeconds}.${raw}`)
  return `t=${timestampSeconds},v1=${digest}`
}

/**
 * Verify an HQ.support webhook HMAC-SHA256 signature in constant time with
 * timestamp replay protection.
 */
export async function verifySupportWebhookSignature(options: VerifyWebhookSignatureOptions): Promise<boolean> {
  const { payload, signature, secret, toleranceSeconds = DEFAULT_WEBHOOK_TOLERANCE_SECONDS } = options
  if (!secret || typeof signature !== 'string' || !signature.trim())
    return false
  if (typeof toleranceSeconds !== 'number' || !Number.isFinite(toleranceSeconds) || toleranceSeconds < 0)
    return false

  const raw = typeof payload === 'string' ? payload : textDecoder.decode(payload)
  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000)

  let timestampSec: number | null = null
  const candidates: string[] = []

  if (signature.includes('v1=')) {
    for (const part of signature.split(',')) {
      const trimmed = part.trim()
      const eq = trimmed.indexOf('=')
      if (eq <= 0) continue
      const k = trimmed.slice(0, eq).trim()
      const v = trimmed.slice(eq + 1).trim()
      if (k === 't' && /^\d+$/.test(v)) {
        const parsedTs = Number(v)
        if (Number.isSafeInteger(parsedTs))
          timestampSec = parsedTs
      }
      else if (k === 'v1' && /^[0-9a-f]{64}$/i.test(v)) {
        candidates.push(v.toLowerCase())
      }
    }
  }
  else {
    const cleaned = signature.trim().replace(/^sha256=/i, '').toLowerCase()
    if (/^[0-9a-f]{64}$/.test(cleaned))
      candidates.push(cleaned)
  }

  if (timestampSec === null && options.timestamp !== undefined) {
    const ts = typeof options.timestamp === 'number' ? options.timestamp : Number(options.timestamp)
    if (Number.isSafeInteger(ts) && ts >= 0)
      timestampSec = ts
  }

  if (candidates.length === 0)
    return false

  if (toleranceSeconds > 0) {
    if (timestampSec === null)
      return false
    if (Math.abs(nowSec - timestampSec) > toleranceSeconds)
      return false
  }

  const signedContent = timestampSec !== null ? `${timestampSec}.${raw}` : raw
  const expected = await hmacSha256Hex(secret, signedContent)
  for (const candidate of candidates) {
    if (constantTimeHexEqual(candidate, expected))
      return true
  }
  return false
}

export interface AuthenticatedSupportRequest {
  user: () => Promise<{ id: number | string, email?: unknown, name?: unknown } | null | undefined>
}

/** Identity is read from the authenticated server request, never a submitted user ID. */
export async function createAuthenticatedSupportSession(client: Pick<SupportClient, 'createSession'>, request: AuthenticatedSupportRequest, options: {
  expose?: readonly ('email' | 'name')[]
  /** Resolve a tenant from authorized server context, not an unchecked request parameter. */
  resolveTenant?: (request: AuthenticatedSupportRequest) => string | number | Promise<string | number>
} = {}): Promise<CustomerSession> {
  const user = await request.user()
  if (!user || !['string', 'number'].includes(typeof user.id) || (typeof user.id === 'number' && !Number.isSafeInteger(user.id)) || !String(user.id).trim()) throw new SupportError('unauthorized', 401)
  const encodedUserId = encodeURIComponent(String(user.id))
  let externalId = `user:${encodedUserId}`
  if (options.resolveTenant) {
    const tenant = await options.resolveTenant(request)
    if (!['string', 'number'].includes(typeof tenant) || (typeof tenant === 'number' && !Number.isSafeInteger(tenant)) || !String(tenant).trim()) throw new SupportError('forbidden', 403)
    externalId = `tenant:${encodeURIComponent(String(tenant))}:user:${encodedUserId}`
  }
  const identity = { externalId, ...(options.expose?.includes('email') && typeof user.email === 'string' ? { email: user.email } : {}), ...(options.expose?.includes('name') && typeof user.name === 'string' ? { name: user.name } : {}) }
  return await client.createSession(identity)
}
