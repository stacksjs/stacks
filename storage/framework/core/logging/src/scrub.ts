import type { LogRecord } from '@stacksjs/types'
import { isScrubField } from './sensitive-fields'

export const REDACTED_VALUE = '[REDACTED]'

/**
 * Keys whose values are redacted in every log record: passwords, tokens and
 * keys, session and CSRF identifiers, signatures, one-time and recovery codes,
 * and card and identity numbers (stacksjs/stacks#3612). A key matches in any
 * spelling (`apiKey`, `api_key`, `API-Key`), and a one-word key also matches
 * as a word of a longer one (`stripe_signature`, `totp_code`).
 */
export const DEFAULT_SCRUB_KEYS: readonly string[] = [
  'password',
  'password_confirmation',
  'current_password',
  'passwd',
  'pwd',
  'passphrase',
  'secret',
  'token',
  'access_token',
  'refresh_token',
  'api_key',
  'apikey',
  'authorization',
  'cookie',
  'set-cookie',
  'session_id',
  'csrf',
  'xsrf',
  'jwt',
  'signature',
  'otp',
  'totp',
  'hotp',
  'recovery_code',
  'backup_code',
  'mfa_code',
  'two_factor_code',
  'verification_code',
  'private_key',
  'app_key',
  'encryption_key',
  'signing_key',
  'master_key',
  'keystore',
  'service_account',
  'certificate_base64',
  'p12',
  'pfx',
  'jks',
  'credit_card',
  'card_number',
  'cvv',
  'cvc',
  'ssn',
]

export type ScrubPattern = string | RegExp

export type LogProcessor = (record: LogRecord) => LogRecord | null | undefined | void

export interface ScrubOptions {
  /** Extra keys/patterns to scrub in addition to the global set. */
  extraKeys?: readonly ScrubPattern[]
  /** Replacement string for redacted values. Defaults to `'[REDACTED]'`. */
  replacement?: string
}

let scrubbingEnabled = true
const customScrubKeys: ScrubPattern[] = []
let scrubPathPatterns: RegExp[] = []
const globalProcessors: LogProcessor[] = []

function normalizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase()
}

const DEFAULT_NORMALIZED_KEYS = new Set(DEFAULT_SCRUB_KEYS.map(normalizeKey))
const DEFAULT_WORD_TOKENS = new Set([
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'secret',
  'token',
  'apikey',
  'authorization',
  'cookie',
  'csrf',
  'xsrf',
  'jwt',
  'signature',
  'otp',
  'totp',
  'hotp',
  'cvv',
  'cvc',
  'ssn',
  'keystore',
  'p12',
  'pfx',
  'jks',
])
const DEFAULT_COMPOUND_PHRASES = [
  'api_key',
  'private_key',
  'credit_card',
  'set_cookie',
  'access_token',
  'refresh_token',
  'current_password',
  'password_confirmation',
]

/**
 * Names of more than one word, matched only where those words stand together
 * in a key: `x_session_id` holds a session id, `session_idle_timeout` and
 * `card_brand` hold nothing secret.
 */
const DEFAULT_SEGMENT_PHRASES = [
  'session_id',
  'recovery_code',
  'recovery_codes',
  'backup_code',
  'backup_codes',
  'mfa_code',
  'two_factor_code',
  'verification_code',
  'app_key',
  'encryption_key',
  'signing_key',
  'master_key',
  'service_account',
  'certificate_base64',
  'card_number',
].map(phrase => `_${phrase}_`)

/** Keys that hold several secrets, unless the value is a count (`total_tokens: 1200`). */
const PLURAL_WORD_TOKENS = new Set(['passwords', 'passphrases', 'secrets', 'tokens', 'apikeys', 'cookies', 'jwts', 'signatures', 'otps', 'credentials'])
const PLURAL_SEGMENT_PHRASES = ['_api_keys_', '_private_keys_', '_signing_keys_', '_encryption_keys_', '_session_ids_', '_credit_cards_', '_card_numbers_']

function isCount(value: unknown): boolean {
  return value === null || value === undefined || typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean'
    || (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value))
}

