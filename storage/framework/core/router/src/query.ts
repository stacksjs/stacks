export type StrictQueryErrorCode = 'UNKNOWN_PARAM' | 'DUPLICATE_PARAM' | 'INVALID_INTEGER' | 'MALFORMED_QUERY'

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

function decodeStrictQueryComponent(raw: string, label: string): string {
  try {
    return decodeURIComponent(raw.replaceAll('+', ' '))
  }
  catch {
    throw new StrictQueryError('MALFORMED_QUERY', label, `Malformed percent-encoding in query ${label}`)
  }
}

/**
 * Parse a URL's query string against an explicit allowlist of keys, rejecting
 * bare `?`, empty segments (`&&` / trailing `&`), bare keys without `=`,
 * malformed percent escapes, unknown keys, or duplicate parameter names with
 * {@link StrictQueryError}.
 */
export function parseStrictQuery(url: string | URL, allowedKeys: readonly string[]): Record<string, string> {
  const rawUrl = typeof url === 'string' ? url : url.href
  const hashIndex = rawUrl.indexOf('#')
  const withoutHash = hashIndex === -1 ? rawUrl : rawUrl.slice(0, hashIndex)
  const queryIndex = withoutHash.indexOf('?')
  const values: Record<string, string> = Object.create(null)
  if (queryIndex === -1)
    return values

  const rawQuery = withoutHash.slice(queryIndex + 1)
  if (rawQuery.length === 0)
    throw new StrictQueryError('MALFORMED_QUERY', '', 'Empty query string is not allowed')

  const allowed = new Set(allowedKeys)

  for (const part of rawQuery.split('&')) {
    if (part.length === 0)
      throw new StrictQueryError('MALFORMED_QUERY', '', 'Empty query segment is not allowed')

    const eqIndex = part.indexOf('=')
    if (eqIndex === -1)
      throw new StrictQueryError('MALFORMED_QUERY', part, `Query parameter "${part}" must include "="`)

    const key = decodeStrictQueryComponent(part.slice(0, eqIndex), 'key')
    if (!allowed.has(key))
      throw new StrictQueryError('UNKNOWN_PARAM', key, `Unexpected query parameter "${key}"`)
    if (Object.prototype.hasOwnProperty.call(values, key))
      throw new StrictQueryError('DUPLICATE_PARAM', key, `Duplicate query parameter "${key}"`)

    values[key] = decodeStrictQueryComponent(part.slice(eqIndex + 1), key)
  }

  return values
}

/**
 * Parse a strict canonical base-10 integer query parameter with explicit bounds.
 * Rejects empty strings, leading zeros (`"01"`, `"-0"`), whitespace, decimals,
 * hex, and scientific notation.
 */
export function parseStrictIntegerParam(raw: string | undefined, options: StrictIntegerParamOptions): number {
  const { name, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER, fallback } = options

  if (raw === undefined) {
    if (fallback !== undefined)
      return fallback

    throw new StrictQueryError('INVALID_INTEGER', name, `Missing required integer parameter "${name}"`)
  }

  if (!/^(?:0|-?[1-9]\d*)$/.test(raw))
    throw new StrictQueryError('INVALID_INTEGER', name, `Invalid integer parameter "${name}"`)

  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new StrictQueryError('INVALID_INTEGER', name, `Integer parameter "${name}" out of range`)

  return value
}
