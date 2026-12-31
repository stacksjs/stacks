/**
 * Laravel-parity HTTP Client (`Http` facade, `PendingRequest`, `HttpResponse`,
 * `HttpRequest`, `ResponseSequence`, `Pool`).
 *
 * Features:
 * - Full faking & recording (`Http.fake`, `Http.fakeSequence`, `Http.response`,
 *   `Http.preventStrayRequests`, `Http.allowStrayRequests`, `Http.recorded`,
 *   `Http.assertSent`, `Http.assertNotSent`, `Http.assertSentCount`,
 *   `Http.assertNothingSent`, `Http.assertSentInOrder`, `Http.restore`)
 * - Concurrent request pools (`Http.pool`)
 * - Retries with fixed/dynamic backoff, `Retry-After` support, and custom predicates
 * - Request/response middleware & `beforeSending` hooks
 * - Timeouts, connect timeouts, redirects, auth, JSON/form/multipart attachments, `sink()`
 */

import { readFileSync } from 'node:fs'
import { DEFAULT_MAX_RETRY_AFTER_MS, retryAfterMilliseconds } from './retry-after'

export const HTTP_INTERCEPTOR_SYMBOL: unique symbol = Symbol.for('stacks.http.interceptor')

/** HTTP methods accepted by outbound HTTP client builders with literal autocomplete. */
export type HttpMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'HEAD'
  | 'OPTIONS'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

/** Common authentication schemes for `withToken(token, type)`. */
// eslint-disable-next-line ts/no-empty-object-type
export type HttpTokenType = 'Bearer' | 'Basic' | 'Token' | (string & {})

/** Common MIME media types for `Accept` and `Content-Type` headers with literal autocomplete. */
export type HttpContentType =
  | 'application/json'
  | 'application/xml'
  | 'application/x-www-form-urlencoded'
  | 'multipart/form-data'
  | 'application/octet-stream'
  | 'application/pdf'
  | 'text/plain'
  | 'text/html'
  | 'text/csv'
  | 'text/event-stream'
  | '*/*'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

/** Circuit breaker lifecycle states reported by `HttpCircuitBreakerOptions.onStateChange`. */
// eslint-disable-next-line ts/no-empty-object-type
export type HttpCircuitBreakerState = 'closed' | 'open' | 'half-open' | (string & {})

/** Standard HTTP status codes with numeric literal autocomplete while allowing any custom code. */
export type HttpStatusCode =
  | 100 | 101 | 102 | 103
  | 200 | 201 | 202 | 203 | 204 | 205 | 206 | 207 | 208 | 226
  | 300 | 301 | 302 | 303 | 304 | 307 | 308
  | 400 | 401 | 402 | 403 | 404 | 405 | 406 | 407 | 408 | 409 | 410
  | 411 | 412 | 413 | 414 | 415 | 416 | 417 | 418 | 421 | 422 | 423 | 424 | 425 | 426 | 428 | 429 | 431 | 451
  | 500 | 501 | 502 | 503 | 504 | 505 | 506 | 507 | 508 | 510 | 511
  // eslint-disable-next-line ts/no-empty-object-type
  | (number & {})

/** Standard HTTP request header names (literal subset). */
type KnownHttpRequestHeaderLiteral =
  | 'Accept'
  | 'Accept-Encoding'
  | 'Accept-Language'
  | 'Authorization'
  | 'Cache-Control'
  | 'Content-Length'
  | 'Content-Type'
  | 'Cookie'
  | 'Idempotency-Key'
  | 'If-Modified-Since'
  | 'If-None-Match'
  | 'Origin'
  | 'Referer'
  | 'User-Agent'
  | 'X-API-Key'
  | 'X-CSRF-Token'
  | 'X-Forwarded-For'
  | 'X-Request-Id'
  | 'X-Requested-With'

/** Common HTTP request header names with literal autocomplete. */
export type KnownHttpRequestHeader =
  | KnownHttpRequestHeaderLiteral
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

/** Outbound request headers map with known-header autocomplete while permitting any custom header. */
export type HttpRequestHeadersInit =
  Partial<Record<KnownHttpRequestHeaderLiteral, string>> & Record<string, string | undefined>

/** Standard HTTP response header names (literal subset). */
type KnownHttpResponseHeaderLiteral =
  | 'Cache-Control'
  | 'Content-Disposition'
  | 'Content-Encoding'
  | 'Content-Length'
  | 'Content-Type'
  | 'Date'
  | 'ETag'
  | 'Expires'
  | 'Last-Modified'
  | 'Link'
  | 'Location'
  | 'Retry-After'
  | 'Server'
  | 'Set-Cookie'
  | 'Vary'
  | 'X-RateLimit-Limit'
  | 'X-RateLimit-Remaining'
  | 'X-RateLimit-Reset'
  | 'X-Request-Id'

/** Common HTTP response header names with literal autocomplete. */
export type KnownHttpResponseHeader =
  | KnownHttpResponseHeaderLiteral
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

/** Response headers map with known-header autocomplete while permitting any custom header. */
export type HttpResponseHeadersInit =
  Partial<Record<KnownHttpResponseHeaderLiteral, string>> & Record<string, string | undefined>

export interface HttpInterceptor {
  isActive: () => boolean
  handle: (request: globalThis.Request, rawBody?: Uint8Array | string | FormData) => Promise<globalThis.Response | null>
}

export interface HttpAttachment {
  name: string
  contents: string | Blob | Uint8Array | File
  filename?: string
  headers?: HttpRequestHeadersInit
}

export interface MutableRequestContext {
  url: string
  method: HttpMethod
  headers: Record<string, string>
  body?: unknown
  query: Record<string, unknown>
}

export type RequestMiddleware = (
  context: MutableRequestContext,
) => MutableRequestContext | void | Promise<MutableRequestContext | void>

export type ResponseMiddleware = (
  response: HttpResponse,
  request: HttpRequest,
) => HttpResponse | void | Promise<HttpResponse | void>

export type BeforeSendingHook = (request: HttpRequest) => void | Promise<void>

export type RetrySleepFn = (attempt: number, error: unknown, response?: HttpResponse) => number
export type RetryWhenFn = (
  error: unknown,
  response: HttpResponse | undefined,
  attempt: number,
) => boolean | Promise<boolean>

export type FakeCallback = (
  request: HttpRequest,
) => HttpResponse | Promise<HttpResponse> | Record<string, unknown> | string | number | null | undefined

export type FakeStubValue =
  | HttpResponse
  | ResponseSequence
  | FakeCallback
  | Record<string, unknown>
  | unknown[]
  | string
  | number
  | null

export type FakeStubs = FakeCallback | Record<string, FakeStubValue>

export type RecordedPredicate = (request: HttpRequest, response: HttpResponse) => boolean

export interface CircuitBreakerLike {
  execute: <T>(
    fn: () => T | Promise<T>,
    fallback?: (error: unknown) => T | Promise<T>,
  ) => Promise<T>
  state: () => HttpCircuitBreakerState
}

export interface HttpCircuitBreakerOptions {
  /** Named circuit breaker key in `CircuitBreaker.for(name, opts)` (omit for an isolated breaker). */
  name?: string
  /** Number of consecutive (or sliding-window) failures to open the circuit (default: 5). */
  failureThreshold?: number
  /** Duration in ms to keep the circuit open before probing in half-open state (default: 30_000). */
  resetTimeoutMs?: number
  /** Max probe calls (and required consecutive successes) in half-open state (default: 1). */
  halfOpenMaxCalls?: number
  /** Optional sliding time window in ms for counting failures in closed state. */
  slidingWindowMs?: number
  /** Jitter ratio in `[0, 1]` applied to `resetTimeoutMs`. */
  jitterRatio?: number
  /** Decide whether an HTTP response counts as a circuit failure (default: 5xx server errors). */
  isFailureResponse?: (response: HttpResponse) => boolean
  /** Decide whether a thrown error counts as a circuit failure (default: all non-StrayRequestException errors). */
  isFailure?: (error: unknown) => boolean
  /** Optional fallback producing a response when the circuit is open or a request fails. */
  fallback?: (error: unknown, request: HttpRequest) => HttpResponse | Promise<HttpResponse>
  /** Callback invoked on circuit state transitions. */
  onStateChange?: (event: { name: string, from: HttpCircuitBreakerState, to: HttpCircuitBreakerState, reason: string, timestamp: number }) => void
  /** Optional clock provider for deterministic tests. */
  now?: () => number
}

export interface PublicOutboundOptions {
  /** Accept `http:` as well as `https:`. Default false. */
  allowHttp?: boolean
  /** Accept loopback, private, link-local and other non-public addresses (dev/tests only). Default false. */
  allowPrivate?: boolean
  /** Resolve a host name to its addresses. Defaults to the system resolver. */
  resolve?: (hostname: string) => Promise<string[]>
  /** Redirect hops to follow, each re-validated (default: PendingRequest's maxRedirects or 3). */
  maxRedirects?: number
  /** Refuse a response body larger than this in bytes (default: 5 MiB). */
  maxBytes?: number
}