/** Whether to redact this value under this key: `isSensitiveKey`, and plural keys that hold secrets rather than a count. */
function isSensitiveEntry(key: string, value: unknown, extraKeys?: readonly ScrubPattern[]): boolean {
  if (isSensitiveKey(key, extraKeys))
    return true
  if (isCount(value))
    return false

  const segments = normalizeKey(key).split('_').filter(Boolean)
  const bounded = `_${segments.join('_')}_`
  return segments.some(segment => PLURAL_WORD_TOKENS.has(segment)) || PLURAL_SEGMENT_PHRASES.some(phrase => bounded.includes(phrase))
}

/**
 * Check whether an object key should be scrubbed based on default + custom scrub rules,
 * and the fields models registered (see `./sensitive-fields`).
 */
export function isSensitiveKey(key: string, extraKeys?: readonly ScrubPattern[]): boolean {
  if (!key) return false

  const normalized = normalizeKey(key)

  if (DEFAULT_NORMALIZED_KEYS.has(normalized) || isScrubField(key))
    return true

  const segments = normalized.split('_').filter(Boolean)

  for (const seg of segments) {
    if (DEFAULT_WORD_TOKENS.has(seg))
      return true
  }

  const bounded = `_${segments.join('_')}_`

  for (const phrase of DEFAULT_SEGMENT_PHRASES) {
    if (bounded.includes(phrase))
      return true
  }

  for (const phrase of DEFAULT_COMPOUND_PHRASES) {
    if (normalized.includes(phrase))
      return true
  }

  const checkCustom = (patterns: readonly ScrubPattern[]): boolean => {
    for (const pattern of patterns) {
      if (pattern instanceof RegExp) {
        if (pattern.global || pattern.sticky)
          pattern.lastIndex = 0
        if (pattern.test(key))
          return true

        if (pattern.global || pattern.sticky)
          pattern.lastIndex = 0
        if (pattern.test(normalized))
          return true
      }
      else if (typeof pattern === 'string' && pattern.length > 0) {
        const normPattern = normalizeKey(pattern)
        if (normalized === normPattern || segments.includes(normPattern) || normalized.includes(normPattern))
          return true
      }
    }

    return false
  }

  if (customScrubKeys.length > 0 && checkCustom(customScrubKeys))
    return true

  if (extraKeys && extraKeys.length > 0 && checkCustom(extraKeys))
    return true

  return false
}

const MAX_SCRUB_DEPTH = 16
const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const scrubbedErrorOriginals = new WeakMap<Error, Error>()

/**
 * Recover the original Error instance behind one or more scrubbed clones.
 *
 * Used so error-reporter deduplication still recognizes an Error as the same
 * failure after scrubbing has cloned it to redact secrets.
 */
export function originalErrorOf(error: Error): Error {
  let current = error
  let depth = 0

  while (depth < MAX_SCRUB_DEPTH) {
    const parent = scrubbedErrorOriginals.get(current)
    if (!parent || parent === current)
      break

    current = parent
    depth++
  }

  return current
}

