/**
 * Everything the debugbar records passes through here before it is written,
 * because a record sits on disk and is served to a browser. Redaction is by
 * name where there is a name (a header, a field, a query parameter) and by
 * shape where there is not (a bound value, log line, error message, or cache key).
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
  'card',
  'card_number',
  'cardnumber',
  'credit_card',
  'creditcard',
  'cc_number',
  'pan',
  'iban',
  'routing_number',
  'account_number',
  'security_code',
  'expiry',
  'exp_month',
  'exp_year',
])

const wordCache = new Map<string, boolean>()

/** Whether a field, header or parameter name says its value is a secret or sensitive financial/PII field. */
export function isSensitiveName(name: string): boolean {
  const known = wordCache.get(name)
  if (known !== undefined)
    return known

  // `apiKey`, `api_key`, `API-KEY`, `cardNumber`, and `stripe.secretKey` all split to words.
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)

  let sensitive = words.some(word => SENSITIVE_WORDS.has(word))
    || /password|secret|token|apikey|cardnumber|creditcard/i.test(name)

  if (!sensitive && words.length >= 2) {
    for (let i = 0; i < words.length - 1; i++) {
      const pair = `${words[i]}_${words[i + 1]}`

      if (SENSITIVE_WORDS.has(pair)) {
        sensitive = true
        break
      }
    }
  }

  if (wordCache.size < 2000)
    wordCache.set(name, sensitive)
  return sensitive
}

/** Validate a digit-only string using the Luhn checksum (for 13-19 digit payment card PANs). */
export function isLuhnValid(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19 || !/^\d+$/.test(digits))
    return false
  // Reject trivial all-same-digit sequences like 0000000000000000
  if (/^(\d)\1+$/.test(digits))
    return false

  let sum = 0
  let doubleNext = false

  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48

    if (doubleNext) {
      digit *= 2
      if (digit > 9)
        digit -= 9
    }

    sum += digit
    doubleNext = !doubleNext
  }

  return sum % 10 === 0
}

const URL_CREDENTIALS_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]{1,128}):([^/\s@]{1,256})@/gi
const BEARER_TOKEN_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi
const BASIC_AUTH_RE = /\b(Basic)\s+[A-Za-z0-9+/=]{6,}/gi
const KV_SECRET_RE = /\b(password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|dsn)\s*([=:])\s*("[^"\r\n]*"|'[^'\r\n]*'|[^\s,&;'"}\]]+)/gi
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*\b/g
const AWS_KEY_RE = /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{35}\b/g
const SENDGRID_KEY_RE = /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g
const STRIPE_KEY_RE = /\b(?:(?:sk|rk|pk)_(?:live|test)_[0-9A-Za-z]{16,}|whsec_[0-9A-Za-z]{16,})\b/g
const GITHUB_TOKEN_RE = /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{20,})\b/g
const PAN_CANDIDATE_RE = /(?<![0-9A-Za-z])(?:\d[ -]?){12,18}\d(?![0-9A-Za-z])/g

const DIGIT_RE = /\d/
const PAN_STRIP_RE = /[ -]/g
const SECRET_HASH_RE = /^\$(?:2[aby]|argon2(?:id|i|d)|scrypt|pbkdf2)[$-]/
const SECRET_JWT_RE = /^eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*$/
const SECRET_PREFIXED_KEY_RE = /^(?:sk|pk|rk|whsec|ghp|gho|ghu|ghs|ghr|xox[abp])[-_][\w-]{16,}$/
const SECRET_GITHUB_PAT_RE = /^github_pat_[0-9A-Za-z_]{20,}$/
const SECRET_AWS_RE = /^(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}$/
const SECRET_GOOGLE_RE = /^AIza[0-9A-Za-z_-]{35}$/
const SECRET_SENDGRID_RE = /^SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/
const SECRET_HEX_RE = /^[a-f0-9]+$/i

/**
 * Scrub credentials, API keys, JWTs, auth headers, URL userinfo, secret key=value
 * pairs, and Luhn-valid 13-19 digit PANs embedded anywhere inside arbitrary text.
 */
