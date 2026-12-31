import type { CloseConversationInput, ConversationPage, ConversationSummary, CustomerSession, MessagePage, MessageQuery, ReplyInput, SupportClient, SupportClientOptions, SupportConversationResponse, SupportErrorCode, SupportErrorSource, SupportExposedField, SupportMessage, SupportMessageResponse, SupportTrackResult } from './types'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export type * from './types'

const NATIVE_FETCH = globalThis.fetch

const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024
const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

/** A safe error: provider bodies and credentials never become error messages. */
export class SupportError extends Error {
  constructor(
    public readonly code: SupportErrorCode,
    public readonly status: number = 0,
    public readonly source: SupportErrorSource = 'local',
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

function isBlockedPrivateIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets
  if (a === 0 || a === 10 || a === 127)
    return true
  if (a === 169 && b === 254)
    return true
  if (a === 172 && b >= 16 && b <= 31)
    return true
  if (a === 192 && b === 0 && (c === 0 || c === 2))
    return true
  if (a === 192 && b === 88 && c === 99)
    return true
  if (a === 192 && b === 168)
    return true
  if (a === 198 && (b === 18 || b === 19))
    return true
  if (a === 198 && b === 51 && c === 100)
    return true
  if (a === 203 && b === 0 && c === 113)
    return true
  if (a === 100 && b >= 64 && b <= 127)
    return true
  if (a >= 224)
    return true

  return false
}

function parseIpv6Groups(address: string): number[] | null {
  let text = address.toLowerCase()
  const zone = text.indexOf('%')
  if (zone !== -1)
    text = text.slice(0, zone)
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/)

  if (dotted) {
    const v4 = parseIpv4Octets(dotted[2]!)
    if (!v4)
      return null

    text = `${dotted[1]}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`
  }

  const halves = text.split('::')
  if (halves.length > 2)
    return null

  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if ((halves.length === 1 && missing !== 0) || missing < 0)
    return null

  const groups = [...head, ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => '0'), ...tail]
  if (groups.length !== 8 || groups.some(group => !/^[0-9a-f]{1,4}$/.test(group)))
    return null

  return groups.map(group => Number.parseInt(group, 16))
}

function isBlockedPrivateIpv6(address: string): boolean {
  const g = parseIpv6Groups(address)
  if (!g)
    return true

  const embeddedV4: [number, number, number, number] = [
    (g[6]! >> 8) & 0xFF,
    g[6]! & 0xFF,
    (g[7]! >> 8) & 0xFF,
    g[7]! & 0xFF,
  ]
  // ::/96 — unspecified (::), loopback (::1), and deprecated IPv4-compatible (::127.0.0.1)
  if (g.slice(0, 6).every(n => n === 0))
    return true
  // IPv4-mapped ::ffff:0:0/96
  if (g.slice(0, 5).every(n => n === 0) && g[5] === 0xFFFF)
    return isBlockedPrivateIpv4(embeddedV4)
  // IPv4-translated SIIT ::ffff:0:0:0/96 (RFC 2765)
  if (g.slice(0, 4).every(n => n === 0) && g[4] === 0xFFFF && g[5] === 0)
    return true
  // Local-use NAT64 64:ff9b:1::/48 (RFC 8215)
  if (g[0] === 0x64 && g[1] === 0xFF9B && g[2] === 0x0001)
    return true
  // Well-known NAT64 64:ff9b::/96 (RFC 6052)
  if (g[0] === 0x64 && g[1] === 0xFF9B && g.slice(2, 6).every(n => n === 0))
    return isBlockedPrivateIpv4(embeddedV4)
  // 6to4 2002::/16
  if (g[0] === 0x2002)
    return isBlockedPrivateIpv4([(g[1]! >> 8) & 0xFF, g[1]! & 0xFF, (g[2]! >> 8) & 0xFF, g[2]! & 0xFF])

  return (g[0]! & 0xFE00) === 0xFC00 // ULA fc00::/7
    || (g[0]! & 0xFFC0) === 0xFE80 // link-local fe80::/10
    || (g[0]! & 0xFFC0) === 0xFEC0 // deprecated site-local fec0::/10
    || (g[0]! & 0xFF00) === 0xFF00 // multicast ff00::/8
    || (g[0] === 0x2001 && g[1] === 0x0DB8) // documentation 2001:db8::/32
    || (g[0] === 0x2001 && g[1] === 0x0002) // benchmarking (RFC 5180)
    || (g[0] === 0x2001 && g[1]! < 0x0200) // Teredo 2001::/32 & IETF protocol assignments
    || g[0] === 0x0100 // discard-only 0100::/64
}

function isBlockedIpAddress(ip: string): boolean {
  const unwrapped = ip.trim().replace(/^\[|\]$/g, '')
  const family = isIP(unwrapped.split('%')[0]!)

  if (family === 4) {
    const octets = parseIpv4Octets(unwrapped)
    return octets ? isBlockedPrivateIpv4(octets) : true
  }

  if (family === 6)
    return isBlockedPrivateIpv6(unwrapped)

  return true
}

function isBlockedSsrfHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  const unwrapped = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower

  // Cloud metadata & internal-only DNS suffixes (strip trailing FQDN dots)
  const fqdnStripped = unwrapped.replace(/\.+$/, '')

  if (
    !fqdnStripped
    || fqdnStripped === 'localhost'
    || fqdnStripped.endsWith('.localhost')
    || fqdnStripped === 'metadata.google.internal'
    || fqdnStripped === 'metadata.goog'
    || fqdnStripped.endsWith('.internal')
    || fqdnStripped.endsWith('.local')
    || fqdnStripped.endsWith('.localdomain')
    || fqdnStripped.endsWith('.arpa')
  ) {
    return true
  }

  // IPv4 literal check
  const ipv4 = parseIpv4Octets(unwrapped)
  if (ipv4)
    return isBlockedPrivateIpv4(ipv4)

  // IPv6 literal checks (link-local, ULA, multicast, unspecified, loopback, IPv4-mapped/compat, SIIT, NAT64, 6to4, Teredo)
  if (unwrapped.includes(':'))
    return isBlockedPrivateIpv6(unwrapped)

  if (!fqdnStripped.includes('.'))
    return true

  return false
}

function serviceUrl(input: string, allowPrivateHosts = false): string {
  let url: URL
  try { url = new URL(input) }
  catch { throw new SupportError('configuration') }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase())
  const allowHttpLoopback = allowPrivateHosts && local && url.protocol === 'http:'
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !allowHttpLoopback))
    throw new SupportError('configuration')
  if (!allowPrivateHosts && isBlockedSsrfHost(url.hostname))
    throw new SupportError('configuration')

  return url.toString().replace(/\/$/, '')
}

async function resolveBeforeAbort<T>(pending: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let onAbort: () => void = () => {}
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const work = Promise.resolve().then(pending)
  work.catch(() => {})

  try {
    return await Promise.race([work, aborted])
  }
  finally {
    signal.removeEventListener('abort', onAbort)
  }
}

async function resolveSystemAddresses(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true })
  return records.map(r => r.address)
}