interface SecurityOutboundModule {
  assertPublicOutboundUrl: (url: string, options?: PublicOutboundOptions) => Promise<URL>
  fetchPublicUrl: (
    url: string,
    init?: RequestInit,
    options?: PublicOutboundOptions & { timeoutMs?: number },
  ) => Promise<globalThis.Response>
}

interface UtilsCircuitBreakerModule {
  CircuitBreaker: {
    for: (name: string, options?: Record<string, unknown>) => CircuitBreakerLike
  }
  createCircuitBreaker: (options?: Record<string, unknown>) => CircuitBreakerLike
  CircuitOpenError: new (breakerName: string, retryAfterMs: number, state?: string) => Error
}

interface PulseOutboundRecorder {
  recordOutboundHttp: (input: { method: string, url: string, status: number, durationMs: number }) => void
}

let cachedCircuitUtilsPromise: Promise<UtilsCircuitBreakerModule | null> | undefined
let cachedSecurityOutboundPromise: Promise<SecurityOutboundModule | null> | undefined

function loadSecurityOutbound(): Promise<SecurityOutboundModule | null> {
  if (!cachedSecurityOutboundPromise) {
    const subSpec = '@stacksjs/security/outbound'
    const rootSpec = '@stacksjs/security'
    cachedSecurityOutboundPromise = import(subSpec)
      .catch(() => import(rootSpec))
      .then((mod: Record<string, unknown>) => {
        if (
          mod
          && typeof mod.fetchPublicUrl === 'function'
          && typeof mod.assertPublicOutboundUrl === 'function'
        ) {
          return mod as unknown as SecurityOutboundModule
        }

        return null
      })
      .catch(() => null)
  }

  return cachedSecurityOutboundPromise
}

function isOutboundUrlError(error: unknown): boolean {
  return error instanceof Error && error.name === 'OutboundUrlError'
}

const CROSS_ORIGIN_SENSITIVE_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
])

const REDIRECT_BODY_HEADERS = new Set([
  'content-encoding',
  'content-language',
  'content-location',
  'content-type',
  'content-length',
])

function stripHeaders(headers: Record<string, string>, namesToDrop: ReadonlySet<string>): Record<string, string> {
  const next: Record<string, string> = {}

  for (const [key, value] of Object.entries(headers)) {
    if (!namesToDrop.has(key.toLowerCase()))
      next[key] = value
  }

  return next
}

function loadCircuitUtils(): Promise<UtilsCircuitBreakerModule | null> {
  if (!cachedCircuitUtilsPromise) {
    const spec = '@stacksjs/utils'
    cachedCircuitUtilsPromise = import(spec)
      .then((mod: Record<string, unknown>) => {
        if (mod && typeof mod.createCircuitBreaker === 'function' && mod.CircuitBreaker)
          return mod as unknown as UtilsCircuitBreakerModule

        return null
      })
      .catch(() => null)
  }

  return cachedCircuitUtilsPromise
}

const PULSE_RECORDER_SYMBOL = Symbol.for('stacks.pulse.recorder')

function recordOutboundHttpTelemetry(
  method: string,
  url: string,
  status: number,
  durationMs: number,
): void {
  try {
    // Fast synchronous lookup on globalThis — zero dynamic import or event-loop
    // overhead when @stacksjs/debugbar Pulse is not loaded in this process.
    const pulse = (globalThis as Record<symbol, unknown>)[PULSE_RECORDER_SYMBOL] as PulseOutboundRecorder | undefined
    if (pulse && typeof pulse.recordOutboundHttp === 'function')
      pulse.recordOutboundHttp({ method, url, status, durationMs })
  }
  catch {
    // Telemetry must never break outbound HTTP calls.
  }
}

class CircuitResponseFailure extends Error {
  readonly response: HttpResponse

  constructor(response: HttpResponse) {
    super(`HTTP ${response.status()}`)
    this.name = 'CircuitResponseFailure'
    this.response = response
  }
}

function isCircuitBreakerInstance(value: unknown): value is CircuitBreakerLike {
  return value !== null
    && typeof value === 'object'
    && typeof (value as CircuitBreakerLike).execute === 'function'
    && typeof (value as CircuitBreakerLike).state === 'function'
}

/**
 * Thrown by `response.throw()`, `response.throwIf()`, `response.throwUnless()`,
 * or after exhausting retries with `throwOnFail = true`.
 */
export class HttpRequestException extends Error {
  readonly response: HttpResponse
  readonly status: number

  constructor(response: HttpResponse, message?: string) {
    const snippet = response.body().slice(0, 200)
    super(message ?? `HTTP request returned status code ${response.status()}${snippet ? `: ${snippet}` : ''}`)
    this.name = 'HttpRequestException'
    this.response = response
    this.status = response.status()
  }
}

/**
 * Thrown when `Http.preventStrayRequests()` is enabled and a request does not
 * match any fake stub or allowed stray pattern.
 */
export class StrayRequestException extends Error {
  readonly request: HttpRequest

  constructor(request: HttpRequest) {
    super(`Attempted request to [${request.url()}] without a matching fake.`)
    this.name = 'StrayRequestException'
    this.request = request
  }
}

function wildcardMatchInsensitive(pattern: string, text: string): boolean {
  const p = pattern.toLowerCase().replace(/\*+/g, '*')
  const t = text.toLowerCase()
  let pi = 0
  let ti = 0
  let starPi = -1
  let starTi = 0

  while (ti < t.length) {
    if (pi < p.length && p[pi] === t[ti]) {
      pi++
      ti++
    }
    else if (pi < p.length && p[pi] === '*') {
      starPi = pi
      starTi = ti
      pi++
    }
    else if (starPi !== -1) {
      pi = starPi + 1
      starTi++
      ti = starTi
    }
    else {
      return false
    }
  }

  while (pi < p.length && p[pi] === '*')
    pi++
  return pi === p.length
}

/**
 * Match a URL against a wildcard pattern (supports `*` anywhere, with or without scheme).
 * E.g. `'api.github.com/*'` matches `'https://api.github.com/users/chris'`.
 */
export function matchUrlPattern(pattern: string, url: string): boolean {
  if (pattern === '*')
    return true

  if (wildcardMatchInsensitive(pattern, url))
    return true

  // If pattern omitted scheme (e.g. 'api.github.com/*'), compare against scheme-stripped URL
  if (!/^https?:\/\//i.test(pattern)) {
    const stripped = url.replace(/^https?:\/\//i, '')
    if (wildcardMatchInsensitive(pattern, stripped))
      return true
  }

  return false
}

function getByDotPath(obj: unknown, path: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object')
    return undefined

  const parts = path.split('.')
  let current: unknown = obj

  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object')
      return undefined
    if (!Object.prototype.hasOwnProperty.call(current, part))
      return undefined

    current = (current as Record<string, unknown>)[part]
  }

  return current
}

function appendQueryParams(url: string, params: Record<string, unknown>): string {
  const entries = Object.entries(params).filter(([, v]) => v !== undefined)
  if (entries.length === 0)
    return url

  const hasScheme = /^[a-z][a-z\d+\-.]*:\/\//i.test(url)
  const parsed = hasScheme ? new URL(url) : new URL(url, 'http://stacks.local')

  for (const [key, value] of entries) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null)
          parsed.searchParams.append(key, String(item))
      }
    }
    else if (value !== null) {
      parsed.searchParams.set(key, String(value))
    }
  }

  if (hasScheme)
    return parsed.toString()

  return `${parsed.pathname}${parsed.search}${parsed.hash}`
}

