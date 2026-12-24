export type StrictQueryErrorCode = 'UNKNOWN_PARAM' | 'DUPLICATE_PARAM' | 'INVALID_INTEGER'

export class StrictQueryError extends Error {
  readonly code: StrictQueryErrorCode
  readonly parameter: string

  constructor(code: StrictQueryErrorCode, parameter: string, message: string) {
    super(message)
    this.name = 'StrictQueryError'
    this.code = code
    this.parameter = parameter
  }
}

export interface StrictIntegerParamOptions {
  /** Parameter name for diagnostic error messages. */
  name: string
  /** Inclusive lower bound. Default: `Number.MIN_SAFE_INTEGER`. */
  min?: number
  /** Inclusive upper bound. Default: `Number.MAX_SAFE_INTEGER`. */
  max?: number
  /** Value returned when `raw` is `undefined`. If omitted, `undefined` throws. */
  fallback?: number
}

/**
 * Parse a URL's query string against an explicit allowlist of keys, rejecting
 * any unknown or duplicate parameter names with {@link StrictQueryError}.
 */
export function parseStrictQuery(url: string | URL, allowedKeys: readonly string[]): Record<string, string> {
  const parsed = typeof url === 'string' ? new URL(url) : url
  const allowed = new Set(allowedKeys)
  const values: Record<string, string> = Object.create(null)
  for (const [key, value] of parsed.searchParams.entries()) {
    if (!allowed.has(key))
      throw new StrictQueryError('UNKNOWN_PARAM', key, `Unexpected query parameter "${key}"`)
    if (Object.prototype.hasOwnProperty.call(values, key))
      throw new StrictQueryError('DUPLICATE_PARAM', key, `Duplicate query parameter "${key}"`)
    values[key] = value
  }
  return values
}

/**
 * Parse a strict base-10 integer query parameter with explicit bounds.
 * Rejects empty strings, whitespace, decimals, hex, and scientific notation.
 */
export function parseStrictIntegerParam(raw: string | undefined, options: StrictIntegerParamOptions): number {
  const { name, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER, fallback } = options
  if (raw === undefined) {
    if (fallback !== undefined)
      return fallback
    throw new StrictQueryError('INVALID_INTEGER', name, `Missing required integer parameter "${name}"`)
  }
  if (!/^-?\d+$/.test(raw))
    throw new StrictQueryError('INVALID_INTEGER', name, `Invalid integer parameter "${name}"`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new StrictQueryError('INVALID_INTEGER', name, `Integer parameter "${name}" out of range`)
  return value
}