function pinRequestTarget(parsed: URL, address: string | undefined, init: RequestInit): [string, RequestInit] {
  if (!address)
    return [parsed.href, init]

  const pinned = new URL(parsed.href)
  pinned.hostname = isIP(address) === 6 ? `[${address}]` : address
  const headers = new Headers(init.headers)
  headers.set('Host', parsed.host)
  const withSni: RequestInit & { tls?: { serverName: string } } = { ...init, headers }
  if (parsed.protocol === 'https:')
    withSni.tls = { serverName: parsed.hostname.replace(/^\[|\]$/g, '') }
  return [pinned.href, withSni]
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
      void response.body?.cancel().catch(() => {})
      throw new SupportError('bad_response', response.status, 'upstream')
    }
  }

  let rawText: string

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const cancel = () => { void reader.cancel().catch(() => {}) }
    signal.addEventListener('abort', cancel, { once: true })
    const chunks: Uint8Array[] = []
    let totalBytes = 0

    try {
      while (true) {
        const { done, value } = await reader.read()
        signal.throwIfAborted()
        if (done)
          break
        if (!value || value.byteLength === 0)
          continue

        totalBytes += value.byteLength

        if (totalBytes > maxBytes) {
          cancel()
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
      signal.removeEventListener('abort', cancel)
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
      rawText = await resolveBeforeAbort(() => response.text(), signal)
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
export function createSupportClient(settings: SupportClientOptions): SupportClient {
  const options = { ...settings }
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
    const fullUrl = `${base}${path}`
    const parsedTarget = new URL(fullUrl)
    const usingNativeFetch = !options.fetch && fetcher === NATIVE_FETCH

    try {
      const body = input === undefined ? undefined : JSON.stringify(input)
      let pinnedAddresses: readonly string[] = []

      if (!options.allowPrivateHosts && (options.resolve || usingNativeFetch)) {
        const host = parsedTarget.hostname.replace(/^\[|\]$/g, '')

        if (!isIP(host.split('%')[0]!)) {
          let addresses: readonly string[]

          try {
            addresses = await resolveBeforeAbort(() => (options.resolve ?? resolveSystemAddresses)(host), controller.signal)
          }
          catch {
            throw new SupportError(controller.signal.aborted ? 'timeout' : 'network', 0, 'upstream')
          }

          if (!addresses.length || addresses.some(isBlockedIpAddress))
            throw new SupportError('configuration', 0, 'local')

          pinnedAddresses = addresses
        }
      }

      const init: RequestInit = {
        method: input === undefined ? 'GET' : 'POST',
        headers,
        signal: controller.signal,
        body,
        redirect: 'error',
      }

      function fetchBeforeTimeout(url: string, requestInit: RequestInit): Promise<Response> {
        return resolveBeforeAbort(async () => {
          const response = await fetcher(url, requestInit)
          if (controller.signal.aborted)
            void response.body?.cancel().catch(() => {})
          return response
        }, controller.signal)
      }

      let response: Response

      if (usingNativeFetch && pinnedAddresses.length > 0) {
        let lastErr: unknown
        let fetched: Response | undefined

        for (let i = 0; i < pinnedAddresses.length; i++) {
          const [targetUrl, finalInit] = pinRequestTarget(parsedTarget, pinnedAddresses[i], init)

          try {
            fetched = await fetchBeforeTimeout(targetUrl, finalInit)
            break
          }
          catch (err) {
            lastErr = err
            if (!read || controller.signal.aborted || i === pinnedAddresses.length - 1)
              throw err
          }
        }

        if (!fetched) throw lastErr

        response = fetched
      }
      else {
        response = await fetchBeforeTimeout(fullUrl, init)
      }

      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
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

  function sendMessage(id: string, input: ReplyInput): Promise<SupportMessageResponse> {
    validate(id)
    validate(input.body, 20000)
    validate(input.idempotencyKey, 200)
    if (!['public', 'internal'].includes(input.visibility)) throw new SupportError('validation')

    return request(`/conversations/${encodeURIComponent(id)}/messages`, (value): value is SupportMessageResponse => record(value) && message(value.message) && value.message.conversation_id === id, input, input.idempotencyKey)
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
      return request('/events', (value): value is SupportTrackResult => record(value) && nonEmpty(value.id) && value.accepted === true, event, event.idempotencyKey)
    },
    conversations: {
      create(input) {
        validate(input.externalId)
        validate(input.subject, 200)
        validate(input.body, 20000)
        validate(input.idempotencyKey, 200)
        return request('/conversations', (value): value is SupportConversationResponse => record(value) && summary(value.conversation), input, input.idempotencyKey)
      },
      get(id) {
        validate(id)
        return request(`/conversations/${encodeURIComponent(id)}`, (value): value is SupportConversationResponse => record(value) && summary(value.conversation) && value.conversation.id === id, undefined, undefined, true)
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

        return request(`/conversations/${encodeURIComponent(id)}/messages${params.size ? `?${params}` : ''}`, (value): value is MessagePage => messagePage(value) && value.messages.every(item => item.conversation_id === id), undefined, undefined, true)
      },
      close(id: string, input: CloseConversationInput) {
        validate(id)
        validate(input.idempotencyKey, 200)
        if (input.reason !== undefined) validate(input.reason, 500)
        const body = input.reason !== undefined ? { reason: input.reason } : {}
        return request(`/conversations/${encodeURIComponent(id)}/close`, (value): value is SupportConversationResponse => record(value) && summary(value.conversation) && value.conversation.id === id, body, input.idempotencyKey)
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

export interface AuthenticatedSupportSessionOptions {
  expose?: readonly SupportExposedField[]
  /** Resolve a tenant from authorized server context, not an unchecked request parameter. */
  resolveTenant?: (request: AuthenticatedSupportRequest) => string | number | Promise<string | number>
}

export interface CanonicalOriginOptions {
  readonly allowLoopbackHttp?: boolean
}

/** Identity is read from the authenticated server request, never a submitted user ID. */
export async function createAuthenticatedSupportSession(
  client: Pick<SupportClient, 'createSession'>,
  request: AuthenticatedSupportRequest,
  options: AuthenticatedSupportSessionOptions = {},
): Promise<CustomerSession> {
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

/** Deterministic JSON serialization with sorted object keys for hashing and idempotency fingerprints. */
export function canonicalJson(value: unknown): string {
  // Follow JSON.stringify: honour toJSON (a Date is its ISO string, not `{}`,
  // so two dates no longer fingerprint alike), write unserializable array
  // items as null (not `[1,,]`), and leave such object members out.
  if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function')
    return canonicalJson((value as { toJSON: () => unknown }).toJSON())
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value))
    return `[${value.map(item => canonicalJson(item)).join(',')}]`

  const record = value as Record<string, unknown>
  const entries = Object.keys(record)
    .sort()
    .filter(k => record[k] !== undefined && typeof record[k] !== 'function' && typeof record[k] !== 'symbol')
    .map(k => `${JSON.stringify(k)}:${canonicalJson(record[k])}`)
  return `{${entries.join(',')}}`
}

/** Validate and normalize an origin URL (rejecting credentials, query, hash, and non-https except explicit loopback). */
export function canonicalOrigin(raw: string, options: CanonicalOriginOptions = {}): string | null {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048)
    return null

  let parsed: URL

  try {
    parsed = new URL(raw.trim())
  }
  catch {
    return null
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    return null

  const isLoopback = parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname.toLowerCase())
  if (parsed.protocol !== 'https:' && !(options.allowLoopbackHttp && isLoopback))
    return null

  return parsed.origin
}

/** Sanitize an untrusted filename, rejecting traversal segments (`.` and `..`), control chars, and path separators. */
export function sanitizeFilename(raw: string, fallback = 'file', maxLength = 200): string {
  const cleaned = String(raw ?? '')
    .replace(/[\x00-\x1F\x7F/\\]+/g, '_')
    .trim()
    .slice(0, maxLength)
  if (!cleaned || cleaned === '.' || cleaned === '..')
    return fallback

  return cleaned
}
