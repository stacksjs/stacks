import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import process from 'node:process'
import { config } from '@stacksjs/config'

/**
 * The spam signals a public form can check without a CAPTCHA.
 *
 * - The honeypot: a field people never see (hidden with CSS, `tabindex=-1`,
 *   `autocomplete=off`). Form-filling bots fill every input, so any value
 *   in it means a bot.
 * - The time on the page: the client reports how many milliseconds passed
 *   between showing the form and sending it (or returns an HMAC-signed render
 *   timestamp token from `signFormRenderTimestamp`). Nobody reads a form and
 *   types their name and email in under a few seconds.
 * - A link in a name: signup spam puts a URL in the name field and a
 *   victim's address in the email field, so the app's own welcome email
 *   carries the link. No one's name contains `https://`, `www.`, a
 *   domain followed by a path, or a link shortener.
 * - Missing fields, on a route that asks for them: a form that renders the
 *   honeypot always sends both fields, so a submission without them did not
 *   come from the page; it was posted straight at the endpoint.
 * - Optional pluggable CAPTCHA / Cloudflare Turnstile verification when a
 *   route requires human-proof challenges.
 */

export interface SpamSignals {
  /** The hidden honeypot field's value, if the form had one. */
  honeypot?: unknown
  /** Milliseconds the form was open before it was sent, as the client reports it. */
  renderedAtMs?: unknown
  /** Values of name-like fields (name, first name, username...). */
  names?: readonly unknown[]
}

export interface SpamPolicy {
  /** Check the honeypot. Default true. */
  honeypot?: boolean
  /** The fewest seconds a person could take. 0 turns the check off. Default 3. */
  minSubmitSeconds?: number
  /** Reject a link in a name-like field. Default true. */
  rejectLinksInNames?: boolean
  /**
   * Treat a submission without the honeypot fields as automated. Default
   * false, so API clients and older forms keep working; turn it on for a
   * route only its own page posts to.
   */
  requireFields?: boolean
}

export type SpamSignal = 'honeypot' | 'too_fast' | 'link_in_name' | 'missing_fields'

const LINK_IN_TEXT = /https?:\/\/|\bwww\.|\b[a-z0-9][a-z0-9-]*\.[a-z]{2,24}\/|\b(?:bit\.ly|t\.co|tinyurl\.com|goo\.gl|t\.me|wa\.me|cutt\.ly|is\.gd|rb\.gy|ow\.ly|shorturl\.at|rebrand\.ly)\b/i

/** Whether a name-like value carries a link: a scheme, `www.`, a domain with a path, or a shortener. */
export function nameContainsLink(value: unknown): boolean {
  return typeof value === 'string' && LINK_IN_TEXT.test(value)
}

function isHoneypotFilled(value: unknown): boolean {
  if (value === undefined || value === null || value === false)
    return false
  if (typeof value === 'string')
    return value.trim() !== ''
  if (Array.isArray(value))
    return value.some(isHoneypotFilled)

  return true
}

/**
 * Why a submission looks automated, or null when it does not:
 * `honeypot` (answer as if it worked, and store nothing, so the bot learns
 * nothing), `too_fast` (ask them to try again), `link_in_name` (a name
 * field holds a link) or `missing_fields` (with `requireFields`, the
 * honeypot fields never arrived).
 */
export function checkSubmissionSpam(signals: SpamSignals, policy: SpamPolicy = {}): SpamSignal | null {
  const hasTrap = signals.honeypot !== undefined && signals.honeypot !== null
  const elapsed = typeof signals.renderedAtMs === 'number'
    ? signals.renderedAtMs
    : typeof signals.renderedAtMs === 'string' && signals.renderedAtMs.trim() !== ''
      ? Number(signals.renderedAtMs)
      : undefined
  const hasTiming = elapsed !== undefined && Number.isFinite(elapsed)
  if (policy.requireFields && (policy.honeypot ?? true) && (!hasTrap || !hasTiming))
    return 'missing_fields'
  if ((policy.honeypot ?? true) && isHoneypotFilled(signals.honeypot))
    return 'honeypot'
  if ((policy.rejectLinksInNames ?? true) && (signals.names ?? []).some(nameContainsLink))
    return 'link_in_name'

  const minSeconds = policy.minSubmitSeconds ?? 3
  if (minSeconds > 0 && elapsed !== undefined && Number.isFinite(elapsed) && elapsed < minSeconds * 1000)
    return 'too_fast'

  return null
}

