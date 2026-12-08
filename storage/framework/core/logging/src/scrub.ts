import type { LogRecord } from '@stacksjs/types'

export const REDACTED_VALUE = '[REDACTED]'

export const DEFAULT_SCRUB_KEYS: readonly string[] = [
  'password',
  'password_confirmation',
  'current_password',
  'secret',
  'token',
  'access_token',
  'refresh_token',
  'api_key',
  'apikey',
  'authorization',
  'cookie',
  'set-cookie',
  'private_key',
  'credit_card',
  'cvv',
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
  'secret',
  'token',
  'apikey',
  'authorization',
  'cookie',
  'cvv',
  'ssn',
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
 * Check whether an object key should be scrubbed based on default + custom scrub rules.
 */
export function isSensitiveKey(key: string, extraKeys?: readonly ScrubPattern[]): boolean {
  if (!key) return false
  const normalized = normalizeKey(key)

  if (DEFAULT_NORMALIZED_KEYS.has(normalized))
    return true

  const segments = normalized.split('_').filter(Boolean)
  for (const seg of segments) {
    if (DEFAULT_WORD_TOKENS.has(seg))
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

const INLINE_SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp, replace: string }> = [
  // Authorization Bearer / Basic credentials in free-form strings
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi, replace: '$1 [REDACTED]' },
  // URL userinfo credentials (e.g. https://user:pass@host)
  { pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^/@\s:]+):([^/@\s]+)@/gi, replace: '$1$2:[REDACTED]@' },
  // Sensitive query-string parameters
  { pattern: /([?&](?:token|api_?key|access_?token|refresh_?token|secret|password|passwd|auth|authorization|signature|sig|key)=)([^&#\s]+)/gi, replace: '$1[REDACTED]' },
]

function scrubString(input: string, replacement: string): string {
  let out = input
  for (const { pattern, replace } of INLINE_SECRET_PATTERNS) {
    pattern.lastIndex = 0
    if (pattern.test(out)) {
      pattern.lastIndex = 0
      out = out.replace(pattern, replacement === REDACTED_VALUE ? replace : replace.replace('[REDACTED]', replacement))
    }
  }
  return out
}

function scrubError(err: Error, seen: WeakSet<object>, options: ScrubOptions, depth: number): Error {
  const replacement = options.replacement ?? REDACTED_VALUE
  const keys = Object.keys(err)
  const hasCause = err.cause !== undefined
  const scrubbedMessage = scrubString(err.message, replacement)
  const messageChanged = scrubbedMessage !== err.message
  const scrubbedStack = err.stack ? scrubString(err.stack, replacement) : undefined
  const stackChanged = scrubbedStack !== err.stack

  if (keys.length === 0 && !hasCause && !messageChanged && !stackChanged)
    return err

  let hasSensitive = messageChanged || stackChanged || (hasCause && typeof err.cause === 'object' && err.cause !== null) || (hasCause && typeof err.cause === 'string' && scrubString(err.cause, replacement) !== err.cause)
  if (!hasSensitive) {
    for (const key of keys) {
      if (isSensitiveKey(key, options.extraKeys)) {
        hasSensitive = true
        break
      }
      const val = (err as unknown as Record<string, unknown>)[key]
      if (val && typeof val === 'object') {
        hasSensitive = true
        break
      }
      if (typeof val === 'string' && scrubString(val, replacement) !== val) {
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
    ;(cloned as unknown as Record<string, unknown>)[key] = isSensitiveKey(key, options.extraKeys)
      ? replacement
      : scrubInner(val, seen, options, depth + 1)
  }

  return cloned
}

function scrubInner(value: unknown, seen: WeakSet<object>, options: ScrubOptions, depth = 0): unknown {
  const replacement = options.replacement ?? REDACTED_VALUE

  if (typeof value === 'string')
    return scrubString(value, replacement)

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
      out[key] = isSensitiveKey(key, options.extraKeys) ? replacement : scrubString(val, replacement)
    })
    return out
  }

  if (value instanceof URLSearchParams) {
    const out: Record<string, unknown> = {}
    value.forEach((val, key) => {
      if (PROTOTYPE_POLLUTION_KEYS.has(key))
        return
      out[key] = isSensitiveKey(key, options.extraKeys) ? replacement : scrubString(val, replacement)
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
        out[key] = isSensitiveKey(key, options.extraKeys)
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
        out[key] = isSensitiveKey(key, options.extraKeys)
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
      out[key] = isSensitiveKey(key, options.extraKeys)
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