function joinBaseUrl(baseUrl: string | undefined, url: string): string {
  if (!baseUrl || /^[a-z][a-z\d+\-.]*:\/\//i.test(url))
    return url

  const trimmedBase = baseUrl.replace(/\/+$/, '')
  const trimmedPath = url.replace(/^\/+/, '')
  return trimmedPath ? `${trimmedBase}/${trimmedPath}` : trimmedBase
}

const TRACE_CONTEXT_STORAGE_KEY = Symbol.for('stacks.logging.traceContext')

interface ActiveTraceContext {
  traceId?: string
  spanId?: string
  traceFlags?: string
  sampled?: boolean
  traceState?: string
}

/**
 * Inject W3C Trace Context (`traceparent` and optional `tracestate`) headers
 * onto outbound HTTP requests when a trace context is active in `AsyncLocalStorage`,
 * preserving any explicit caller-supplied `traceparent` header.
 */
function injectActiveTraceHeaders(headers: Record<string, string>): void {
  if ('traceparent' in headers)
    return

  try {
    const storage = (globalThis as Record<symbol, unknown>)[TRACE_CONTEXT_STORAGE_KEY] as
      | { getStore?: () => ActiveTraceContext | undefined }
      | undefined
    const active = storage?.getStore?.()
    if (!active?.traceId || !active.spanId)
      return

    const flags = typeof active.traceFlags === 'string' && /^[0-9a-f]{2}$/.test(active.traceFlags)
      ? active.traceFlags
      : active.sampled === false
        ? '00'
        : '01'
    headers.traceparent = `00-${active.traceId}-${active.spanId}-${flags}`
    if (active.traceState && !('tracestate' in headers))
      headers.tracestate = active.traceState
  }
  catch {
    // Tracing propagation must never fail outbound HTTP calls.
  }
}

function normalizeHeaders(headers: Headers | HttpRequestHeadersInit | HttpResponseHeadersInit): Record<string, string> {
  const out: Record<string, string> = {}

  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key.toLowerCase()] = value
    })
  }
  else {
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined)
        out[key.toLowerCase()] = value
    }
  }

  return out
}

function toHeaders(headers?: Headers | HttpResponseHeadersInit): Headers {
  if (headers instanceof Headers)
    return new Headers(headers)

  const out = new Headers()

  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined)
        out.set(key, value)
    }
  }

  return out
}

/**
 * Immutable snapshot of an outgoing HTTP request, passed to fake callbacks,
 * `beforeSending` hooks, response middleware, and `Http.assertSent()` predicates.
 */
export class HttpRequest {
  private readonly _url: string
  private readonly _method: HttpMethod
  private readonly _headers: Record<string, string>
  private readonly _body?: string | Uint8Array | FormData
  private readonly _data: Record<string, unknown>
  private _parsedData?: Record<string, unknown>
  private readonly _attachments: HttpAttachment[]

  constructor(options: {
    url: string
    method: HttpMethod
    headers: Headers | HttpRequestHeadersInit
    body?: string | Uint8Array | FormData
    data?: Record<string, unknown>
    attachments?: HttpAttachment[]
  }) {
    this._url = options.url
    this._method = options.method.toUpperCase()
    this._headers = normalizeHeaders(options.headers)
    this._body = options.body
    this._attachments = options.attachments ? [...options.attachments] : []
    this._data = options.data ?? {}
  }

  private extractData(): Record<string, unknown> {
    const result: Record<string, unknown> = {}

    try {
      const parsed = /^[a-z][a-z\d+\-.]*:\/\//i.test(this._url)
        ? new URL(this._url)
        : new URL(this._url, 'http://stacks.local')
      parsed.searchParams.forEach((value, key) => {
        result[key] = value
      })
    }
    catch {
      // Unparseable URL
    }

    if (typeof this._body === 'string' && this._body.length > 0) {
      if (this.isJson()) {
        try {
          const parsed = JSON.parse(this._body)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
            Object.assign(result, parsed)
        }
        catch {
          // Non-JSON payload
        }
      }
      else if (this.isForm()) {
        const params = new URLSearchParams(this._body)
        params.forEach((value, key) => {
          result[key] = value
        })
      }
    }
    else if (this._body instanceof FormData) {
      this._body.forEach((value, key) => {
        if (typeof value === 'string')
          result[key] = value
      })
    }

    return result
  }

  url(): string {
    return this._url
  }

  method(): HttpMethod {
    return this._method
  }

  headers(): Record<string, string> {
    return { ...this._headers }
  }

  header(name: KnownHttpRequestHeader): string | null {
    return this._headers[name.toLowerCase()] ?? null
  }

  hasHeader(name: KnownHttpRequestHeader, value?: string): boolean {
    const actual = this._headers[name.toLowerCase()]
    if (actual === undefined)
      return false

    return value === undefined ? true : actual === value
  }

  body(): string | Uint8Array | FormData | undefined {
    return this._body
  }

  data(): Record<string, unknown> {
    // Parse only when a hook or assertion needs the fields. Explicit builder
    // values retain their original types over the encoded wire representation.
    this._parsedData ??= { ...this.extractData(), ...this._data }
    return { ...this._parsedData }
  }

  isJson(): boolean {
    const ct = this.header('content-type') ?? ''
    return ct.toLowerCase().includes('application/json') || ct.toLowerCase().includes('+json')
  }

  isForm(): boolean {
    const ct = this.header('content-type') ?? ''
    return ct.toLowerCase().includes('application/x-www-form-urlencoded')
  }

  isMultipart(): boolean {
    if (this._attachments.length > 0 || this._body instanceof FormData)
      return true

    const ct = this.header('content-type') ?? ''
    return ct.toLowerCase().includes('multipart/form-data')
  }

  hasFile(name: string, contents?: string, filename?: string): boolean {
    if (contents === undefined && this._body instanceof FormData) {
      return this._body.getAll(name).some(value =>
        value instanceof File && (filename === undefined || value.name === filename),
      )
    }

    return this._attachments.some((attachment) => {
      if (attachment.name !== name || (filename !== undefined && attachment.filename !== filename))
        return false
      if (contents === undefined)
        return true
      if (typeof attachment.contents === 'string')
        return attachment.contents === contents
      if (attachment.contents instanceof Uint8Array)
        return new TextDecoder().decode(attachment.contents) === contents

      return false
    })
  }
}

/**
 * Rich Laravel-parity HTTP Response wrapper.
 */
export class HttpResponse {
  private readonly _status: HttpStatusCode
  private readonly _headers: Headers
  private _bytes: Uint8Array
  private readonly _url: string
  private _textCache?: string
  private _jsonCache?: { parsed: boolean, value: unknown }
  private readonly _sinkPath?: string
  private _sinkLoaded = false

  constructor(options: {
    status: HttpStatusCode
    headers?: Headers | HttpResponseHeadersInit
    body?: Uint8Array | string | null
    url?: string
    sinkPath?: string
  }) {
    this._status = options.status
    this._headers = toHeaders(options.headers)
    this._url = options.url ?? ''
    this._sinkPath = options.sinkPath

    if (options.body instanceof Uint8Array) {
      this._bytes = options.body
    }
    else if (typeof options.body === 'string') {
      this._textCache = options.body
      this._bytes = new TextEncoder().encode(options.body)
    }
    else {
      this._bytes = new Uint8Array()
      if (!options.sinkPath)
        this._textCache = ''
    }
  }

  static async fromFetchResponse(response: globalThis.Response, sinkPath?: string): Promise<HttpResponse> {
    if (sinkPath) {
      await streamFetchResponseToSink(sinkPath, response)
      return new HttpResponse({
        status: response.status,
        headers: response.headers,
        body: null,
        url: response.url,
        sinkPath,
      })
    }

    const buffer = await response.arrayBuffer()
    return new HttpResponse({
      status: response.status,
      headers: response.headers,
      body: new Uint8Array(buffer),
      url: response.url,
    })
  }

  static create(body?: unknown, status: HttpStatusCode = 200, headers: HttpResponseHeadersInit = {}): HttpResponse {
    const normalizedHeaders = toHeaders(headers)
    let rawBody: Uint8Array | string | null = null

    if (body === undefined || body === null) {
      rawBody = null
    }
    else if (body instanceof Uint8Array) {
      rawBody = body
    }
    else if (body instanceof ArrayBuffer) {
      rawBody = new Uint8Array(body)
    }
    else if (typeof body === 'string') {
      rawBody = body
      if (!normalizedHeaders.has('content-type'))
        normalizedHeaders.set('content-type', 'text/plain; charset=utf-8')
    }
    else {
      rawBody = JSON.stringify(body)
      if (!normalizedHeaders.has('content-type'))
        normalizedHeaders.set('content-type', 'application/json')
    }

    return new HttpResponse({
      status,
      headers: normalizedHeaders,
      body: rawBody,
    })
  }

  ok(): boolean {
    return this._status === 200
  }

  created(): boolean {
    return this._status === 201
  }

  accepted(): boolean {
    return this._status === 202
  }

  noContent(): boolean {
    return this._status === 204
  }

  successful(): boolean {
    return this._status >= 200 && this._status < 300
  }

  redirect(): boolean {
    return this._status >= 300 && this._status < 400
  }

  failed(): boolean {
    return this.clientError() || this.serverError()
  }

  clientError(): boolean {
    return this._status >= 400 && this._status < 500
  }

  serverError(): boolean {
    return this._status >= 500
  }

  badRequest(): boolean {
    return this._status === 400
  }

  unauthorized(): boolean {
    return this._status === 401
  }

  paymentRequired(): boolean {
    return this._status === 402
  }

  forbidden(): boolean {
    return this._status === 403
  }

  notFound(): boolean {
    return this._status === 404
  }

  conflict(): boolean {
    return this._status === 409
  }

  unprocessableEntity(): boolean {
    return this._status === 422
  }

