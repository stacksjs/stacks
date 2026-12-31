import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import process from 'node:process'
import { verifyTwilioWebhook } from './compliance'
import { type InboundSmsKind, inboundSmsReply, matchSmsKeyword, PROVIDER_HANDLED_LOCALE, type SmsKeywordAction, type SmsKeywordMatch } from './keywords'
import { normalizePhone, optInPhone, optOutPhone } from './opt-out'

/**
 * A Twilio "a message comes in" webhook, end to end: verify Twilio's
 * signature, read the message, record STOP/START in `sms_opt_outs`, tell the
 * app (so it can switch its own preferences), and answer with TwiML.
 *
 * ```ts
 * // routes: route.post('/sms/inbound', 'Actions/SmsInboundAction').skipCsrf()
 * export default new Action({ method: 'POST', handle: request => handleTwilioInbound(request, {
 *   onConsentChange: ({ phone, kind }) => setMarketingSms(phone, kind === 'start'),
 * }) })
 * ```
 *
 * Point the number's (or messaging service's) incoming-message webhook at
 * that route, as an HTTP POST.
 */

export interface InboundConsentChange {
  /** The sender, normalized to E.164 the way `sms_opt_outs` stores it. */
  phone: string
  kind: 'stop' | 'start'
  /** The language of the keyword (`de` for STOPP), when known. */
  locale?: string
}

export interface InboundSmsMessage {
  from: string
  to: string
  body: string
  messageId?: string
  kind: InboundSmsKind
  /** The language of the keyword, when the message was one. */
  locale?: string
}

export type TwilioInboundReplyMode = boolean | 'unhandled'

export interface TwilioInboundOptions {
  /** Defaults to `TWILIO_AUTH_TOKEN`. Without one every request is refused (503). */
  authToken?: string
  /**
   * The exact URL Twilio posts to, which is what it signs. Defaults to
   * `APP_URL` plus the request's path and query, because behind a proxy the
   * request's own URL is the internal one.
   */
  publicUrl?: string
  /**
   * Answer STOP, START and HELP with a compliance message, in the keyword's
   * language. Off by default: Twilio's own opt-out handling already replies
   * to the English keywords on long codes, toll-free numbers and messaging
   * services, and a second reply reaches the person twice. `'unhandled'`
   * replies only to the keywords Twilio does not know (the German STOPP,
   * say), so every keyword gets exactly one confirmation. `true` replies to
   * all of them, for where Twilio's handling is disabled.
   */
  reply?: TwilioInboundReplyMode
  appName?: string
  helpContact?: string
  /** STOP or START was recorded for `phone`. Update the app's own consent here. */
  onConsentChange?: (change: InboundConsentChange) => unknown
  /** Every verified message, keywords included, after consent is recorded. */
  onMessage?: (message: InboundSmsMessage) => unknown
  /** Maximum request body bytes read before signature verification. Default 256 KiB. */
  maxBodyBytes?: number
}

const DEFAULT_MAX_INBOUND_BODY_BYTES = 256 * 1024

async function readBoundedSmsBody(
  request: Request,
  maxBytes: number = DEFAULT_MAX_INBOUND_BODY_BYTES,
): Promise<{ ok: true, text: string } | { ok: false, status: 413 }> {
  const limit = Number.isFinite(maxBytes) && maxBytes >= 1 ? Math.floor(maxBytes) : DEFAULT_MAX_INBOUND_BODY_BYTES
  const declared = Number(request.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > limit) {
    await request.body?.cancel().catch(() => {})
    return { ok: false, status: 413 }
  }
  if (!request.body)
    return { ok: true, text: '' }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break

      total += value.byteLength

      if (total > limit) {
        await reader.cancel().catch(() => {})
        return { ok: false, status: 413 }
      }

      chunks.push(value)
    }
  }
  finally {
    reader.releaseLock()
  }

  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, text: new TextDecoder().decode(combined) }
}

function twiml(message?: string): Response {
  const escaped = message?.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&apos;' }[c] as string))
  const body = escaped ? `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escaped}</Message></Response>` : '<?xml version="1.0" encoding="UTF-8"?><Response></Response>'
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/xml; charset=utf-8' } })
}

