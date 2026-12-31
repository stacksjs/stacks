import type { BugHQEvent, BugHQUser } from '@bughq/sdk'
import type { BugHqMonitoringOptions, ErrorReportContext, ErrorReporter, ErrorReportUser } from '@stacksjs/types'
import process from 'node:process'
import { BugHQClient, scrubValue as sdkScrubValue } from '@bughq/sdk'
import { errorContext } from './context'

export { errorContext } from './context'
export type { ErrorContextSnapshot, ErrorContextUser } from './context'

export interface CreateBugHqReporterOptions extends BugHqMonitoringOptions {
  /** Resolved by Stacks' shared integration environment gate. */
  environment: string
}

const LOGGING_SCRUB_HOOK_KEY = Symbol.for('stacks.logging.scrubValue')
const CONFIG_OVERRIDES_KEY = Symbol.for('@stacksjs/config:overrides')
const REDACTED = '[REDACTED]'
const QUERY_PARAM_RE = /([?&])([^=&#\s]+)=([^&#\s]*)/g

const FALLBACK_SENSITIVE_KEYS = new Set([
  'password', 'password_confirmation', 'current_password', 'passwd', 'pwd', 'passphrase',
  'secret', 'token', 'access_token', 'refresh_token', 'api_key', 'apikey', 'authorization',
  'cookie', 'set_cookie', 'session_id', 'csrf', 'xsrf', 'jwt', 'signature',
  'otp', 'totp', 'hotp', 'recovery_code', 'backup_code', 'mfa_code', 'two_factor_code',
  'verification_code', 'private_key', 'app_key', 'encryption_key', 'signing_key',
  'credit_card', 'card_number', 'cvv', 'cvc', 'ssn',
])

type ScrubPattern = string | RegExp

function readConfiguredScrub(): { enabled: boolean, keys: ScrubPattern[] } {
  const overrides = (globalThis as Record<symbol, unknown>)[CONFIG_OVERRIDES_KEY] as {
    logging?: { scrub?: { enabled?: unknown, keys?: unknown } }
  } | undefined
  const scrub = overrides?.logging?.scrub
  const enabled = scrub?.enabled !== false
  const keys: ScrubPattern[] = []

  if (Array.isArray(scrub?.keys)) {
    for (const k of scrub.keys) {
      if (k instanceof RegExp || (typeof k === 'string' && k.length > 0))
        keys.push(k)
    }
  }

  return { enabled, keys }
}

function normalizeScrubKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase()
}

function matchesSensitiveKey(key: string, extraKeys: readonly ScrubPattern[]): boolean {
  const normalized = normalizeScrubKey(key)
  if (FALLBACK_SENSITIVE_KEYS.has(normalized))
    return true

  const tokens = normalized.split('_').filter(Boolean)

  for (const token of tokens) {
    if (FALLBACK_SENSITIVE_KEYS.has(token))
      return true
  }

  for (const pattern of extraKeys) {
    if (pattern instanceof RegExp) {
      pattern.lastIndex = 0
      if (pattern.test(key) || pattern.test(normalized))
        return true
    }
    else {
      const needle = normalizeScrubKey(pattern)
      if (needle && (normalized === needle || normalized.includes(needle)))
        return true
    }
  }

  return false
}

function fallbackScrubString(value: string, extraKeys: readonly ScrubPattern[]): string {
  let out = sdkScrubValue(value)

  if (out.includes('=')) {
    out = out.replace(QUERY_PARAM_RE, (pair, sep: string, name: string) =>
      matchesSensitiveKey(name.replace(/[[\].]+/g, '_'), extraKeys) ? `${sep}${name}=${REDACTED}` : pair)
  }

  return out
}

function scrubWithConfig<T>(value: T): T {
  const hook = (globalThis as Record<symbol, unknown>)[LOGGING_SCRUB_HOOK_KEY] as
    | ((input: unknown, extraKeys?: readonly ScrubPattern[]) => unknown)
    | undefined
  const configured = readConfiguredScrub()
  if (typeof hook === 'function')
    return hook(value, configured.keys.length > 0 ? configured.keys : undefined) as T

  if (!configured.enabled)
    return value

  if (typeof value === 'string')
    return fallbackScrubString(value, configured.keys) as T

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const out: Record<string, unknown> = {}

    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (matchesSensitiveKey(k, configured.keys))
        out[k] = REDACTED
      else if (typeof v === 'string')
        out[k] = fallbackScrubString(v, configured.keys)
      else if (v && typeof v === 'object')
        out[k] = scrubWithConfig(v)
      else
        out[k] = v
    }

    return out as T
  }

  return value
}