  tooManyRequests(): boolean {
    return this._status === 429
  }

  status(): HttpStatusCode {
    return this._status
  }

  url(): string {
    return this._url
  }

  header(name: KnownHttpResponseHeader): string | null {
    return this._headers.get(name)
  }

  headers(): Record<string, string> {
    const out: Record<string, string> = {}
    this._headers.forEach((value, key) => {
      out[key] = value
    })
    return out
  }

  rawHeaders(): Headers {
    return new Headers(this._headers)
  }

  private ensureSinkBytes(): Uint8Array {
    if (this._sinkPath && !this._sinkLoaded) {
      this._sinkLoaded = true

      try {
        const buf = readFileSync(this._sinkPath)
        this._bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      }
      catch {
        this._bytes = new Uint8Array()
      }
    }

    return this._bytes
  }

  body(): string {
    if (this._textCache === undefined)
      this._textCache = new TextDecoder().decode(this.ensureSinkBytes())
    return this._textCache
  }

  bytes(): Uint8Array {
    return new Uint8Array(this.ensureSinkBytes())
  }

  json<T = any>(): T
  json<T>(key: string, defaultValue: T): T
  json<T = any>(key?: string, defaultValue?: T): T
  json<T = any>(key?: string, defaultValue?: T): T {
    if (!this._jsonCache) {
      const text = this.body()

      if (text.trim() === '') {
        this._jsonCache = { parsed: true, value: null }
      }
      else {
        this._jsonCache = { parsed: true, value: JSON.parse(text) }
      }
    }

    const parsed = this._jsonCache.value
    if (key === undefined)
      return (parsed === null && defaultValue !== undefined ? defaultValue : parsed) as T

    const found = getByDotPath(parsed, key)
    return (found === undefined ? defaultValue : found) as T
  }

  collect<T = any>(key?: string): T[] {
    const value = this.json<unknown>(key)
    if (Array.isArray(value))
      return value as T[]
    if (value !== null && typeof value === 'object')
      return Object.values(value) as T[]

    return []
  }

  throw(callback?: (response: HttpResponse, error: HttpRequestException) => void): this {
    if (this.failed()) {
      const error = new HttpRequestException(this)
      callback?.(this, error)
      throw error
    }
    return this
  }

  throwIf(
    condition: boolean | ((response: HttpResponse) => boolean),
    callback?: (response: HttpResponse, error: HttpRequestException) => void,
  ): this {
    const shouldThrow = typeof condition === 'function' ? condition(this) : condition
    if (shouldThrow)
      return this.throw(callback)

    return this
  }

  throwUnless(
    condition: boolean | ((response: HttpResponse) => boolean),
    callback?: (response: HttpResponse, error: HttpRequestException) => void,
  ): this {
    const keepGoing = typeof condition === 'function' ? condition(this) : condition
    if (!keepGoing)
      return this.throw(callback)

    return this
  }

  onError(callback: (response: HttpResponse) => void): this {
    if (this.failed())
      callback(this)
    return this
  }

  toFetchResponse(): globalThis.Response {
    const init: ResponseInit = {
      status: this._status,
      headers: this._headers,
    }
    // Status codes 204, 205, 304 cannot have a response body in Fetch API
    if (this._status === 204 || this._status === 205 || this._status === 304)
      return new globalThis.Response(null, init)

    return new globalThis.Response(new Uint8Array(this.ensureSinkBytes()), init)
  }
}

type SequenceItem =
  | { kind: 'response', response: HttpResponse }
  | { kind: 'error', error: Error }

/**
 * Queued sequence of fake responses for `Http.fakeSequence()`.
 */
export class ResponseSequence {
  private readonly items: SequenceItem[] = []
  private emptyHandler?: () => HttpResponse | Promise<HttpResponse>

  push(body?: unknown, status: HttpStatusCode = 200, headers: HttpResponseHeadersInit = {}): this {
    this.items.push({ kind: 'response', response: HttpResponse.create(body, status, headers) })
    return this
  }

  pushString(body: string, status: HttpStatusCode = 200, headers: HttpResponseHeadersInit = {}): this {
    this.items.push({ kind: 'response', response: HttpResponse.create(body, status, headers) })
    return this
  }

  pushStatus(status: HttpStatusCode, headers: HttpResponseHeadersInit = {}): this {
    this.items.push({ kind: 'response', response: HttpResponse.create(null, status, headers) })
    return this
  }

  pushError(error: Error | string): this {
    this.items.push({
      kind: 'error',
      error: typeof error === 'string' ? new Error(error) : error,
    })
    return this
  }

  pushResponse(response: HttpResponse): this {
    this.items.push({ kind: 'response', response })
    return this
  }

  whenEmpty(responseOrCallback: HttpResponse | (() => HttpResponse | Promise<HttpResponse>)): this {
    this.emptyHandler = typeof responseOrCallback === 'function'
      ? responseOrCallback
      : () => responseOrCallback
    return this
  }

  dontFailWhenEmpty(): this {
    return this.whenEmpty(() => HttpResponse.create(null, 200))
  }

  isEmpty(): boolean {
    return this.items.length === 0
  }

  async next(): Promise<HttpResponse> {
    const item = this.items.shift()

    if (!item) {
      if (this.emptyHandler)
        return await this.emptyHandler()

      throw new Error('No more responses in fake sequence.')
    }

    if (item.kind === 'error')
      throw item.error

    return item.response
  }
}

interface FakeState {
  active: boolean
  fallbackDefault: boolean
  globalCallbacks: FakeCallback[]
  urlStubs: Array<{ pattern: string, stub: FakeStubValue }>
  preventStray: boolean
  allowedStrayPatterns: string[]
  recorded: Array<[HttpRequest, HttpResponse]>
}

const fakeState: FakeState = {
  active: false,
  fallbackDefault: false,
  globalCallbacks: [],
  urlStubs: [],
  preventStray: false,
  allowedStrayPatterns: [],
  recorded: [],
}

function toHttpResponse(value: unknown): HttpResponse {
  if (value instanceof HttpResponse)
    return value

  return HttpResponse.create(value, 200)
}

async function resolveFakeResponse(request: HttpRequest): Promise<HttpResponse | null> {
  // Check URL-keyed stubs in reverse order so later fakes override earlier ones
  for (let i = fakeState.urlStubs.length - 1; i >= 0; i--) {
    const { pattern, stub } = fakeState.urlStubs[i]!
    if (!matchUrlPattern(pattern, request.url()))
      continue

    if (stub instanceof ResponseSequence)
      return await stub.next()

    if (typeof stub === 'function') {
      const result = await stub(request)
      if (result !== undefined)
        return toHttpResponse(result)
      continue
    }

    return toHttpResponse(stub)
  }

  // Check global callbacks
  for (let i = fakeState.globalCallbacks.length - 1; i >= 0; i--) {
    const result = await fakeState.globalCallbacks[i]!(request)
    if (result !== undefined)
      return toHttpResponse(result)
  }

  if (fakeState.fallbackDefault)
    return HttpResponse.create(null, 200)

  return null
}

function isStrayAllowed(url: string): boolean {
  if (!fakeState.preventStray)
    return true

  return fakeState.allowedStrayPatterns.some(pattern => matchUrlPattern(pattern, url))
}

function registerGlobalInterceptor(): void {
  const g = globalThis as Record<PropertyKey, unknown>
  if (g[HTTP_INTERCEPTOR_SYMBOL])
    return

  const interceptor: HttpInterceptor = {
    isActive: () => fakeState.active || fakeState.preventStray,
    handle: async (fetchReq: globalThis.Request, rawBody?: Uint8Array | string | FormData) => {
      if (!fakeState.active && !fakeState.preventStray)
        return null

      const httpReq = new HttpRequest({
        url: fetchReq.url,
        method: fetchReq.method,
        headers: fetchReq.headers,
        body: rawBody,
      })

      if (fakeState.active) {
        const fakeRes = await resolveFakeResponse(httpReq)

        if (fakeRes) {
          fakeState.recorded.push([httpReq, fakeRes])
          return fakeRes.toFetchResponse()
        }
      }

      if (fakeState.preventStray && !isStrayAllowed(httpReq.url()))
        throw new StrayRequestException(httpReq)

      return null
    },
  }

  g[HTTP_INTERCEPTOR_SYMBOL] = interceptor
}

registerGlobalInterceptor()

export interface SendOptions {
  query?: Record<string, unknown>
  body?: unknown
  headers?: HttpRequestHeadersInit
}

// Keep the attempt timeout active through body consumption while separating
// failures after final headers from transport errors eligible for retry.
class ResponseProcessingError extends Error {}

interface RetryConfig {
  times: number
  sleepMsOrFn: number | RetrySleepFn
  whenFn?: RetryWhenFn
  throwOnFail: boolean
}