function signedUrl(request: Request, publicUrl?: string): string {
  if (publicUrl)
    return publicUrl

  const url = new URL(request.url, 'http://localhost')
  const rawBase = String(process.env.APP_URL || '').trim().replace(/\/+$/, '')
  if (!rawBase)
    return url.href

  const base = /^https?:\/\//i.test(rawBase) ? rawBase : `https://${rawBase}`
  return `${base}${url.pathname}${url.search}`
}

/**
 * Which keyword a message is, and whether Twilio handles it itself. Twilio's
 * Advanced Opt-Out names it in `OptOutType` (and knows any custom keywords
 * configured there); otherwise `SMS_KEYWORDS` decides, in every language it
 * has, and only the English ones are Twilio's.
 */
export function inboundSmsKind(fields: Readonly<Record<string, string | undefined>>): SmsKeywordMatch & { providerHandled: boolean } {
  const optOutType = String(fields.OptOutType || '').toUpperCase()
  const match = matchSmsKeyword(fields.Body ?? '')

  if (optOutType === 'STOP' || optOutType === 'START' || optOutType === 'HELP') {
    const kind = optOutType.toLowerCase() as SmsKeywordAction
    // Twilio recognised it, so Twilio has confirmed it, whatever the word.
    return { ...(match.kind === kind ? match : { keyword: match.keyword }), kind, providerHandled: true }
  }

  return { ...match, providerHandled: match.locale === PROVIDER_HANDLED_LOCALE }
}

function shouldReply(match: { kind: InboundSmsKind, providerHandled: boolean }, reply: TwilioInboundOptions['reply']): boolean {
  if (match.kind === 'message' || !reply)
    return false

  return reply === true || !match.providerHandled
}

export async function handleTwilioInbound(request: Request, options: TwilioInboundOptions = {}): Promise<Response> {
  const authToken = options.authToken ?? process.env.TWILIO_AUTH_TOKEN ?? ''
  if (!authToken)
    return new Response('Inbound SMS is not configured', { status: 503 })

  const bodyRead = await readBoundedSmsBody(request, options.maxBodyBytes)
  if (!bodyRead.ok)
    return new Response('Payload too large', { status: 413 })

  const fields: Record<string, string> = {}
  for (const [key, value] of new URLSearchParams(bodyRead.text))
    fields[key] = value

  const signature = request.headers.get('x-twilio-signature') || ''
  if (!verifyTwilioWebhook(signedUrl(request, options.publicUrl), fields, signature, authToken))
    return new Response('Invalid signature', { status: 403 })

  const from = normalizePhone(fields.From ?? '')
  if (!from)
    return twiml()

  const match = inboundSmsKind(fields)
  const { kind } = match
  if (kind === 'stop')
    await optOutPhone(from)
  if (kind === 'start')
    await optInPhone(from)
  if (kind === 'stop' || kind === 'start')
    await options.onConsentChange?.({ phone: from, kind, ...(match.locale ? { locale: match.locale } : {}) })
  await options.onMessage?.({ from, to: fields.To ?? '', body: fields.Body ?? '', messageId: fields.MessageSid ?? fields.SmsSid, kind, ...(match.locale ? { locale: match.locale } : {}) })

  return twiml(shouldReply(match, options.reply) ? inboundSmsReply(kind, { ...options, locale: match.locale }) : undefined)
}

// =============================================================================
// Vonage Inbound Webhook Parser & Signature Verifier
// =============================================================================

export type VonageSignatureMethod = 'sha256' | 'sha512' | 'md5'

export interface VonageInboundMessage extends InboundSmsMessage {
  timestamp?: string
  type?: string
}

export interface VonageInboundOptions {
  /** Vonage signature secret (defaults to `VONAGE_SIGNATURE_SECRET`). */
  signatureSecret?: string
  /** Signature hash method for parameter-based signing (default `'sha256'`). */
  signatureMethod?: VonageSignatureMethod
  /** STOP or START was recorded for `phone`. */
  onConsentChange?: (change: InboundConsentChange) => unknown
  /** Every verified message, keywords included, after consent is recorded. */
  onMessage?: (message: VonageInboundMessage) => unknown
  /** Maximum request body bytes read before signature verification. Default 256 KiB. */
  maxBodyBytes?: number
  /** Explicitly opt in to legacy MD5 parameter signatures (default false). */
  allowWeakMd5?: boolean
}