export function redactString(text: string): string {
  if (!text)
    return text

  let out = text
  if (out.includes('://') && out.includes('@'))
    out = out.replace(URL_CREDENTIALS_RE, `$1${REDACTED}@`)

  if (out.length >= 13 && (out.includes(' ') || out.includes('\t'))) {
    out = out
      .replace(BEARER_TOKEN_RE, `$1 ${REDACTED}`)
      .replace(BASIC_AUTH_RE, `$1 ${REDACTED}`)
  }

  if (out.includes('=') || out.includes(':'))
    out = out.replace(KV_SECRET_RE, `$1$2${REDACTED}`)
  if (out.includes('eyJ'))
    out = out.replace(JWT_RE, REDACTED)
  if (out.includes('AKIA') || out.includes('ASIA') || out.includes('ABIA') || out.includes('ACCA'))
    out = out.replace(AWS_KEY_RE, REDACTED)
  if (out.includes('AIza'))
    out = out.replace(GOOGLE_API_KEY_RE, REDACTED)
  if (out.includes('SG.'))
    out = out.replace(SENDGRID_KEY_RE, REDACTED)
  if (out.includes('_live_') || out.includes('_test_') || out.includes('whsec_'))
    out = out.replace(STRIPE_KEY_RE, REDACTED)
  if (out.includes('gh') || out.includes('github_pat_'))
    out = out.replace(GITHUB_TOKEN_RE, REDACTED)

  if (out.length >= 13 && DIGIT_RE.test(out)) {
    out = out.replace(PAN_CANDIDATE_RE, (candidate) => {
      const digits = candidate.replace(PAN_STRIP_RE, '')
      return isLuhnValid(digits) ? REDACTED : candidate
    })
  }

  return out
}

/**
 * Whether a bare value looks like a credential: a password hash, a JWT, an API key,
 * a Luhn-valid card PAN, or a long opaque hex token. For bound statement values
 * and unlabeled strings.
 */
export function looksLikeSecret(value: string): boolean {
  const len = value.length
  if (len < 13)
    return false

  const c0 = value.charCodeAt(0)

  if (len <= 24 && c0 >= 48 && c0 <= 57) {
    const digits = value.replace(PAN_STRIP_RE, '')
    if (digits.length >= 13 && digits.length <= 19 && isLuhnValid(digits))
      return true
  }

  if (len < 20)
    return false
  if (c0 === 36 && SECRET_HASH_RE.test(value))
    return true
  if (value.startsWith('eyJ') && SECRET_JWT_RE.test(value))
    return true
  if (SECRET_PREFIXED_KEY_RE.test(value))
    return true
  if (value.startsWith('github_pat_') && SECRET_GITHUB_PAT_RE.test(value))
    return true
  if (len === 20 && SECRET_AWS_RE.test(value))
    return true
  if (len === 39 && value.startsWith('AIza') && SECRET_GOOGLE_RE.test(value))
    return true
  if (value.startsWith('SG.') && SECRET_SENDGRID_RE.test(value))
    return true

  return len >= 40 && SECRET_HEX_RE.test(value)
}

export function redactHeaders(headers: Headers | undefined | null): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers)
    return out

  headers.forEach((value, name) => {
    const lower = name.toLowerCase()

    if (SENSITIVE_HEADERS.has(lower) || isSensitiveName(lower) || looksLikeSecret(value)) {
      out[lower] = REDACTED
    }
    else {
      out[lower] = truncate(redactString(value), 2000)
    }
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
      : params.getAll(name).map(value => looksLikeSecret(value) ? REDACTED : truncate(redactString(value), 500))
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
  const pathname = redactString(url.pathname)
  if (!url.search)
    return pathname

  const parts: string[] = []

  for (const [name, value] of url.searchParams) {
    const shown = isSensitiveName(name) || looksLikeSecret(value) ? REDACTED : redactString(value)
    parts.push(`${encodeURIComponent(name)}=${shown === REDACTED ? REDACTED : encodeURIComponent(shown)}`)
  }

  return `${pathname}?${parts.join('&')}`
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
      return looksLikeSecret(value) ? REDACTED : truncate(redactString(value), limits.maxString)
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
    return { name: object.name, message: truncate(redactString(object.message), limits.maxString) }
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
      return looksLikeSecret(value) ? REDACTED : truncate(redactString(value), 500)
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