function sleep(ms: number): Promise<void> {
  if (!Number.isFinite(ms) || ms <= 0)
    return Promise.resolve()

  return new Promise(resolve => setTimeout(resolve, Math.min(ms, 2_147_483_647)))
}

async function writeSink(filePath: string, bytes: Uint8Array): Promise<void> {
  if (typeof Bun !== 'undefined' && typeof Bun.write === 'function') {
    await Bun.write(filePath, bytes)
    return
  }

  const { writeFile } = await import('node:fs/promises')
  await writeFile(filePath, bytes)
}

async function streamFetchResponseToSink(filePath: string, response: globalThis.Response): Promise<void> {
  if (!response.body) {
    await writeSink(filePath, new Uint8Array(0))
    return
  }

  if (typeof Bun !== 'undefined' && typeof Bun.file === 'function') {
    const writer = Bun.file(filePath).writer()
    const reader = response.body.getReader()

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done)
          break

        if (value && value.byteLength > 0)
          writer.write(value)
      }

      await writer.end()
    }
    catch (err) {
      try { await reader.cancel(err) }
      catch {}
      try { await writer.end() }
      catch {}
      throw err
    }
    finally {
      try { reader.releaseLock() }
      catch {}
    }

    return
  }

  await writeSink(filePath, new Uint8Array(await response.arrayBuffer()))
}

/**
 * Fluent HTTP request builder.
 */
export class PendingRequest {
  private _baseUrl?: string
  private _timeoutSeconds = 30
  private _connectTimeoutSeconds?: number
  private _headers: Record<string, string> = {}
  private _query: Record<string, unknown> = {}
  private _bodyFormat: 'json' | 'form' | 'multipart' = 'json'
  private _attachments: HttpAttachment[] = []
  private _maxRedirects?: number
  private _publicOnly?: PublicOutboundOptions
  private _sinkPath?: string
  private _retry?: RetryConfig
  private _maxRetryAfterMs: number = DEFAULT_MAX_RETRY_AFTER_MS
  private _circuitBreaker?: {
    instance?: CircuitBreakerLike
    options: HttpCircuitBreakerOptions
  }
  private _requestMiddleware: RequestMiddleware[] = []
  private _responseMiddleware: ResponseMiddleware[] = []
  private _beforeSending: BeforeSendingHook[] = []
  private _onPromiseCreated?: (promise: Promise<HttpResponse>) => void

  constructor(onPromiseCreated?: (promise: Promise<HttpResponse>) => void) {
    this._onPromiseCreated = onPromiseCreated
  }

  baseUrl(url: string): this {
    this._baseUrl = url
    return this
  }

  maxRetryAfter(ms: number): this {
    if (!Number.isFinite(ms) || ms < 0)
      throw new RangeError('maxRetryAfter must be a non-negative finite number of milliseconds')

    this._maxRetryAfterMs = Math.floor(ms)
    return this
  }

  timeout(seconds: number): this {
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > 2_147_483_647)
      throw new RangeError('timeout must be a positive finite number of seconds within timer bounds')