const MAX_SEEN_VONAGE_JTIS = 10_000
const seenVonageJtis = new Map<string, number>()

export function clearVonageJwtReplayCache(): void {
  seenVonageJtis.clear()
}

function recordVonageJtiOrReject(jti: string, expMs: number, now: number): boolean {
  const existing = seenVonageJtis.get(jti)
  if (existing !== undefined && existing > now)
    return false

  if (seenVonageJtis.size >= MAX_SEEN_VONAGE_JTIS) {
    for (const [key, expiresAt] of seenVonageJtis) {
      if (expiresAt <= now)
        seenVonageJtis.delete(key)
    }

    while (seenVonageJtis.size >= MAX_SEEN_VONAGE_JTIS) {
      const oldest = seenVonageJtis.keys().next().value
      if (oldest === undefined) break

      seenVonageJtis.delete(oldest)
    }
  }

  seenVonageJtis.set(jti, expMs)
  return true
}

function timingSafeHexEquals(expectedHex: string, actualHex: string): boolean {
  const expected = Buffer.from(expectedHex.toLowerCase())
  const actual = Buffer.from(actualHex.toLowerCase())

  if (expected.length !== actual.length) {
    timingSafeEqual(expected, expected)
    return false
  }

  return timingSafeEqual(expected, actual)
}

export interface VonageSignatureVerifyOptions {
  method?: VonageSignatureMethod
  allowWeakMd5?: boolean
}

/**
 * Parse a Vonage inbound SMS webhook payload (`msisdn`, `to`, `text`, `messageId`, ...).
 */
export function parseVonageInbound(fields: Readonly<Record<string, string | undefined>>): VonageInboundMessage {
  const body = fields.text ?? ''
  const match = matchSmsKeyword(body)
  return {
    from: normalizePhone(fields.msisdn ?? ''),
    to: normalizePhone(fields.to ?? ''),
    body,
    messageId: fields.messageId ?? fields['message-id'],
    kind: match.kind,
    ...(match.locale ? { locale: match.locale } : {}),
    ...(fields['message-timestamp'] ? { timestamp: fields['message-timestamp'] } : {}),
    ...(fields.type ? { type: fields.type } : {}),
  }
}

/**
 * Verify a Vonage SMS webhook parameter signature (`sig`).
 * Sorts all fields except `sig` alphabetically, replaces `&` and `=` in values
 * with `_`, concatenates `&key=value`, and compares the HMAC (default SHA-256).
 */
export function verifyVonageSignature(
  params: Readonly<Record<string, string | undefined>>,
  signatureSecret: string,
  options: VonageSignatureVerifyOptions = {},
): boolean {
  const sig = params.sig ?? ''
  if (!sig || !signatureSecret)
    return false

  const method = options.method ?? 'sha256'
  if (method === 'md5' && options.allowWeakMd5 !== true)
    return false

  const payload = Object.keys(params)
    .filter(key => key !== 'sig' && params[key] !== undefined)
    .sort()
    .map(key => `&${key}=${String(params[key]).replace(/[&=]/g, '_')}`)
    .join('')

  const expected = createHmac(method, signatureSecret).update(payload).digest('hex')
  return timingSafeHexEquals(expected, sig)
}

/**
 * Verify a Vonage Messages API / JSON webhook `Authorization: Bearer <JWT>`
 * signed with HS256 using the Vonage signature secret, including `payload_hash`
 * verification against `rawBody` when present in JWT claims.
 */
