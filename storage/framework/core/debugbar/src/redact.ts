/**
 * Everything the debugbar records passes through here before it is written,
 * because a record sits on disk and is served to a browser. Redaction is by
 * name where there is a name (a header, a field, a query parameter) and by
 * shape where there is not (a bound value in a statement).
 */

export const REDACTED = '[redacted]'

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-csrf-token',
  'x-xsrf-token',
  'x-api-key',
  'x-auth-token',
  'x-debugbar-token',
])

const SENSITIVE_WORDS = new Set([
  'password',
  'passwd',
  'passphrase',
  'pwd',
  'secret',
  'secrets',
  'token',
  'tokens',
  'key',
  'keys',
  'apikey',
  'authorization',
  'auth',
  'credential',
  'credentials',
  'signature',
  'cookie',
  'cookies',
  'session',
  'csrf',
  'xsrf',
  'dsn',
  'otp',
  'pin',
  'cvv',
  'cvc',
  'ssn',
])

const wordCache = new Map<string, boolean>()

/** Whether a field, header or parameter name says its value is a secret. */
export function isSensitiveName(name: string): boolean {
  const known = wordCache.get(name)
  if (known !== undefined)
    return known

  // `apiKey`, `api_key`, `API-KEY` and `stripe.secretKey` all split to words.
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
  const sensitive = words.some(word => SENSITIVE_WORDS.has(word))
    || /password|secret|token|apikey/i.test(name)
  if (wordCache.size < 2000)
    wordCache.set(name, sensitive)
  return sensitive
}

/**
 * Whether a bare value looks like a credential: a password hash, a JWT, or a
 * long opaque token. For bound statement values, which carry no name.
 */
export function looksLikeSecret(value: string): boolean {
  if (value.length < 20)
    return false
  if (/^\$(?:2[aby]|argon2(?:id|i|d)|scrypt|pbkdf2)[$-]/.test(value))
    return true
  if (/^eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*$/.test(value))
    return true
  if (/^(?:sk|pk|rk|whsec|ghp|gho|xox[abp])[-_][\w-]{16,}$/.test(value))
    return true
  return value.length >= 40 && /^[a-f0-9]+$/i.test(value)
}

export function redactHeaders(headers: Headers | undefined | null): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers)
    return out
  headers.forEach((value, name) => {
    const lower = name.toLowerCase()
    out[lower] = SENSITIVE_HEADERS.has(lower) || isSensitiveName(lower) ? REDACTED : truncate(value, 2000)
  })
  return out
}

/** The names of the cookies a request carried. Never their values. */
export function cookieNames(header: string | null | undefined): string[] {
  if (!header)
    return []
  const names: string[] = []
  for (const part of header.split(';')) {
    const name = part.split('=', 1)[0]?.trim()
    if (name)
      names.push(name)
  }
  return names
}