    this._timeoutSeconds = seconds
    return this
  }

  connectTimeout(seconds: number): this {
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > 2_147_483_647)
      throw new RangeError('connectTimeout must be a positive finite number of seconds within timer bounds')

    this._connectTimeoutSeconds = seconds
    return this
  }

  withHeaders(headers: HttpRequestHeadersInit): this {
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined)
        this._headers[key.toLowerCase()] = value
    }

    return this
  }

  replaceHeaders(headers: HttpRequestHeadersInit): this {
    this._headers = {}
    return this.withHeaders(headers)
  }

  withToken(token: string, type: HttpTokenType = 'Bearer'): this {
    this._headers.authorization = `${type} ${token}`
    return this
  }

  withBasicAuth(username: string, password: string): this {
    const encoded = typeof Buffer !== 'undefined'
      ? Buffer.from(`${username}:${password}`, 'utf8').toString('base64')
      : btoa(`${username}:${password}`)
    this._headers.authorization = `Basic ${encoded}`
    return this
  }

  withQueryParameters(params: Record<string, unknown>): this {
    this._query = { ...this._query, ...params }
    return this
  }

  accept(contentType: HttpContentType): this {
    this._headers.accept = contentType
    return this
  }

  acceptJson(): this {
    return this.accept('application/json')
  }

  asJson(): this {
    this._bodyFormat = 'json'
    this._headers['content-type'] = 'application/json'
    return this
  }

  asForm(): this {
    this._bodyFormat = 'form'
    this._headers['content-type'] = 'application/x-www-form-urlencoded'
    return this
  }

  asMultipart(): this {
    this._bodyFormat = 'multipart'
    delete this._headers['content-type']
    return this
  }

  attach(
    name: string,
    contents: string | Blob | Uint8Array | File,
    filename?: string,
    headers?: HttpRequestHeadersInit,
  ): this {
    this._bodyFormat = 'multipart'
    delete this._headers['content-type']
    this._attachments.push({ name, contents, filename, headers })
    return this
  }

  maxRedirects(max: number): this {
    if (!Number.isInteger(max) || max < 0)
      throw new RangeError('maxRedirects must be a non-negative integer')

    this._maxRedirects = max
    return this
  }

  /**
   * Enforce SSRF protection: reject private, loopback, link-local/metadata IPs
   * (e.g. `169.254.169.254`, `127.0.0.1`, RFC 1918, IPv6 ULA/loopback), pin the
   * resolved IP to prevent DNS rebinding, and re-validate every redirect hop.
   */
  publicOnly(options: PublicOutboundOptions = {}): this {
    this._publicOnly = { ...options }
    return this
  }

  /**
   * Alias for {@link publicOnly} blocking requests to private/loopback/metadata networks.
   */
  preventPrivateNetworks(options: PublicOutboundOptions = {}): this {
    return this.publicOnly(options)
  }

  sink(filePath: string): this {
    this._sinkPath = filePath
    return this
  }

  retry(
    times: number,
    sleepMsOrFn: number | RetrySleepFn = 0,
    whenFn?: RetryWhenFn,
    throwOnFail = true,
  ): this {
    if (!Number.isSafeInteger(times) || times < 1)
      throw new RangeError('retry times must be a positive safe integer')
    if (typeof sleepMsOrFn === 'number' && (!Number.isFinite(sleepMsOrFn) || sleepMsOrFn < 0))
      throw new RangeError('retry sleep delay must be a non-negative finite number of milliseconds')

    this._retry = { times, sleepMsOrFn, whenFn, throwOnFail }
    return this
  }

  withRequestMiddleware(fn: RequestMiddleware): this {
    this._requestMiddleware.push(fn)
    return this
  }

  withResponseMiddleware(fn: ResponseMiddleware): this {
    this._responseMiddleware.push(fn)
    return this
  }

  beforeSending(fn: BeforeSendingHook): this {
    this._beforeSending.push(fn)
    return this
  }

  withCircuitBreaker(
    nameOrOptions: string | HttpCircuitBreakerOptions | CircuitBreakerLike,
    options?: Omit<HttpCircuitBreakerOptions, 'name'>,
  ): this {
    if (isCircuitBreakerInstance(nameOrOptions)) {
      this._circuitBreaker = {
        instance: nameOrOptions,
        options: options ?? {},
      }
      return this
    }

    if (typeof nameOrOptions === 'string') {
      this._circuitBreaker = {
        options: { ...options, name: nameOrOptions },
      }
      return this
    }

    this._circuitBreaker = {
      options: { ...nameOrOptions },
    }
    return this
  }

  get(url: string, query?: Record<string, unknown>): Promise<HttpResponse> {
    return this.send('GET', url, query ? { query } : undefined)
  }

  head(url: string, query?: Record<string, unknown>): Promise<HttpResponse> {
    return this.send('HEAD', url, query ? { query } : undefined)
  }

  post(url: string, data?: unknown): Promise<HttpResponse> {
    return this.send('POST', url, data !== undefined ? { body: data } : undefined)
  }

  put(url: string, data?: unknown): Promise<HttpResponse> {
    return this.send('PUT', url, data !== undefined ? { body: data } : undefined)
  }

  patch(url: string, data?: unknown): Promise<HttpResponse> {
    return this.send('PATCH', url, data !== undefined ? { body: data } : undefined)
  }

  delete(url: string, data?: unknown): Promise<HttpResponse> {
    return this.send('DELETE', url, data !== undefined ? { body: data } : undefined)
  }

  send(method: HttpMethod, url: string, options: SendOptions = {}): Promise<HttpResponse> {
    const promise = this.execute(method, url, options)
    this._onPromiseCreated?.(promise)
    return promise
  }

  private buildBody(
    method: string,
    body: unknown,
    headers: Record<string, string>,
  ): { serialized?: string | Uint8Array | FormData, data: Record<string, unknown> } {
    const upper = method.toUpperCase()
    const canHaveBody = upper !== 'GET' && upper !== 'HEAD'
    const data: Record<string, unknown> = {}

    if (!canHaveBody)
      return { serialized: undefined, data }

    if (body instanceof FormData || (this._bodyFormat === 'multipart' && (this._attachments.length > 0 || body !== undefined))) {
      const formData = new FormData()

      if (body instanceof FormData || body instanceof URLSearchParams) {
        body.forEach((value, key) => {
          formData.append(key, value)
          if (typeof value === 'string')
            data[key] = value
        })
      }
      else if (body && typeof body === 'object' && !Array.isArray(body) && !(body instanceof Uint8Array)) {
        for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
          if (v !== undefined && v !== null) {
            formData.append(k, v instanceof Blob ? v : String(v))
            data[k] = v
          }
        }
      }

      for (const att of this._attachments) {
        const attContentType = att.headers
          ? Object.entries(att.headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1]
          : undefined
        let blob: Blob

        if (att.contents instanceof Blob) {
          blob = attContentType
            ? new Blob([att.contents], { type: attContentType })
            : att.contents
        }
        else if (att.contents instanceof Uint8Array) {
          blob = new Blob([new Uint8Array(att.contents)], { type: attContentType ?? 'application/octet-stream' })
        }
        else {
          blob = new Blob([att.contents], { type: attContentType ?? 'text/plain' })
        }

        const filename = att.filename ?? (att.contents instanceof File ? att.contents.name : undefined)
        formData.append(att.name, blob, filename)
      }

      delete headers['content-type']
      return { serialized: formData, data }
    }

    if (body === undefined)
      return { serialized: undefined, data }

    if (ArrayBuffer.isView(body))
      return { serialized: new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice(), data }
    if (body instanceof ArrayBuffer)
      return { serialized: new Uint8Array(body.slice(0)), data }
    if (typeof body === 'string')
      return { serialized: body, data }

    if (this._bodyFormat === 'form' || body instanceof URLSearchParams) {
      const params = new URLSearchParams()

      if (body instanceof URLSearchParams) {
        body.forEach((value, key) => {
          params.append(key, value)
          data[key] = value
        })
      }
      else if (body && typeof body === 'object') {
        for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
          if (v !== undefined && v !== null) {
            appendFormValue(params, k, v)
            data[k] = v
          }
        }
      }

      headers['content-type'] = headers['content-type'] ?? 'application/x-www-form-urlencoded'
      return { serialized: params.toString(), data }
    }

    // Default JSON
    headers['content-type'] = headers['content-type'] ?? 'application/json'
    if (body && typeof body === 'object' && !Array.isArray(body))
      Object.assign(data, body)
    return { serialized: JSON.stringify(body), data }
  }

  private async performSingleAttempt(
    httpRequest: HttpRequest,
    serializedBody: string | Uint8Array | FormData | undefined,
  ): Promise<HttpResponse> {
    if (fakeState.active) {
      const fakeRes = await resolveFakeResponse(httpRequest)

      if (fakeRes) {
        fakeState.recorded.push([httpRequest, fakeRes])

        if (this._sinkPath) {
          try {
            await writeSink(this._sinkPath, fakeRes.bytes())
          }
          catch (cause) {
            throw new ResponseProcessingError('Failed to save response', { cause })
          }
        }

        return fakeRes
      }
    }

    if (fakeState.preventStray && !isStrayAllowed(httpRequest.url()))
      throw new StrayRequestException(httpRequest)

    const response = await this.performNetworkFetch(httpRequest, serializedBody)

    if (fakeState.active || fakeState.preventStray)
      fakeState.recorded.push([httpRequest, response])

    return response
  }

  private async performNetworkFetch(
    httpRequest: HttpRequest,
    serializedBody: string | Uint8Array | FormData | undefined,
  ): Promise<HttpResponse> {
    const readResponse = async (response: globalThis.Response): Promise<HttpResponse> => {
      try {
        return await HttpResponse.fromFetchResponse(response, this._sinkPath)
      }
      catch (cause) {
        if (response.body && !response.body.locked)
          await response.body.cancel().catch(() => {})
        throw new ResponseProcessingError('Failed to read response', { cause })
      }
    }
    const totalMs = Math.round(this._timeoutSeconds * 1000)
    const connectMs = this._connectTimeoutSeconds ? Math.round(this._connectTimeoutSeconds * 1000) : undefined

    const totalController = new AbortController()
    const totalTimer = setTimeout(
      () => totalController.abort(new Error(`HTTP request timed out after ${this._timeoutSeconds}s`)),
      totalMs,
    )

    try {
      if (this._publicOnly) {
        const security = await loadSecurityOutbound()
        if (!security)
          throw new Error('SSRF protection (`publicOnly` / `preventPrivateNetworks`) requires `@stacksjs/security`.')

        const connectController = connectMs ? new AbortController() : undefined
        const connectTimer = connectController
          ? setTimeout(
              () => connectController.abort(new Error(`HTTP connect timed out after ${this._connectTimeoutSeconds}s`)),
              connectMs,
            )
          : undefined

        const signal = connectController
          ? AbortSignal.any([totalController.signal, connectController.signal])
          : totalController.signal

        let fetchRes: globalThis.Response

        try {
          fetchRes = await security.fetchPublicUrl(
            httpRequest.url(),
            {
              method: httpRequest.method(),
              headers: httpRequest.headers(),
              body: serializedBody as BodyInit | undefined,
              signal,
            },
            {
              allowHttp: this._publicOnly.allowHttp,
              allowPrivate: this._publicOnly.allowPrivate,
              resolve: this._publicOnly.resolve,
              maxRedirects: this._publicOnly.maxRedirects ?? this._maxRedirects ?? 3,
              maxBytes: this._publicOnly.maxBytes,
              timeoutMs: totalMs,
            },
          )
        }
        finally {
          // Clear connectTimer immediately once headers arrive so slow body
          // downloads are governed by totalTimeout, not connectTimeout.
          if (connectTimer)
            clearTimeout(connectTimer)
        }

        return await readResponse(fetchRes)
      }

      const maxRedirects = this._maxRedirects ?? 20
      let currentUrl = httpRequest.url()
      let currentMethod = httpRequest.method()
      let currentHeaders = httpRequest.headers()
      let currentBody = serializedBody
      let redirects = 0

      while (true) {
        const connectController = connectMs ? new AbortController() : undefined
        const connectTimer = connectController
          ? setTimeout(
              () => connectController.abort(new Error(`HTTP connect timed out after ${this._connectTimeoutSeconds}s`)),
              connectMs,
            )
          : undefined

        const signal = connectController
          ? AbortSignal.any([totalController.signal, connectController.signal])
          : totalController.signal

        let fetchRes: globalThis.Response

        try {
          fetchRes = await fetch(currentUrl, {
            method: currentMethod,
            headers: currentHeaders,
            body: currentBody as BodyInit | undefined,
            redirect: 'manual',
            signal,
          })
        }
        finally {
          if (connectTimer)
            clearTimeout(connectTimer)
        }

        if ([301, 302, 303, 307, 308].includes(fetchRes.status)) {
          const location = fetchRes.headers.get('location')
          if (!location)
            return await readResponse(fetchRes)

          if (this._maxRedirects === 0)
            return await readResponse(fetchRes)

          if (redirects >= maxRedirects) {
            await fetchRes.body?.cancel()
            throw new Error(`Exceeded maximum redirects (${maxRedirects})`)
          }

          let nextParsed: URL

          try {
            nextParsed = new URL(location, currentUrl)
          }
          catch (urlErr) {
            await fetchRes.body?.cancel()
            throw urlErr
          }

          if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
            await fetchRes.body?.cancel()
            throw new Error(`Refusing redirect to unsupported scheme: ${nextParsed.protocol}`)
          }

          const nextUrl = nextParsed.toString()
          const prevOrigin = new URL(currentUrl).origin
          const nextOrigin = nextParsed.origin
          await fetchRes.body?.cancel()

          redirects++
          currentUrl = nextUrl

          if (nextOrigin !== prevOrigin) {
            currentHeaders = stripHeaders(currentHeaders, CROSS_ORIGIN_SENSITIVE_HEADERS)
          }

          if (
            (fetchRes.status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD')
            || ((fetchRes.status === 301 || fetchRes.status === 302) && currentMethod === 'POST')
          ) {
            currentMethod = 'GET'
            currentBody = undefined
            currentHeaders = stripHeaders(currentHeaders, REDIRECT_BODY_HEADERS)
          }
          continue
        }

        return await readResponse(fetchRes)
      }
    }
    finally {
      clearTimeout(totalTimer)
    }
  }

  private async execute(method: string, url: string, options: SendOptions): Promise<HttpResponse> {
    let ctx: MutableRequestContext = {
      url: joinBaseUrl(this._baseUrl, url),
      method: method.toUpperCase(),
      headers: { ...this._headers, ...(options.headers ? normalizeHeaders(options.headers) : {}) },
      body: options.body,
      query: { ...this._query, ...(options.query ?? {}) },
    }

    for (const mw of this._requestMiddleware) {
      const updated = await mw(ctx)
      if (updated)
        ctx = updated
    }

    ctx.headers = normalizeHeaders(ctx.headers)
    injectActiveTraceHeaders(ctx.headers)

    const finalUrl = appendQueryParams(ctx.url, ctx.query)
    const { serialized, data } = this.buildBody(ctx.method, ctx.body, ctx.headers)

    // Merge query params into request data alongside body fields
    const combinedData: Record<string, unknown> = { ...ctx.query, ...data }

    const httpRequest = new HttpRequest({
      url: finalUrl,
      method: ctx.method,
      headers: ctx.headers,
      body: serialized,
      data: combinedData,
      attachments: serialized instanceof FormData ? this._attachments : undefined,
    })

    const runAttempts = async (): Promise<HttpResponse> => {
      const startedAt = performance.now()
      const retry = this._retry

      for (let attempt = 1; ; attempt++) {
        for (const hook of this._beforeSending)
          await hook(httpRequest)

        let response: HttpResponse

        try {
          response = await this.performSingleAttempt(httpRequest, serialized)
        }
        catch (error) {
          if (error instanceof ResponseProcessingError)
            throw error.cause
          if (error instanceof StrayRequestException || isOutboundUrlError(error))
            throw error

          if (!retry || attempt >= retry.times || (retry.whenFn && !await retry.whenFn(error, undefined, attempt))) {
            recordOutboundHttpTelemetry(httpRequest.method(), httpRequest.url(), 0, performance.now() - startedAt)
            throw error
          }

          await sleep(this.computeRetryDelay(attempt, error))
          continue
        }

        // Keep middleware, retry policy and terminal HTTP errors outside the
        // transport catch. A local failure must never replay a completed write.
        for (const mw of this._responseMiddleware) {
          const updated = await mw(response, httpRequest)
          if (updated)
            response = updated
        }

        if (retry && attempt < retry.times) {
          const shouldRetry = retry.whenFn
            ? await retry.whenFn(undefined, response, attempt)
            : response.serverError() || response.tooManyRequests()

          if (shouldRetry) {
            await sleep(this.computeRetryDelay(attempt, undefined, response))
            continue
          }
        }

        recordOutboundHttpTelemetry(httpRequest.method(), httpRequest.url(), response.status(), performance.now() - startedAt)
        if (retry?.throwOnFail)
          response.throw()
        return response
      }
    }

    if (!this._circuitBreaker)
      return await runAttempts()

    return await this.executeWithCircuitBreaker(httpRequest, runAttempts)
  }

  private async executeWithCircuitBreaker(
    httpRequest: HttpRequest,
    runAttempts: () => Promise<HttpResponse>,
  ): Promise<HttpResponse> {
    const cfg = this._circuitBreaker!
    const opts = cfg.options
    const isFailureResponse = opts.isFailureResponse ?? ((res: HttpResponse) => res.serverError())

    let breaker = cfg.instance

    if (!breaker) {
      const utils = await loadCircuitUtils()
      if (!utils)
        throw new Error('Circuit breaker support requires `@stacksjs/utils`.')

      const userIsFailure = opts.isFailure
      const breakerOptions: Record<string, unknown> = {
        failureThreshold: opts.failureThreshold,
        resetTimeoutMs: opts.resetTimeoutMs,
        halfOpenMaxCalls: opts.halfOpenMaxCalls,
        slidingWindowMs: opts.slidingWindowMs,
        jitterRatio: opts.jitterRatio,
        onStateChange: opts.onStateChange,
        now: opts.now,
        isFailure: (error: unknown): boolean => {
          if (error instanceof StrayRequestException || isOutboundUrlError(error))
            return false
          if (error instanceof CircuitResponseFailure)
            return true
          if (userIsFailure)
            return userIsFailure(error)
          // `retry()` turns an answer it gives up on into this exception. It is
          // judged like any other answer: a 404 is the service working.
          return error instanceof HttpRequestException ? isFailureResponse(error.response) : true
        },
      }

      if (opts.name) {
        breaker = utils.CircuitBreaker.for(opts.name, breakerOptions)
      }
      else {
        breaker = utils.createCircuitBreaker(breakerOptions)
        cfg.instance = breaker
      }
    }

    const fallback = opts.fallback
      ? (error: unknown): HttpResponse | Promise<HttpResponse> => {
          const normalizedError = error instanceof CircuitResponseFailure
            ? new HttpRequestException(error.response)
            : error
          return opts.fallback!(normalizedError, httpRequest)
        }
      : undefined

    try {
      return await breaker.execute(async () => {
        const response = await runAttempts()
        if (isFailureResponse(response))
          throw new CircuitResponseFailure(response)

        return response
      }, fallback)
    }
    catch (error) {
      if (error instanceof CircuitResponseFailure)
        return error.response

      throw error
    }
  }

  private computeRetryDelay(attempt: number, error: unknown, response?: HttpResponse): number {
    if (response && (response.tooManyRequests() || response.status() === 503)) {
      const retryAfter = retryAfterMilliseconds(response.header('retry-after'), Date.now(), this._maxRetryAfterMs)
      if (retryAfter !== null)
        return retryAfter
    }

    if (!this._retry)
      return 0

    const sleepSpec = this._retry.sleepMsOrFn
    return typeof sleepSpec === 'function' ? sleepSpec(attempt, error, response) : sleepSpec
  }
}