export function verifyVonageJwtWebhook(
  rawBody: string | Uint8Array,
  authorizationHeader: string | null | undefined,
  signatureSecret: string,
  now: number = Date.now(),
): boolean {
  if (!authorizationHeader || !signatureSecret)
    return false

  const match = /^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(authorizationHeader.trim())
  if (!match)
    return false

  const [headerB64, payloadB64, sigB64] = match[1]!.split('.')
  if (!headerB64 || !payloadB64 || !sigB64)
    return false

  let header: { alg?: string }
  let claims: { exp?: number, payload_hash?: string, jti?: string }

  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'))
    claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))
  }
  catch {
    return false
  }

  if (!header || typeof header !== 'object' || !claims || typeof claims !== 'object')
    return false
  if (header.alg !== 'HS256')
    return false
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now)
    return false

  const expectedSig = createHmac('sha256', signatureSecret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url')
  const expectedBuf = Buffer.from(expectedSig)
  const actualBuf = Buffer.from(sigB64)
  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf))
    return false

  // Always require payload_hash (even on empty bodies) so a JWT without body binding cannot authenticate arbitrary payloads
  if (typeof claims.payload_hash !== 'string' || !claims.payload_hash.trim())
    return false

  const bodyBytes = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody
  const bodyHash = createHash('sha256').update(bodyBytes).digest('hex')
  if (!timingSafeHexEquals(bodyHash, claims.payload_hash))
    return false

  // Reject replayed JTIs within their expiry window
  if (typeof claims.jti === 'string' && claims.jti.trim().length > 0) {
    if (!recordVonageJtiOrReject(claims.jti.trim(), claims.exp * 1000, now))
      return false
  }

  return true
}

/**
 * End-to-end Vonage inbound SMS webhook handler.
 * Supports GET query params, POST form-urlencoded, and POST JSON webhooks,
 * verifies either Vonage parameter HMAC or Bearer JWT signatures, records
 * STOP/START opt-outs, and invokes `onConsentChange` / `onMessage`.
 */
export async function handleVonageInbound(request: Request, options: VonageInboundOptions = {}): Promise<Response> {
  const secret = options.signatureSecret ?? process.env.VONAGE_SIGNATURE_SECRET ?? ''
  if (!secret)
    return new Response('Inbound SMS is not configured', { status: 503 })

  const method = request.method.toUpperCase()
  const contentType = (request.headers.get('content-type') || '').toLowerCase()
  const authHeader = request.headers.get('authorization')

  let rawBody = ''
  const fields: Record<string, string> = {}

  if (method === 'GET') {
    // Disallow Bearer JWT auth on GET requests (GET has no request body for payload_hash binding)
    if (authHeader)
      return new Response('Invalid signature', { status: 403 })

    const url = new URL(request.url, 'http://localhost')
    for (const [key, value] of url.searchParams)
      fields[key] = value
  }
  else {
    const bodyRead = await readBoundedSmsBody(request, options.maxBodyBytes)
    if (!bodyRead.ok)
      return new Response('Payload too large', { status: 413 })

    rawBody = bodyRead.text

    if (contentType.includes('application/json')) {
      let parsed: unknown

      try {
        parsed = JSON.parse(rawBody)
      }
      catch {
        return new Response('Invalid JSON body', { status: 400 })
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return new Response('Invalid JSON body', { status: 400 })

      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (value !== undefined && value !== null)
          fields[key] = String(value)
      }
    }
    else {
      for (const [key, value] of new URLSearchParams(rawBody))
        fields[key] = value
    }
  }

  const verified = authHeader
    ? verifyVonageJwtWebhook(rawBody, authHeader, secret)
    : verifyVonageSignature(fields, secret, { method: options.signatureMethod, allowWeakMd5: options.allowWeakMd5 })

  if (!verified)
    return new Response('Invalid signature', { status: 403 })

  const message = parseVonageInbound(fields)
  if (!message.from)
    return Response.json({ ok: true })

  if (message.kind === 'stop')
    await optOutPhone(message.from)
  if (message.kind === 'start')
    await optInPhone(message.from)

  if (message.kind === 'stop' || message.kind === 'start') {
    await options.onConsentChange?.({
      phone: message.from,
      kind: message.kind,
      ...(message.locale ? { locale: message.locale } : {}),
    })
  }

  await options.onMessage?.(message)

  return Response.json({ ok: true, kind: message.kind })
}