export function redactQuery(params: URLSearchParams): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const name of new Set(params.keys())) {
    const values = isSensitiveName(name)
      ? [REDACTED]
      : params.getAll(name).map(value => looksLikeSecret(value) ? REDACTED : truncate(value, 500))
    Object.defineProperty(out, name, {
      value: values.length === 1 ? values[0]! : values,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return out
}

/** `/reset?token=abc&page=2` to `/reset?token=[redacted]&page=2`. */
export function redactUrl(url: URL): string {
  if (!url.search)
    return url.pathname
  const parts: string[] = []
  for (const [name, value] of url.searchParams) {
    const shown = isSensitiveName(name) || looksLikeSecret(value) ? REDACTED : value
    parts.push(`${encodeURIComponent(name)}=${shown === REDACTED ? REDACTED : encodeURIComponent(shown)}`)
  }
  return `${url.pathname}?${parts.join('&')}`
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}... (${value.length} chars)` : value
}

export interface RedactOptions {
  maxDepth?: number
  maxKeys?: number
  maxItems?: number
  maxString?: number
}

/**
 * A JSON-safe copy of `value` with secrets replaced and size bounded.
 *
 * Bounded because the things passed in are arbitrary application data: an
 * event payload holding a model with every relation loaded, a log call handed
 * a request. A record must stay small enough to write and to read.
 */
export function redact(value: unknown, options: RedactOptions = {}): unknown {
  const limits = {
    maxDepth: options.maxDepth ?? 6,
    maxKeys: options.maxKeys ?? 60,
    maxItems: options.maxItems ?? 60,
    maxString: options.maxString ?? 2000,
  }
  return copy(value, limits, 0, new WeakSet())
}

function copy(value: unknown, limits: Required<RedactOptions>, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined)
    return value ?? null
  switch (typeof value) {
    case 'string':
      return looksLikeSecret(value) ? REDACTED : truncate(value, limits.maxString)
    case 'number':
      return Number.isFinite(value) ? value : String(value)
    case 'boolean':
      return value
    case 'bigint':
      return `${value}n`
    case 'symbol':
      return value.toString()
    case 'function':
      return `[function ${value.name || 'anonymous'}]`
  }

  const object = value as object
  if (seen.has(object))
    return '[circular]'
  if (depth >= limits.maxDepth)
    return Array.isArray(object) ? `[array(${object.length})]` : '[object]'

  if (object instanceof Date)
    return Number.isNaN(object.getTime()) ? 'Invalid Date' : object.toISOString()
  if (object instanceof Error)
    return { name: object.name, message: truncate(object.message, limits.maxString) }
  if (object instanceof URL)
    return redactUrl(object)
  if (typeof Request !== 'undefined' && object instanceof Request)
    return `[Request ${object.method} ${safePath(object.url)}]`
  if (typeof Response !== 'undefined' && object instanceof Response)
    return `[Response ${object.status}]`
  if (ArrayBuffer.isView(object) || object instanceof ArrayBuffer)
    return `[binary ${(object as ArrayBufferLike).byteLength} bytes]`

  seen.add(object)
  try {
    if (Array.isArray(object)) {
      const items = object.slice(0, limits.maxItems).map(item => copy(item, limits, depth + 1, seen))
      if (object.length > limits.maxItems)
        items.push(`... ${object.length - limits.maxItems} more`)
      return items
    }
    if (object instanceof Map)
      return copy(Object.fromEntries([...object.entries()].slice(0, limits.maxKeys).map(([key, item]) => [String(key), item])), limits, depth, seen)
    if (object instanceof Set)
      return copy([...object], limits, depth, seen)

    // A model or any object that knows its own JSON form says what it is.
    const source = typeof (object as { toJSON?: unknown }).toJSON === 'function'
      ? safely(() => (object as { toJSON: () => unknown }).toJSON())
      : object
    if (source === null || typeof source !== 'object')
      return copy(source, limits, depth + 1, seen)
    if (source !== object && Array.isArray(source))
      return copy(source, limits, depth, seen)

    const out: Record<string, unknown> = {}
    let count = 0
    for (const key of Object.keys(source)) {
      if (count++ >= limits.maxKeys) {
        out['...'] = `${Object.keys(source).length - limits.maxKeys} more keys`
        break
      }
      const redactedVal = isSensitiveName(key)
        ? REDACTED
        : copy(safely(() => (source as Record<string, unknown>)[key]), limits, depth + 1, seen)
      Object.defineProperty(out, key, {
        value: redactedVal,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return out
  }
  finally {
    seen.delete(object)
  }
}

function safely<T>(read: () => T): T | string {
  try {
    return read()
  }
  catch {
    return '[unreadable]'
  }
}

function safePath(url: string): string {
  try {
    return new URL(url).pathname
  }
  catch {
    return ''
  }
}

/** Bound statement values: no names to go by, so judged by shape. */
export function redactBindings(params: readonly unknown[] | undefined): unknown[] {
  if (!params)
    return []
  return params.slice(0, 100).map((value) => {
    if (typeof value === 'string')
      return looksLikeSecret(value) ? REDACTED : truncate(value, 500)
    if (value === null || typeof value === 'number' || typeof value === 'boolean')
      return value
    if (typeof value === 'bigint')
      return `${value}n`
    if (value instanceof Date)
      return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
      return `[binary ${(value as ArrayBufferLike).byteLength} bytes]`
    return redact(value, { maxDepth: 3, maxString: 500 })
  })
}