/**
 * Concurrent request pool helper for `Http.pool()`.
 */
export class Pool {
  private readonly aliases = new Map<Promise<HttpResponse>, string>()
  private hasNamedEntries = false

  as(key: string): PendingRequest {
    this.hasNamedEntries = true
    return new PendingRequest((promise) => {
      this.aliases.set(promise, key)
    })
  }

  private unnamed(): PendingRequest {
    return new PendingRequest()
  }

  baseUrl(url: string): PendingRequest { return this.unnamed().baseUrl(url) }
  withHeaders(headers: HttpRequestHeadersInit): PendingRequest { return this.unnamed().withHeaders(headers) }
  withToken(token: string, type?: HttpTokenType): PendingRequest { return this.unnamed().withToken(token, type) }
  withBasicAuth(user: string, pass: string): PendingRequest { return this.unnamed().withBasicAuth(user, pass) }
  maxRetryAfter(ms: number): PendingRequest { return this.unnamed().maxRetryAfter(ms) }
  timeout(seconds: number): PendingRequest { return this.unnamed().timeout(seconds) }
  acceptJson(): PendingRequest { return this.unnamed().acceptJson() }
  asJson(): PendingRequest { return this.unnamed().asJson() }
  asForm(): PendingRequest { return this.unnamed().asForm() }
  publicOnly(options?: PublicOutboundOptions): PendingRequest { return this.unnamed().publicOnly(options) }
  preventPrivateNetworks(options?: PublicOutboundOptions): PendingRequest { return this.unnamed().preventPrivateNetworks(options) }
  withCircuitBreaker(nameOrOptions: string | HttpCircuitBreakerOptions | CircuitBreakerLike, options?: Omit<HttpCircuitBreakerOptions, 'name'>): PendingRequest {
    return this.unnamed().withCircuitBreaker(nameOrOptions, options)
  }
  get(url: string, query?: Record<string, unknown>): Promise<HttpResponse> { return this.unnamed().get(url, query) }
  head(url: string, query?: Record<string, unknown>): Promise<HttpResponse> { return this.unnamed().head(url, query) }
  post(url: string, data?: unknown): Promise<HttpResponse> { return this.unnamed().post(url, data) }
  put(url: string, data?: unknown): Promise<HttpResponse> { return this.unnamed().put(url, data) }
  patch(url: string, data?: unknown): Promise<HttpResponse> { return this.unnamed().patch(url, data) }
  delete(url: string, data?: unknown): Promise<HttpResponse> { return this.unnamed().delete(url, data) }

  /** @internal */
  async resolve(promises: readonly Promise<HttpResponse>[]): Promise<Record<string, HttpResponse | Error> | Array<HttpResponse | Error>> {
    const settled = await Promise.allSettled(promises)
    const values = settled.map(result =>
      result.status === 'fulfilled'
        ? result.value
        : (result.reason instanceof Error ? result.reason : new Error(String(result.reason))),
    )

    if (!this.hasNamedEntries)
      return values

    const keyed: Record<string, HttpResponse | Error> = {}

    for (let i = 0; i < promises.length; i++) {
      const alias = this.aliases.get(promises[i]!) ?? String(i)
      keyed[alias] = values[i]!
    }

    return keyed
  }
}