/** Resolve the HMAC signing secret from an explicit argument, config.app.key, or APP_KEY. */
export function resolveFormSigningSecret(secret?: string): string {
  // An unset APP_KEY reaches config as '', which `??` would keep: a blank
  // configured key counts as no key, so the environment is still consulted.
  const fromConfig = (config as { app?: { key?: string } }).app?.key
  const configured = secret
    ?? (typeof fromConfig === 'string' && fromConfig.trim() !== '' ? fromConfig : undefined)
    ?? process.env.APP_KEY
  if (!configured || typeof configured !== 'string' || configured.trim() === '')
    throw new Error('[forms] Signing secret is required (pass secret or configure APP_KEY)')

  return configured
}

function hmacSign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url')
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length)
    return false

  return timingSafeEqual(bufA, bufB)
}

const RENDER_TOKEN_PREFIX = 'frt.'
const DEFAULT_MIN_ELAPSED_MS = 3000
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000

export type FormRenderToken = `frt.${string}`

export interface SignRenderTimestampOptions {
  /** Override HMAC signing secret. */
  secret?: string
  /** Optional form UUID to bind the render token to a specific form. */
  formUuid?: string
}

/**
 * Issue an HMAC-SHA256 signed render timestamp token so the client cannot forge
 * `renderedAtMs`. Optionally bind the token to a specific `formUuid` to prevent
 * cross-form replay. Embed this token in a hidden form field when rendering.
 */
export function signFormRenderTimestamp(
  renderedAtMs: number = Date.now(),
  secretOrOptions?: string | SignRenderTimestampOptions,
  options?: { formUuid?: string },
): FormRenderToken {
  if (!Number.isSafeInteger(renderedAtMs) || renderedAtMs < 0)
    throw new RangeError('[forms] renderedAtMs must be a non-negative safe integer')

  const secret = typeof secretOrOptions === 'string' ? secretOrOptions : secretOrOptions?.secret
  const formUuid = typeof secretOrOptions === 'string' ? options?.formUuid : secretOrOptions?.formUuid
  const key = resolveFormSigningSecret(secret)
  const payload = formUuid !== undefined && formUuid !== ''
    ? `${renderedAtMs}.${Buffer.from(formUuid, 'utf8').toString('base64url')}`
    : String(renderedAtMs)
  const signature = hmacSign(`${RENDER_TOKEN_PREFIX}${payload}`, key)
  return `${RENDER_TOKEN_PREFIX}${payload}.${signature}`
}

export interface VerifyRenderTimestampOptions {
  /** Minimum milliseconds that must have elapsed since render. Default 3000. 0 disables. */
  minElapsedMs?: number
  /** Maximum token age in milliseconds. Default 24 hours. 0 disables. */
  maxAgeMs?: number
  /** Override HMAC signing secret. */
  secret?: string
  /** If supplied, requires the token to be bound to this exact `formUuid`. */
  formUuid?: string
  /** Injectable clock for testing. Defaults to `Date.now()`. */
  nowMs?: number
}

export type VerifyRenderTimestampFailureReason = 'invalid' | 'too_fast' | 'expired' | 'future' | 'form_mismatch'

export type VerifyRenderTimestampResult
  = | { ok: true, renderedAtMs: number, elapsedMs: number, formUuid?: string }
    | { ok: false, reason: VerifyRenderTimestampFailureReason, renderedAtMs?: number, elapsedMs?: number }

/**
 * Verify an HMAC-signed render timestamp token issued by `signFormRenderTimestamp`.
 */