const INLINE_SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp, replace: string }> = [
  // PEM private key blocks (multi-line or dotenv-escaped `\n` single-line)
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replace: '[REDACTED]' },
  // Inline dotenvx / desktop private key tokens and DOTENV_PRIVATE_KEY assignments
  { pattern: /\b(DOTENV_PRIVATE_KEY(?:_[A-Z0-9_]+)?\s*=\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'&;\r\n]+)/g, replace: '$1[REDACTED]' },
  { pattern: /\b(?:x25519|ed25519)-private:[A-Za-z0-9_-]+/g, replace: '[REDACTED]' },
  // Authorization Bearer / Basic credentials in free-form strings
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi, replace: '$1 [REDACTED]' },
  // Tokens their issuer gives a recognizable shape: OpenAI, Anthropic, Stripe, GitHub, GitLab, Slack, npm, Google, and JWTs
  { pattern: /\b(?:sk-[A-Za-z0-9_-]{16,}|[sr]k_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9+/=]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{30,}|AIza[\w-]{30,}|eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]+)/g, replace: '[REDACTED]' },
  // URL userinfo credentials (e.g. https://user:pass@host, and redis://:pass@host, which has no user)
  { pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^/@\s:]*):([^/@\s]+)@/gi, replace: '$1$2:[REDACTED]@' },
  // Sensitive query-string parameters
  { pattern: /([?&](?:token|api_?key|access_?token|refresh_?token|secret|password|passwd|auth|authorization|signature|sig|key)=)([^&#\s]+)/gi, replace: '$1[REDACTED]' },
]

/** A query parameter inside a string: `?name=value` or `&name=value`. */
const QUERY_PARAMETER = /([?&])([^=&#\s]+)=([^&#\s"'<>]+)/g

/**
 * `"name": "value"` in JSON, with a string, number or list as the value. The
 * second form is JSON held as a string inside other JSON, quotes escaped.
 */
const JSON_MEMBERS = [
  /(\\")([\w.[\]-]{1,80})\\"(\s*:\s*)(\\"(?:\\\\\\"|\\[^"]|[^\\"])*\\"|\[[^\]]*\]|-?\d[\d.]*)/g,
  /(["'])([\w.[\]-]{1,80})\1(\s*:\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\[[^\]]*\]|-?\d[\d.]*)/g,
]

/** `name=value`, `name = 'value'`, `Name: value` and `name: 'value'` in free text. */
const NAMED_VALUE = /(?<![\w.?&[\]/-])([A-Za-z_][\w.[\]-]{0,79})([ \t]*=(?![=>~])[ \t]*|:[ \t]*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s"'`,;&<>(){}]+)/g

const CREDENTIAL_HEADER = /(?<![\w-])((?:proxy-)?authorization|set-cookie2?|cookie)(\s*:[ \t]*)([^\r\n"'\\]+)/gi

/**
 * A credential written after its name in free text. A sentence can put a colon
 * after the same words (`Invalid token: jwt malformed`), so an unquoted value
 * counts when it looks generated or is all that is left on the line.
 */
function namesCredential(separator: string, value: string, rest: string): boolean {
  if (/^["']/.test(value) || separator === '=')
    return true

  return /\d/.test(value) || value.length >= 16 || /^\s*(?:[\r\n,;)}\]]|$)/.test(rest)
}

function scrubNamedValues(input: string, replacement: string, extraKeys?: readonly ScrubPattern[]): string {
  const plain = (name: string) => name.replace(/[[\].]+/g, '_')
  let out = input

  if (out.includes(':')) {
    out = out.replace(CREDENTIAL_HEADER, (match, name: string, separator: string, value: string) => {
      if (/cookie/i.test(name))
        return value.includes('=') ? `${name}${separator}${replacement}` : match

      return value.includes(replacement) ? match : /^\S+(?:\s+\S*[\d=]\S*)*\s*$/.test(value) ? `${name}${separator}${replacement}` : match
    })
    for (const member of JSON_MEMBERS) {
      out = out.replace(member, (match, quote: string, name: string, separator: string, value: string) => {
        const bare = value.replace(/^\\?["']|\\?["']$/g, '')
        if (bare === replacement || !isSensitiveEntry(plain(name), bare, extraKeys))
          return match

        return `${quote}${name}${quote}${separator}${quote}${replacement}${quote}`
      })
    }
  }

  if (!out.includes('=') && !out.includes(':'))
    return out

  return out.replace(NAMED_VALUE, (match, name: string, separator: string, value: string, offset: number) => {
    const bare = value.replace(/^["']|["']$/g, '')
    if (bare.startsWith(replacement) || /^(?:Bearer|Basic)$/i.test(bare) || !isSensitiveEntry(plain(name), bare, extraKeys))
      return match
    if (!namesCredential(separator, value, out.slice(offset + match.length)))
      return match

    const quote = /^["']/.test(value) ? value[0] : ''
    return `${name}${separator}${quote}${replacement}${quote}`
  })
}

function scrubString(input: string, replacement: string, extraKeys?: readonly ScrubPattern[]): string {
  let out = input

  for (const pattern of scrubPathPatterns) {
    out = out.replace(pattern, (_match, boundary: string, prefix: string) => `${boundary}${prefix}${replacement}`)
  }

  for (const { pattern, replace } of INLINE_SECRET_PATTERNS) {
    pattern.lastIndex = 0

    if (pattern.test(out)) {
      pattern.lastIndex = 0
      out = out.replace(pattern, replacement === REDACTED_VALUE ? replace : replace.replace('[REDACTED]', replacement))
    }
  }
  // Any other query parameter is judged by the rules for a key
  // (stacksjs/stacks#3612): `client_secret`, `X-Amz-Signature`,
  // `user[password]`, and the keys and fields the app adds.
  if (out.includes('='))
    out = out.replace(QUERY_PARAMETER, (pair, separator: string, name: string) => isSensitiveKey(name.replace(/[[\].]+/g, '_'), extraKeys) ? `${separator}${name}=${replacement}` : pair)
  return scrubNamedValues(out, replacement, extraKeys)
}

function scrubError(err: Error, seen: WeakSet<object>, options: ScrubOptions, depth: number): Error {
  const replacement = options.replacement ?? REDACTED_VALUE
  const keys = Object.keys(err)
  const hasCause = err.cause !== undefined
  const scrubbedMessage = scrubString(err.message, replacement, options.extraKeys)
  const messageChanged = scrubbedMessage !== err.message
  const scrubbedStack = err.stack ? scrubString(err.stack, replacement, options.extraKeys) : undefined
  const stackChanged = scrubbedStack !== err.stack

  if (keys.length === 0 && !hasCause && !messageChanged && !stackChanged)
    return err

  let hasSensitive = messageChanged || stackChanged || (hasCause && typeof err.cause === 'object' && err.cause !== null) || (hasCause && typeof err.cause === 'string' && scrubString(err.cause, replacement, options.extraKeys) !== err.cause)

  if (!hasSensitive) {
    for (const key of keys) {
      const val = (err as unknown as Record<string, unknown>)[key]

      if (isSensitiveEntry(key, val, options.extraKeys)) {
        hasSensitive = true
        break
      }

      if (val && typeof val === 'object') {
        hasSensitive = true
        break
      }

      if (typeof val === 'string' && scrubString(val, replacement, options.extraKeys) !== val) {
        hasSensitive = true
        break
      }
    }
  }

  if (!hasSensitive)
    return err

  const scrubbedCause = hasCause ? scrubInner(err.cause, seen, options, depth + 1) : undefined
  const cloned = new Error(scrubbedMessage, hasCause ? { cause: scrubbedCause } : undefined)
  cloned.name = err.name
  if (scrubbedStack)
    cloned.stack = scrubbedStack

  for (const key of keys) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key))
      continue

    const val = (err as unknown as Record<string, unknown>)[key]
    ;(cloned as unknown as Record<string, unknown>)[key] = isSensitiveEntry(key, val, options.extraKeys)
      ? replacement
      : scrubInner(val, seen, options, depth + 1)
  }

  scrubbedErrorOriginals.set(cloned, err)
  return cloned
}

function scrubInner(value: unknown, seen: WeakSet<object>, options: ScrubOptions, depth = 0): unknown {
  const replacement = options.replacement ?? REDACTED_VALUE

  if (typeof value === 'string')
    return scrubString(value, replacement, options.extraKeys)

  if (value === null || value === undefined || typeof value !== 'object')
    return value

  if (value instanceof Date || value instanceof RegExp)
    return value

  if (depth > MAX_SCRUB_DEPTH)
    return '[MaxDepth]'

  if (seen.has(value))
    return '[Circular]'

  if (value instanceof Error) {
    seen.add(value)

    try {
      return scrubError(value, seen, options, depth)
    }
    finally {
      seen.delete(value)
    }
  }

  if (Array.isArray(value)) {
    seen.add(value)

    try {
      return value.map(item => scrubInner(item, seen, options, depth + 1))
    }
    finally {
      seen.delete(value)
    }
  }

  if (typeof Headers !== 'undefined' && value instanceof Headers) {
    const out: Record<string, unknown> = {}
    value.forEach((val, key) => {
      if (PROTOTYPE_POLLUTION_KEYS.has(key))
        return

      out[key] = isSensitiveEntry(key, val, options.extraKeys) ? replacement : scrubString(val, replacement, options.extraKeys)
    })
    return out
  }

  if (value instanceof URLSearchParams) {
    const out: Record<string, unknown> = {}
    value.forEach((val, key) => {
      if (PROTOTYPE_POLLUTION_KEYS.has(key))
        return

      out[key] = isSensitiveEntry(key, val, options.extraKeys) ? replacement : scrubString(val, replacement, options.extraKeys)
    })
    return out
  }

  if (value instanceof Map) {
    seen.add(value)

    try {
      const out: Record<string, unknown> = {}

      for (const [rawKey, val] of value.entries()) {
        const key = String(rawKey)
        if (PROTOTYPE_POLLUTION_KEYS.has(key))
          continue

        out[key] = isSensitiveEntry(key, val, options.extraKeys)
          ? replacement
          : scrubInner(val, seen, options, depth + 1)
      }

      return out
    }
    finally {
      seen.delete(value)
    }
  }

  if (value instanceof Set) {
    seen.add(value)

    try {
      return [...value].map(item => scrubInner(item, seen, options, depth + 1))
    }
    finally {
      seen.delete(value)
    }
  }

  const proto = Object.getPrototypeOf(value)

  if (proto !== Object.prototype && proto !== null) {
    // Scrub class instances (ORM models, DTOs, etc.) via toJSON() or enumerable own properties
    // instead of returning them unredacted.
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
      return value

    seen.add(value)

    try {
      const toJson = (value as { toJSON?: () => unknown }).toJSON

      if (typeof toJson === 'function') {
        try {
          const json = toJson.call(value)
          if (json !== value)
            return scrubInner(json, seen, options, depth + 1)
        }
        catch {
          // Fall through to own enumerable properties
        }
      }

      const entries = Object.entries(value as Record<string, unknown>)
      if (entries.length === 0)
        return value

      const out: Record<string, unknown> = {}

      for (const [key, val] of entries) {
        if (PROTOTYPE_POLLUTION_KEYS.has(key))
          continue

        out[key] = isSensitiveEntry(key, val, options.extraKeys)
          ? replacement
          : scrubInner(val, seen, options, depth + 1)
      }

      return out
    }
    finally {
      seen.delete(value)
    }
  }

  seen.add(value)

  try {
    const out: Record<string, unknown> = {}

    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (PROTOTYPE_POLLUTION_KEYS.has(key))
        continue

      out[key] = isSensitiveEntry(key, val, options.extraKeys)
        ? replacement
        : scrubInner(val, seen, options, depth + 1)
    }

    return out
  }
  finally {
    seen.delete(value)
  }
}

/**
 * Deeply scrub sensitive keys from objects, arrays, and Error extras,
 * handling circular references safely without mutating the input.
 */
export function scrubValue<T>(value: T, options: ScrubOptions = {}): T {
  return scrubInner(value, new WeakSet<object>(), options, 0) as T
}

// Expose the active scrubber on `globalThis` so `@stacksjs/error-handling/bughq`
// can scrub per-request tags/user with `config.logging.scrub.keys` and runtime
// `addScrubKeys()` without introducing a circular package dependency (#3716).
;(globalThis as Record<symbol, unknown>)[Symbol.for('stacks.logging.scrubValue')] = (
  value: unknown,
  extraKeys?: readonly ScrubPattern[],
): unknown => {
  if (!scrubbingEnabled)
    return value

  return scrubValue(value, extraKeys && extraKeys.length > 0 ? { extraKeys } : undefined)
}

/**
 * Scrub a structured `LogRecord` (its `message`, `context`, and `args`) when scrubbing is enabled.
 */
export function scrubRecord(record: LogRecord, forceScrub?: boolean): LogRecord {
  const shouldScrub = forceScrub ?? scrubbingEnabled
  if (!shouldScrub)
    return record

  return {
    ...record,
    message: scrubValue(record.message),
    args: record.args.map(arg => scrubValue(arg)),
    ...(record.context ? { context: scrubValue(record.context) } : {}),
  }
}

/** `scrub` in config/logging.ts, read the way the logger applies it. */
export interface ScrubSettings {
  /** False only when the config says `enabled: false`. */
  enabled: boolean
  /** The keys the config adds that the logger can use. */
  keys: ScrubPattern[]
  /** Literal URL path prefixes whose next segment the logger redacts. */
  pathPrefixes: string[]
  /** What the config lists that the logger cannot use, described. A value under it is not redacted. */
  ignored: string[]
}

function described(value: unknown): string {
  if (typeof value === 'string')
    return JSON.stringify(value)
  if (value === null || typeof value !== 'object')
    return String(value)

  return Array.isArray(value) ? 'a list' : 'an object'
}

/**
 * What `scrub` in config/logging.ts asks for (stacksjs/stacks#3612). The
 * logger applies exactly this, and `buddy compliance:check` reports it: a key
 * that is neither a non-empty string nor a RegExp, or a `keys` that is not a
 * list, is skipped, so it lands in `ignored`.
 */
export function readScrubSettings(scrub: unknown): ScrubSettings {
  const settings: ScrubSettings = { enabled: true, keys: [], pathPrefixes: [], ignored: [] }
  if (!scrub || typeof scrub !== 'object')
    return settings

  const { enabled, keys, pathPrefixes } = scrub as { enabled?: unknown, keys?: unknown, pathPrefixes?: unknown }
  if (enabled === false)
    settings.enabled = false

  if (Array.isArray(keys)) {
    for (const key of keys) {
      if (key instanceof RegExp || (typeof key === 'string' && key.length > 0))
        settings.keys.push(key)
      else
        settings.ignored.push(described(key))
    }
  }
  else if (keys !== undefined) {
    settings.ignored.push(`keys: ${described(keys)}`)
  }

  if (Array.isArray(pathPrefixes)) {
    for (const prefix of pathPrefixes) {
      if (typeof prefix === 'string' && /^\/(?:[\w.~-]+\/)*[\w.~-]+\/?$/.test(prefix))
        settings.pathPrefixes.push(prefix.endsWith('/') ? prefix : `${prefix}/`)
      else
        settings.ignored.push(`pathPrefixes: ${described(prefix)}`)
    }
  }
  else if (pathPrefixes !== undefined) {
    settings.ignored.push(`pathPrefixes: ${described(pathPrefixes)}`)
  }

  return settings
}

export function setScrubPathPrefixes(prefixes: readonly string[]): void {
  // Mask the deeper credential before a shorter prefix can hide its location.
  scrubPathPatterns = [...new Set(prefixes)].sort((a, b) => b.length - a.length).map((prefix) => {
    const encodedPrefix = [...prefix].map((character) => {
      if (character === '/')
        return '/'

      const literal = character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return `(?:${literal}|%${character.charCodeAt(0).toString(16)})`
    }).join('')
    // Accept a pathname or a URL in a message without matching a nested path.
    return new RegExp(`(^|[\\s"'(<>=]|://[^/\\s"'<>]+)(${encodedPrefix})[^/?#\\s"'<>]+`, 'gi')
  })
}

/**
 * Add custom sensitive key names or RegExp patterns to scrub globally.
 */
export function addScrubKeys(...keys: ScrubPattern[]): void {
  for (const key of keys) {
    if (key instanceof RegExp || (typeof key === 'string' && key.length > 0)) {
      customScrubKeys.push(key)
    }
  }
}

/**
 * Reset custom scrub keys (keeps default keys intact). Primarily for tests.
 */
export function resetScrubKeys(): void {
  customScrubKeys.length = 0
}

/**
 * Return all active scrub keys (default + custom).
 */
export function getScrubKeys(): ReadonlyArray<ScrubPattern> {
  return [...DEFAULT_SCRUB_KEYS, ...customScrubKeys]
}

/**
 * Enable or disable sensitive-key scrubbing globally.
 */
export function setScrubbing(enabled: boolean): void {
  scrubbingEnabled = enabled
}

/**
 * Whether global sensitive-key scrubbing is currently enabled.
 */
export function isScrubbingEnabled(): boolean {
  return scrubbingEnabled
}

/**
 * Register a global log record processor invoked before delivery.
 * Returns a function that unregisters the processor.
 */
export function addProcessor(fn: LogProcessor): () => void {
  globalProcessors.push(fn)
  return () => {
    const idx = globalProcessors.indexOf(fn)
    if (idx !== -1)
      globalProcessors.splice(idx, 1)
  }
}

/**
 * Remove all global log processors.
 */
export function clearProcessors(): void {
  globalProcessors.length = 0
}

/**
 * Return a copy of registered global log processors.
 */
export function getProcessors(): readonly LogProcessor[] {
  return [...globalProcessors]
}

/**
 * Run all global processors (followed by any channel-specific processors) on a record.
 * Returning `null` from a processor drops the record.
 */
export function runProcessors(
  record: LogRecord,
  extraProcessors?: readonly LogProcessor[],
): LogRecord | null {
  let current: LogRecord = record
  const pipeline = extraProcessors && extraProcessors.length > 0
    ? [...globalProcessors, ...extraProcessors]
    : globalProcessors

  for (const processor of pipeline) {
    try {
      const next = processor(current)
      if (next === null)
        return null

      if (next && typeof next === 'object')
        current = next
    }
    catch {
      // A failing processor must not drop logging or crash the caller.
    }
  }

  return current
}