function extractScopedTags(context?: ErrorReportContext): Record<string, string> | undefined {
  const merged: Record<string, string> = {}
  for (const [k, v] of Object.entries(errorContext.getTags()))
    merged[k] = v

  const contextTags = context?.tags

  if (contextTags && typeof contextTags === 'object' && !Array.isArray(contextTags)) {
    for (const [rawKey, rawVal] of Object.entries(contextTags)) {
      const key = rawKey.trim()
      if (key && rawVal !== undefined && rawVal !== null)
        merged[key] = String(rawVal)
    }
  }

  if (Object.keys(merged).length === 0)
    return undefined

  const scrubbed = scrubWithConfig(merged)
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(scrubbed))
    out[k] = String(v)
  return out
}

function extractScopedUser(context?: ErrorReportContext): BugHQUser | null {
  let rawUser: ErrorReportUser | null = null
  if (context?.user && typeof context.user === 'object' && !Array.isArray(context.user))
    rawUser = { ...context.user }
  else
    rawUser = errorContext.getUser()

  if (!rawUser && context?.userId !== undefined && context.userId !== null)
    rawUser = { id: context.userId }

  if (!rawUser)
    return null

  return scrubWithConfig(rawUser) as BugHQUser
}

function stripMovedContextFields(context?: ErrorReportContext): Record<string, unknown> | undefined {
  if (!context)
    return undefined
  if (!('tags' in context) && !('user' in context))
    return context

  const rest: Record<string, unknown> = {}

  for (const [k, v] of Object.entries(context)) {
    if (k === 'tags' || k === 'user')
      continue

    rest[k] = v
  }

  return Object.keys(rest).length > 0 ? rest : undefined
}

/**
 * Create the BugHQ reporter used by `config/monitoring.ts`.
 *
 * Error paths only enqueue through the SDK. Network failures stay inside the
 * client, and the framework drains its in-flight requests through `log.flush()`.
 *
 * Per-request tags and user identity set via `errorContext` (or passed in
 * `event.context`) are scrubbed with `config.logging.scrub.keys` and attached
 * strictly to that single event via synchronous `beforeSend` so concurrent
 * requests never bleed scope into one another (stacksjs/stacks#3716).
 */
export function createBugHqReporter(options: CreateBugHqReporterOptions): ErrorReporter | null {
  const key = options.key?.trim()
  const dsn = options.dsn?.trim()
  if (!key && !dsn)
    return null

  let activeCapture: { tags?: Record<string, string>, user: BugHQUser | null } | null = null

  const client = new BugHQClient({
    key: key || undefined,
    dsn: dsn || undefined,
    host: options.host?.trim() || undefined,
    project: options.project?.trim() || undefined,
    release: options.release?.trim() || process.env.BUGHQ_RELEASE?.trim() || process.env.APP_RELEASE?.trim() || undefined,
    environment: options.environment,
    enabled: options.enabled,
    sampleRate: options.sampleRate,
    dedupeMs: options.dedupeMs,
    maxRetries: options.maxRetries,
    framework: 'stacks',
    sdkName: 'bughq.stacks',
    userAgent: '@stacksjs/error-handling (+server; Bun)',
    autoInstrument: false,
    captureUnhandled: false,
    heartbeat: false,
    beforeSend(bugHqEvent: BugHQEvent): BugHQEvent {
      if (!activeCapture)
        return bugHqEvent

      const next: BugHQEvent = { ...bugHqEvent }

      if (activeCapture.tags && Object.keys(activeCapture.tags).length > 0) {
        next.tags = { ...(bugHqEvent.tags ?? {}), ...activeCapture.tags }
      }

      if (activeCapture.user) {
        next.user = activeCapture.user
      }

      return next
    },
  })

  return {
    name: 'bughq',
    report(event) {
      const tags = extractScopedTags(event.context)
      const user = extractScopedUser(event.context)
      const extra = stripMovedContextFields(event.context)
      const previous = activeCapture
      activeCapture = { tags, user }

      try {
        client.captureException(event.error, extra)
      }
      finally {
        activeCapture = previous
      }
    },
    async flush() {
      await client.flush(options.flushTimeout)
    },
  }
}