export function verifyFormRenderTimestamp(
  token: string,
  options: VerifyRenderTimestampOptions = {},
): VerifyRenderTimestampResult {
  if (typeof token !== 'string' || !token.startsWith(RENDER_TOKEN_PREFIX))
    return { ok: false, reason: 'invalid' }

  const rest = token.slice(RENDER_TOKEN_PREFIX.length)
  const parts = rest.split('.')
  if ((parts.length !== 2 && parts.length !== 3) || parts.some(part => part.length === 0))
    return { ok: false, reason: 'invalid' }

  const rawTs = parts[0]!
  const encodedFormUuid = parts.length === 3 ? parts[1]! : undefined
  const sig = parts[parts.length - 1]!
  if (!/^\d+$/.test(rawTs))
    return { ok: false, reason: 'invalid' }

  let key: string

  try {
    key = resolveFormSigningSecret(options.secret)
  }
  catch {
    return { ok: false, reason: 'invalid' }
  }

  const signedPayload = encodedFormUuid !== undefined ? `${rawTs}.${encodedFormUuid}` : rawTs
  const expected = hmacSign(`${RENDER_TOKEN_PREFIX}${signedPayload}`, key)
  if (!constantTimeEquals(sig, expected))
    return { ok: false, reason: 'invalid' }

  let tokenFormUuid: string | undefined

  if (encodedFormUuid !== undefined) {
    try {
      tokenFormUuid = Buffer.from(encodedFormUuid, 'base64url').toString('utf8')
    }
    catch {
      return { ok: false, reason: 'invalid' }
    }
  }

  if (options.formUuid !== undefined && tokenFormUuid !== options.formUuid)
    return { ok: false, reason: 'form_mismatch' }

  const renderedAtMs = Number(rawTs)
  if (!Number.isSafeInteger(renderedAtMs))
    return { ok: false, reason: 'invalid' }

  const nowMs = options.nowMs ?? Date.now()
  const elapsedMs = nowMs - renderedAtMs
  if (elapsedMs < 0)
    return { ok: false, reason: 'future', renderedAtMs, elapsedMs }

  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS
  if (maxAgeMs > 0 && elapsedMs > maxAgeMs)
    return { ok: false, reason: 'expired', renderedAtMs, elapsedMs }

  const minElapsedMs = options.minElapsedMs ?? DEFAULT_MIN_ELAPSED_MS
  if (minElapsedMs > 0 && elapsedMs < minElapsedMs)
    return { ok: false, reason: 'too_fast', renderedAtMs, elapsedMs }

  return {
    ok: true,
    renderedAtMs,
    elapsedMs,
    ...(tokenFormUuid !== undefined ? { formUuid: tokenFormUuid } : {}),
  }
}

export interface CaptchaVerifyContext {
  remoteIp?: string
  fetch?: typeof fetch
}

export interface CaptchaVerificationResult {
  ok: boolean
  errorCodes?: string[]
  challengeTs?: string
  hostname?: string
  action?: string
}

/** Pluggable CAPTCHA verifier interface (Cloudflare Turnstile, hCaptcha, reCAPTCHA, custom). */
export interface CaptchaVerifier {
  verify: (token: string, context?: CaptchaVerifyContext) => Promise<CaptchaVerificationResult>
}

export interface TurnstileVerifyOptions {
  secret: string
  remoteIp?: string
  idempotencyKey?: string
  endpoint?: string
  fetch?: typeof fetch
  signal?: AbortSignal
  timeoutMs?: number
}

const DEFAULT_TURNSTILE_ENDPOINT = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const DEFAULT_TURNSTILE_TIMEOUT_MS = 10_000

/**
 * Verify a Cloudflare Turnstile response token against the siteverify API.
 */
export async function verifyTurnstileToken(
  token: string,
  options: TurnstileVerifyOptions,
): Promise<CaptchaVerificationResult> {
  if (!options.secret || typeof options.secret !== 'string')
    return { ok: false, errorCodes: ['missing-input-secret'] }
  if (!token || typeof token !== 'string' || token.trim() === '')
    return { ok: false, errorCodes: ['missing-input-response'] }

  const fetchImpl = options.fetch ?? globalThis.fetch
  const endpoint = options.endpoint ?? DEFAULT_TURNSTILE_ENDPOINT
  const timeoutMs = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TURNSTILE_TIMEOUT_MS
  const body = new URLSearchParams({
    secret: options.secret,
    response: token.trim(),
  })
  if (options.remoteIp)
    body.set('remoteip', options.remoteIp)
  if (options.idempotencyKey)
    body.set('idempotency_key', options.idempotencyKey)

  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      redirect: 'error',
      signal: options.signal ?? AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok)
      return { ok: false, errorCodes: [`http-${response.status}`] }

    const data = await response.json() as {
      'success'?: boolean
      'error-codes'?: string[]
      'challenge_ts'?: string
      'hostname'?: string
      'action'?: string
    }

    return {
      ok: data.success === true,
      ...(Array.isArray(data['error-codes']) ? { errorCodes: data['error-codes'] } : {}),
      ...(typeof data.challenge_ts === 'string' ? { challengeTs: data.challenge_ts } : {}),
      ...(typeof data.hostname === 'string' ? { hostname: data.hostname } : {}),
      ...(typeof data.action === 'string' ? { action: data.action } : {}),
    }
  }
  catch {
    return { ok: false, errorCodes: ['network-error'] }
  }
}

/** Create a reusable `CaptchaVerifier` backed by Cloudflare Turnstile. */
export function createTurnstileVerifier(
  secret: string,
  defaults: Omit<TurnstileVerifyOptions, 'secret'> = {},
): CaptchaVerifier {
  return {
    verify: (token, context) => verifyTurnstileToken(token, {
      ...defaults,
      secret,
      remoteIp: context?.remoteIp ?? defaults.remoteIp,
      fetch: context?.fetch ?? defaults.fetch,
    }),
  }
}