/**
 * Laravel-parity `Http` facade.
 */
export class Http {
  // --- Request factory helpers ---
  static create(): PendingRequest { return new PendingRequest() }
  static baseUrl(url: string): PendingRequest { return new PendingRequest().baseUrl(url) }
  static maxRetryAfter(ms: number): PendingRequest { return new PendingRequest().maxRetryAfter(ms) }
  static timeout(seconds: number): PendingRequest { return new PendingRequest().timeout(seconds) }
  static connectTimeout(seconds: number): PendingRequest { return new PendingRequest().connectTimeout(seconds) }
  static withHeaders(headers: HttpRequestHeadersInit): PendingRequest { return new PendingRequest().withHeaders(headers) }
  static replaceHeaders(headers: HttpRequestHeadersInit): PendingRequest { return new PendingRequest().replaceHeaders(headers) }
  static withToken(token: string, type: HttpTokenType = 'Bearer'): PendingRequest { return new PendingRequest().withToken(token, type) }
  static withBasicAuth(username: string, password: string): PendingRequest { return new PendingRequest().withBasicAuth(username, password) }
  static withQueryParameters(params: Record<string, unknown>): PendingRequest { return new PendingRequest().withQueryParameters(params) }
  static accept(contentType: HttpContentType): PendingRequest { return new PendingRequest().accept(contentType) }
  static acceptJson(): PendingRequest { return new PendingRequest().acceptJson() }
  static asJson(): PendingRequest { return new PendingRequest().asJson() }
  static asForm(): PendingRequest { return new PendingRequest().asForm() }
  static asMultipart(): PendingRequest { return new PendingRequest().asMultipart() }
  static attach(name: string, contents: string | Blob | Uint8Array | File, filename?: string, headers?: HttpRequestHeadersInit): PendingRequest {
    return new PendingRequest().attach(name, contents, filename, headers)
  }

  static maxRedirects(max: number): PendingRequest { return new PendingRequest().maxRedirects(max) }
  static publicOnly(options?: PublicOutboundOptions): PendingRequest { return new PendingRequest().publicOnly(options) }
  static preventPrivateNetworks(options?: PublicOutboundOptions): PendingRequest { return new PendingRequest().preventPrivateNetworks(options) }
  static sink(filePath: string): PendingRequest { return new PendingRequest().sink(filePath) }
  static retry(times: number, sleepMsOrFn: number | RetrySleepFn = 0, whenFn?: RetryWhenFn, throwOnFail = true): PendingRequest {
    return new PendingRequest().retry(times, sleepMsOrFn, whenFn, throwOnFail)
  }

  static withRequestMiddleware(fn: RequestMiddleware): PendingRequest { return new PendingRequest().withRequestMiddleware(fn) }
  static withResponseMiddleware(fn: ResponseMiddleware): PendingRequest { return new PendingRequest().withResponseMiddleware(fn) }
  static beforeSending(fn: BeforeSendingHook): PendingRequest { return new PendingRequest().beforeSending(fn) }
  static withCircuitBreaker(
    nameOrOptions: string | HttpCircuitBreakerOptions | CircuitBreakerLike,
    options?: Omit<HttpCircuitBreakerOptions, 'name'>,
  ): PendingRequest {
    return new PendingRequest().withCircuitBreaker(nameOrOptions, options)
  }

  // --- Direct verbs ---
  static get(url: string, query?: Record<string, unknown>): Promise<HttpResponse> { return new PendingRequest().get(url, query) }
  static head(url: string, query?: Record<string, unknown>): Promise<HttpResponse> { return new PendingRequest().head(url, query) }
  static post(url: string, data?: unknown): Promise<HttpResponse> { return new PendingRequest().post(url, data) }
  static put(url: string, data?: unknown): Promise<HttpResponse> { return new PendingRequest().put(url, data) }
  static patch(url: string, data?: unknown): Promise<HttpResponse> { return new PendingRequest().patch(url, data) }
  static delete(url: string, data?: unknown): Promise<HttpResponse> { return new PendingRequest().delete(url, data) }
  static send(method: HttpMethod, url: string, options?: SendOptions): Promise<HttpResponse> { return new PendingRequest().send(method, url, options) }

  // --- Concurrency ---
  static async pool(
    callback: (pool: Pool) => readonly Promise<HttpResponse>[],
  ): Promise<Record<string, HttpResponse | Error> | Array<HttpResponse | Error>> {
    const pool = new Pool()
    const promises = callback(pool)
    return await pool.resolve(promises)
  }

  // --- Response factory ---
  static response(body?: unknown, status: HttpStatusCode = 200, headers: HttpResponseHeadersInit = {}): HttpResponse {
    return HttpResponse.create(body, status, headers)
  }

  // --- Faking & Recording ---
  static fake(stubs?: FakeStubs): typeof Http {
    fakeState.active = true

    if (stubs === undefined) {
      fakeState.fallbackDefault = true
      return Http
    }

    if (typeof stubs === 'function') {
      fakeState.globalCallbacks.push(stubs)
      return Http
    }

    for (const [pattern, stub] of Object.entries(stubs))
      fakeState.urlStubs.push({ pattern, stub })
    return Http
  }

  static fakeSequence(urlPattern = '*'): ResponseSequence {
    const sequence = new ResponseSequence()
    fakeState.active = true
    fakeState.urlStubs.push({ pattern: urlPattern, stub: sequence })
    return sequence
  }

  static preventStrayRequests(prevent = true): typeof Http {
    fakeState.preventStray = prevent
    if (!prevent)
      fakeState.allowedStrayPatterns = []
    return Http
  }

  static allowStrayRequests(patterns?: readonly string[]): typeof Http {
    if (!patterns || patterns.length === 0) {
      fakeState.preventStray = false
      fakeState.allowedStrayPatterns = []
    }
    else {
      fakeState.preventStray = true
      fakeState.allowedStrayPatterns.push(...patterns)
    }

    return Http
  }

  static recorded(predicate?: RecordedPredicate): Array<[HttpRequest, HttpResponse]> {
    if (!predicate)
      return [...fakeState.recorded]

    return fakeState.recorded.filter(([req, res]) => predicate(req, res))
  }

  static assertSent(predicate: RecordedPredicate): void {
    const matched = fakeState.recorded.some(([req, res]) => predicate(req, res))
    if (!matched)
      throw new Error(`An expected HTTP request was not recorded. Recorded requests: ${fakeState.recorded.length}`)
  }

  static assertNotSent(predicate: RecordedPredicate): void {
    const matched = fakeState.recorded.find(([req, res]) => predicate(req, res))
    if (matched)
      throw new Error(`An unexpected HTTP request was recorded: [${matched[0].method()} ${matched[0].url()}]`)
  }

  static assertSentCount(count: number): void {
    const actual = fakeState.recorded.length
    if (actual !== count)
      throw new Error(`Expected ${count} HTTP request(s) to be sent, but ${actual} were recorded.`)
  }

  static assertNothingSent(): void {
    if (fakeState.recorded.length > 0) {
      const urls = fakeState.recorded.map(([r]) => `${r.method()} ${r.url()}`).join(', ')
      throw new Error(`Expected no HTTP requests to be sent, but ${fakeState.recorded.length} were recorded: ${urls}`)
    }
  }

  static assertSentInOrder(predicates: readonly RecordedPredicate[]): void {
    Http.assertSentCount(predicates.length)

    for (let i = 0; i < predicates.length; i++) {
      const [req, res] = fakeState.recorded[i]!
      if (!predicates[i]!(req, res))
        throw new Error(`HTTP request at index ${i} (${req.method()} ${req.url()}) did not match expected predicate.`)
    }
  }

  static clearFake(): void {
    fakeState.active = false
    fakeState.fallbackDefault = false
    fakeState.globalCallbacks = []
    fakeState.urlStubs = []
    fakeState.preventStray = false
    fakeState.allowedStrayPatterns = []
    fakeState.recorded = []
  }

  static restore(): void {
    Http.clearFake()
  }
}

export const http: typeof Http = Http

/**
 * One form field, with nested values in bracket notation as PHP's
 * http_build_query (and so Laravel's asForm) writes them: `user[name]=Ada`,
 * `tags[0]=a&tags[1]=b`. `String()` sent an object as `[object Object]` and
 * an array as `a,b`.
 */
function appendFormValue(params: URLSearchParams, key: string, value: unknown): void {
  if (value === undefined || value === null)
    return

  if (Array.isArray(value)) {
    value.forEach((item, index) => appendFormValue(params, `${key}[${index}]`, item))
    return
  }

  if (typeof value === 'object' && !(value instanceof Date)) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>))
      appendFormValue(params, `${key}[${k}]`, v)
    return
  }

  params.append(key, value instanceof Date ? value.toISOString() : String(value))
}
