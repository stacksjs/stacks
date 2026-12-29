import type { ErrorReportContext } from '@stacksjs/types'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { HttpErrorStatus } from './http-error'
import { HttpError } from './http-error'
import { redactSensitiveData } from './error-page-template'
import { captureError } from './reporters'

// eslint-disable-next-line pickier/no-unused-vars
export type ErrorConstructor<T extends Error = Error> = abstract new (...args: never[]) => T

export interface LotteryLike {
  choose: () => unknown
}

export type ThrottleDecision = boolean | number | LotteryLike | null | undefined
export type ThrottleCallback<T extends Error = Error> = (error: T) => ThrottleDecision
export type ErrorMapCallback<T extends Error = Error, R extends Error = Error> = (error: T) => R
export type RenderableCallback<T extends Error = Error> = (error: T, request?: Request) => Response | undefined | null | Promise<Response | undefined | null>
export type ReportableCallback<T extends Error = Error> = (error: T, context?: Record<string, unknown>) => boolean | void | Promise<boolean | void>
export type ContextCallback = (error?: Error) => Record<string, unknown> | undefined | null
export type ShouldRenderJsonCallback = (request: Request | undefined, error: Error) => boolean

/**
 * RFC 9457 Problem Details for HTTP APIs (`application/problem+json`).
 */
export interface ProblemDetails {
  type: string
  title: string
  status: HttpErrorStatus
  detail: string
  instance?: string
  errors?: unknown
  [key: string]: unknown
}

export interface ProblemDetailsOptions {
  /** Override the `type` URI (defaults to `https://stacksjs.com/docs/errors/<status>`). */
  type?: string
  /** Override the `title` (defaults to the HTTP reason phrase). */
  title?: string
  /** Override the HTTP status code. */
  status?: HttpErrorStatus
  /** Override the `instance` URI (defaults to `request` pathname when available). */
  instance?: string
  /** Include exception detail text for 5xx errors (default: `true`). */
  includeDetail?: boolean
  /** Additional RFC 9457 extension members merged into the JSON body. */
  extensions?: Readonly<Record<string, unknown>>
}

const DEFAULT_DONT_FLASH: readonly string[] = [
  'current_password',
  'password',
  'password_confirmation',
]

const EXCEPTIONS_SINGLETON_KEY = Symbol.for('@stacksjs/error-handling:exceptions')
const DONT_FLASH_SYMBOL = Symbol.for('stacks.exceptions.dontFlash')

export type PreparedExceptionReport =
  | {
      shouldReport: false
      halted: false
      error: Error
      context: Record<string, never>
    }
  | {
      shouldReport: true
      halted: boolean
      error: Error
      context: Record<string, unknown>
    }

const DOCS_BASE = 'https://stacksjs.com/docs/errors'

const HTTP_TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  402: 'Payment Required',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  408: 'Request Timeout',
  409: 'Conflict',
  410: 'Gone',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Entity',
  423: 'Locked',
  425: 'Too Early',
  426: 'Upgrade Required',
  428: 'Precondition Required',
  429: 'Too Many Requests',
  431: 'Request Header Fields Too Large',
  451: 'Unavailable For Legal Reasons',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
  507: 'Insufficient Storage',
  508: 'Loop Detected',
  511: 'Network Authentication Required',
}

interface MappedEntry {
  from: ErrorConstructor
  mapFn: ErrorMapCallback<never>
}

function normalizeError(value: unknown): Error {
  if (value instanceof Error)
    return value
  if (typeof value === 'string')
    return new Error(value)

  try {
    const json = JSON.stringify(value)
    return new Error(json ?? String(value))
  }
  catch {
    return new Error(String(value))
  }
}

function safeJsonStringify(value: unknown): string {
  const seen = new WeakSet<object>()
  return JSON.stringify(value, (_key, val: unknown) => {
    if (typeof val === 'bigint')
      return `${val}n`

    if (val !== null && typeof val === 'object') {
      if (seen.has(val))
        return '[Circular]'

      seen.add(val)
    }

    return val
  })
}

function resolveHttpStatus(error: Error, override?: number): number {
  if (typeof override === 'number' && Number.isInteger(override) && override >= 400 && override <= 599)
    return override
  if (error instanceof HttpError && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599)
    return error.status

  const raw = (error as Error & { status?: unknown, statusCode?: unknown })
  if (typeof raw.status === 'number' && Number.isInteger(raw.status) && raw.status >= 400 && raw.status <= 599)
    return raw.status
  if (typeof raw.statusCode === 'number' && Number.isInteger(raw.statusCode) && raw.statusCode >= 400 && raw.statusCode <= 599)
    return raw.statusCode

  return 500
}

function statusTitle(status: number): string {
  return HTTP_TITLES[status] ?? (status >= 400 && status < 500 ? 'Client Error' : 'Server Error')
}

function extractErrorsField(error: Error): unknown {
  const errWithFields = error as Error & { errors?: unknown, details?: unknown }
  if (errWithFields.errors !== undefined)
    return errWithFields.errors
  if (error instanceof HttpError && error.details !== undefined)
    return error.details
  if (errWithFields.details !== undefined)
    return errWithFields.details

  return undefined
}

function readVisibleAppContext(): Record<string, unknown> | undefined {
  try {
    const g = globalThis as Record<symbol, unknown>
    const storage = g[Symbol.for('stacks.utils.contextStorage')] as
      | { getStore: () => { data?: Record<string, unknown> } | undefined }
      | undefined
    const scoped = storage?.getStore?.()
    const data = scoped
      ? scoped.data
      : (g[Symbol.for('stacks.utils.contextFallback')] as { data?: Record<string, unknown> } | undefined)?.data
    if (!data || typeof data !== 'object')
      return undefined
    if (Object.keys(data).length === 0)
      return undefined

    return { ...data }
  }
  catch {
    return undefined
  }
}

function evaluateThrottleDecision(decision: ThrottleDecision): boolean {
  if (decision === undefined || decision === null)
    return true
  if (typeof decision === 'boolean')
    return decision

  if (typeof decision === 'number') {
    if (decision <= 0) return false
    if (decision >= 1) return true

    return Math.random() < decision
  }

  if (typeof decision === 'object' && typeof decision.choose === 'function') {
    return Boolean(decision.choose())
  }

  return true
}

function acceptsJsonMedia(accept: string): boolean {
  if (!accept)
    return false

  let bestJsonQ = -1
  let bestHtmlQ = -1

  for (const part of accept.split(',')) {
    const [rawType = '', ...params] = part.trim().toLowerCase().split(';')
    const type = rawType.trim()
    if (!type)
      continue

    let q = 1

    for (const param of params) {
      const trimmed = param.trim()

      if (trimmed.startsWith('q=')) {
        const parsed = Number(trimmed.slice(2).trim())
        q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0
        break
      }
    }

    if (type === 'application/json' || (type.startsWith('application/') && type.endsWith('+json'))) {
      if (q > bestJsonQ)
        bestJsonQ = q
    }
    else if (type === 'text/html') {
      if (q > bestHtmlQ)
        bestHtmlQ = q
    }
  }

  return bestJsonQ > 0 && bestJsonQ >= bestHtmlQ
}

function defaultShouldRenderJson(request?: Request): boolean {
  if (!request) return false

  const accept = request.headers.get('accept') ?? ''
  if (acceptsJsonMedia(accept))
    return true
  if ((request.headers.get('x-requested-with') ?? '').toLowerCase() === 'xmlhttprequest')
    return true

  try {
    const pathname = new URL(request.url).pathname
    if (pathname === '/api' || pathname.startsWith('/api/'))
      return true
  }
  catch {
    // Ignore unparseable URL
  }

  return false
}

function isExceptionDebugEnv(): boolean {
  const debugFlag = (process.env.APP_DEBUG ?? '').trim().toLowerCase()
  if (debugFlag === 'false' || debugFlag === '0')
    return false

  const env = (process.env.APP_ENV || process.env.NODE_ENV || '').trim().toLowerCase()
  return env === 'development' || env === 'local' || env === 'dev'
}

/**
 * Create an RFC 9457 `application/problem+json` HTTP Response for any error.
 */
export function createProblemDetailsResponse(
  error: unknown,
  request?: Request,
  options: ProblemDetailsOptions = {},
): Response {
  const mapped = Exceptions.mapError(error)
  const status = resolveHttpStatus(mapped, options.status)
  const title = options.title ?? statusTitle(status)
  const customType = (mapped as Error & { type?: unknown }).type
  const type = options.type
    ?? (typeof customType === 'string' && customType.length > 0 ? customType : `${DOCS_BASE}/${status}`)

  const exposeDetails = options.includeDetail !== undefined
    ? options.includeDetail
    : (status < 500 || isExceptionDebugEnv())
  const detail = !exposeDetails
    ? title
    : (mapped.message || title)

  let instance = options.instance

  if (!instance && request?.url) {
    try {
      instance = new URL(request.url).pathname
    }
    catch {
      instance = request.url
    }
  }

  const errors = exposeDetails ? extractErrorsField(mapped) : undefined
  const rawDetails = exposeDetails ? (mapped as Error & { details?: unknown }).details : undefined
  const detailExtensions = rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails)
    ? Object.fromEntries(
        Object.entries(rawDetails as Record<string, unknown>)
          .filter(([k]) => k !== 'type' && k !== 'title' && k !== 'status' && k !== 'detail' && k !== 'instance' && k !== 'errors'),
      )
    : undefined
  const rawReqId = (request as (Request & { _requestId?: unknown }) | undefined)?._requestId
  const requestId = typeof rawReqId === 'string' && rawReqId.trim().length > 0
    // eslint-disable-next-line no-control-regex
    ? rawReqId.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, 64)
    : undefined

  const body: ProblemDetails = {
    type,
    title,
    status,
    detail,
    ...(instance !== undefined ? { instance } : {}),
    ...(requestId ? { requestId } : {}),
    ...(errors !== undefined ? { errors } : {}),
    ...(detailExtensions && Object.keys(detailExtensions).length > 0 ? detailExtensions : {}),
    ...(options.extensions ?? {}),
  }

  return new Response(safeJsonStringify(body), {
    status,
    headers: {
      'Content-Type': 'application/problem+json; charset=utf-8',
      'Cache-Control': 'private, no-store',
    },
  })
}

class ExceptionsConfigurator {
  private dontReportClasses = new Set<ErrorConstructor>()
  private stopIgnoringClasses = new Set<ErrorConstructor>()
  private throttleCallbacks: ThrottleCallback[] = []
  private mappings: MappedEntry[] = []
  private renderables: RenderableCallback[] = []
  private reportables: ReportableCallback[] = []
  private contextCallbacks: ContextCallback[] = []
  private dontFlashKeys = new Set<string>(DEFAULT_DONT_FLASH)
  private shouldRenderJsonCallbacks: ShouldRenderJsonCallback[] = []
  private problemDetailsEnabled = false

  constructor() {
    this.syncDontFlashRegistry()
  }

  private syncDontFlashRegistry(): void {
    ;(globalThis as Record<symbol, unknown>)[DONT_FLASH_SYMBOL] = this.dontFlashKeys
  }

  /**
   * Prevent one or more error classes from being reported.
   */
  dontReport(...errorClasses: ErrorConstructor[]): this {
    for (const cls of errorClasses) {
      this.dontReportClasses.add(cls)
      this.stopIgnoringClasses.delete(cls)
    }

    return this
  }

  /**
   * Stop ignoring an error class so instances of it are reported again.
   */
  stopIgnoring(errorClass: ErrorConstructor): this {
    this.dontReportClasses.delete(errorClass)
    this.stopIgnoringClasses.add(errorClass)
    return this
  }

  /**
   * Determine whether an error should be reported based on `dontReport` / `stopIgnoring`.
   */
  shouldReport(err: unknown): boolean {
    const error = normalizeError(err)

    for (const cls of this.stopIgnoringClasses) {
      if (error instanceof cls)
        return true
    }

    for (const cls of this.dontReportClasses) {
      if (error instanceof cls)
        return false
    }

    return true
  }

  /**
   * Register a throttle / sampling callback for error reporting.
   * Pass an error class first to narrow `error` automatically.
   * Return a `Lottery`, boolean, or rate (`0..1`).
   */
  throttle(cb: ThrottleCallback): this
  throttle<T extends Error>(errorClass: ErrorConstructor<T>, cb: ThrottleCallback<T>): this
  throttle<T extends Error>(
    cbOrClass: ThrottleCallback | ErrorConstructor<T>,
    cb?: ThrottleCallback<T>,
  ): this {
    if (typeof cb === 'function') {
      const ErrorClass = cbOrClass as ErrorConstructor<T>
      this.throttleCallbacks.push(error => (error instanceof ErrorClass ? cb(error) : undefined))
    }
    else {
      this.throttleCallbacks.push(cbOrClass as ThrottleCallback)
    }

    return this
  }

  /**
   * Map a domain error class to an HTTP or custom error before reporting/rendering.
   */
  map<T extends Error, R extends Error = Error>(fromClass: ErrorConstructor<T>, mapFn: ErrorMapCallback<T, R>): this {
    this.mappings.push({ from: fromClass, mapFn })
    return this
  }

  /**
   * Apply registered error mappings to an error value.
   */
  mapError(err: unknown): Error {
    let current = normalizeError(err)

    for (const entry of this.mappings) {
      if (current instanceof entry.from) {
        current = entry.mapFn(current as never)
      }
    }

    return current
  }

  /**
   * Register a custom error-to-Response renderer. Callbacks are evaluated in order;
   * the first one returning a `Response` wins. Pass an error class first to narrow
   * `error` automatically without an `instanceof` guard.
   */
  renderable(cb: RenderableCallback): this
  renderable<T extends Error>(errorClass: ErrorConstructor<T>, cb: RenderableCallback<T>): this
  renderable<T extends Error>(
    cbOrClass: RenderableCallback | ErrorConstructor<T>,
    cb?: RenderableCallback<T>,
  ): this {
    if (typeof cb === 'function') {
      const ErrorClass = cbOrClass as ErrorConstructor<T>
      this.renderables.push((error, request) => (error instanceof ErrorClass ? cb(error, request) : undefined))
    }
    else {
      this.renderables.push(cbOrClass as RenderableCallback)
    }

    return this
  }

  /**
   * Register a custom error reporter. Returning `false` halts propagation to
   * subsequent reportables and the default error reporters. Pass an error class
   * first to narrow `error` automatically.
   */
  reportable(cb: ReportableCallback): this
  reportable<T extends Error>(errorClass: ErrorConstructor<T>, cb: ReportableCallback<T>): this
  reportable<T extends Error>(
    cbOrClass: ReportableCallback | ErrorConstructor<T>,
    cb?: ReportableCallback<T>,
  ): this {
    if (typeof cb === 'function') {
      const ErrorClass = cbOrClass as ErrorConstructor<T>
      this.reportables.push((error, context) => (error instanceof ErrorClass ? cb(error, context) : undefined))
    }
    else {
      this.reportables.push(cbOrClass as ReportableCallback)
    }

    return this
  }

  /**
   * Register a global context provider merged into every error report.
   */
  context(cb: ContextCallback): this {
    this.contextCallbacks.push(cb)
    return this
  }

  /**
   * Collect merged global context from all registered context callbacks and
   * active visible `@stacksjs/utils` `Context`.
   */
  getContext(error?: Error): Record<string, unknown> {
    const merged: Record<string, unknown> = {
      ...(readVisibleAppContext() ?? {}),
    }

    for (const cb of this.contextCallbacks) {
      try {
        const extra = cb(error)

        if (extra && typeof extra === 'object') {
          Object.assign(merged, extra)
        }
      }
      catch {
        // Context providers must never break error handling.
      }
    }

    return merged
  }

  /**
   * Add input field keys that should never be flashed to the session on validation errors.
   */
  dontFlash(keys: string | readonly string[]): this {
    const list = Array.isArray(keys) ? keys : [keys]

    for (const key of list) {
      if (typeof key === 'string' && key.length > 0) {
        this.dontFlashKeys.add(key)
      }
    }

    return this
  }

  /**
   * Get the current list of input keys excluded from session flashing.
   */
  getDontFlash(): string[] {
    return [...this.dontFlashKeys]
  }

  /**
   * Register a predicate deciding when errors should be rendered as JSON.
   */
  shouldRenderJsonWhen(cb: ShouldRenderJsonCallback): this {
    this.shouldRenderJsonCallbacks.push(cb)
    return this
  }

  /**
   * Evaluate whether the given request/error should be rendered as JSON.
   */
  shouldRenderJson(request?: Request, error?: unknown): boolean {
    const normalized = error !== undefined ? this.mapError(error) : new Error('Error')

    if (this.shouldRenderJsonCallbacks.length > 0) {
      return this.shouldRenderJsonCallbacks.some(cb => cb(request, normalized))
    }

    return defaultShouldRenderJson(request)
  }

  /**
   * Enable or disable RFC 9457 `application/problem+json` rendering for JSON responses.
   */
  useProblemDetails(enabled: boolean = true): this {
    this.problemDetailsEnabled = enabled
    return this
  }

  /**
   * Whether RFC 9457 Problem Details rendering is enabled.
   */
  isUsingProblemDetails(): boolean {
    return this.problemDetailsEnabled
  }

  /**
   * Evaluate mapping, `dontReport`, `throttle`, global `context`, and custom
   * `reportable` callbacks without invoking default reporters. Used by both
   * `Exceptions.report()` and `@stacksjs/logging`'s `report()` chokepoint so
   * `app/Exceptions.ts` rules apply consistently across HTTP, queue, scheduler,
   * and process-level error reporting.
   */
  prepareReport(
    err: unknown,
    context?: ErrorReportContext,
    options: { skipMap?: boolean } = {},
  ): PreparedExceptionReport {
    const mapped = options.skipMap ? normalizeError(err) : this.mapError(err)

    if (!this.shouldReport(mapped))
      return { shouldReport: false, halted: false, error: mapped, context: {} }

    for (const cb of this.throttleCallbacks) {
      try {
        if (!evaluateThrottleDecision(cb(mapped)))
          return { shouldReport: false, halted: false, error: mapped, context: {} }
      }
      catch {
        // Throttle errors must not swallow exceptions unexpectedly.
      }
    }

    const mergedContext: Record<string, unknown> = {
      ...this.getContext(mapped),
      ...(context ?? {}),
    }

    let halted = false

    for (const cb of this.reportables) {
      try {
        const result = cb(mapped, mergedContext)

        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          void Promise.resolve(result).catch(() => {})
        }
        else if (result === false) {
          halted = true
          break
        }
      }
      catch {
        // Custom reportables must not crash the reporting pipeline.
      }
    }

    return { shouldReport: true, halted, error: mapped, context: mergedContext }
  }

  /**
   * Report an error through mapping, `dontReport`, `throttle`, global `context`,
   * custom `reportable` callbacks, and finally the registered error reporters.
   *
   * Returns `true` if the error passed filters and was reported, `false` if skipped.
   */
  report(err: unknown, context?: ErrorReportContext): boolean {
    const prepared = this.prepareReport(err, context)
    if (!prepared.shouldReport)
      return false

    if (!prepared.halted) {
      const safeContext = Object.keys(prepared.context).length > 0
        ? redactSensitiveData(prepared.context) as ErrorReportContext
        : undefined
      captureError(prepared.error, safeContext)
    }

    return true
  }

  /**
   * Async counterpart to `report()` that awaits async `reportable` callbacks
   * and honors `Promise<false>` to halt subsequent reportables and default capture.
   */
  async reportAsync(err: unknown, context?: ErrorReportContext): Promise<boolean> {
    const mapped = this.mapError(err)

    if (!this.shouldReport(mapped))
      return false

    for (const cb of this.throttleCallbacks) {
      try {
        if (!evaluateThrottleDecision(cb(mapped)))
          return false
      }
      catch {
        // Throttle errors must not swallow exceptions unexpectedly.
      }
    }

    const mergedContext: Record<string, unknown> = {
      ...this.getContext(mapped),
      ...(context ?? {}),
    }

    let halted = false

    for (const cb of this.reportables) {
      try {
        const result = await cb(mapped, mergedContext)

        if (result === false) {
          halted = true
          break
        }
      }
      catch {
        // Custom reportables must not crash the reporting pipeline.
      }
    }

    if (!halted) {
      const safeContext = Object.keys(mergedContext).length > 0
        ? redactSensitiveData(mergedContext) as ErrorReportContext
        : undefined
      captureError(mapped, safeContext)
    }

    return true
  }

  /**
   * Render an error using registered `renderable` callbacks (in order), or
   * JSON / RFC 9457 Problem Details when `shouldRenderJson` is true.
   * Returns `undefined` if no renderable matched and JSON rendering is not requested.
   */
  async render(err: unknown, request?: Request): Promise<Response | undefined> {
    const mapped = this.mapError(err)

    for (const cb of this.renderables) {
      try {
        const response = await cb(mapped, request)
        if (response instanceof Response)
          return response
      }
      catch {
        // A failing custom renderable must not crash error rendering; continue to fallback.
      }
    }

    const accept = (request?.headers.get('accept') ?? '').toLowerCase()
    const wantsProblem = this.problemDetailsEnabled || accept.includes('application/problem+json')

    if (this.shouldRenderJson(request, mapped)) {
      const status = resolveHttpStatus(mapped)
      const exposeDetails = status < 500 || isExceptionDebugEnv()

      if (wantsProblem) {
        return createProblemDetailsResponse(mapped, request, { status, includeDetail: exposeDetails })
      }

      const errors = exposeDetails ? extractErrorsField(mapped) : undefined
      return new Response(safeJsonStringify({
        error: statusTitle(status),
        message: exposeDetails ? (mapped.message || statusTitle(status)) : statusTitle(status),
        ...(errors !== undefined ? { errors } : {}),
      }), {
        status,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
        },
      })
    }

    return undefined
  }

  /**
   * Whether any custom `renderable` callbacks have been registered.
   */
  hasRenderables(): boolean {
    return this.renderables.length > 0
  }

  /**
   * Run only the registered `renderable` callbacks (without falling back to
   * default JSON rendering). Returns `undefined` when none match.
   */
  async renderWithRenderables(err: unknown, request?: Request): Promise<Response | undefined> {
    if (this.renderables.length === 0)
      return undefined

    const mapped = this.mapError(err)

    for (const cb of this.renderables) {
      try {
        const response = await cb(mapped, request)
        if (response instanceof Response)
          return response
      }
      catch {
        // A failing custom renderable must not crash refusal rendering; continue to fallback.
      }
    }

    return undefined
  }

  /**
   * Reset all configured exception rules back to clean defaults (for tests).
   */
  reset(): this {
    this.dontReportClasses.clear()
    this.stopIgnoringClasses.clear()
    this.throttleCallbacks = []
    this.mappings = []
    this.renderables = []
    this.reportables = []
    this.contextCallbacks = []
    this.dontFlashKeys = new Set(DEFAULT_DONT_FLASH)
    this.syncDontFlashRegistry()
    this.shouldRenderJsonCallbacks = []
    this.problemDetailsEnabled = false
    loadedExceptionFiles.clear()
    return this
  }
}

export type { ExceptionsConfigurator }

/**
 * Laravel 11-style declarative exception configurator.
 * Pinned on `globalThis` so source and built subpaths share one registry.
 */
export const Exceptions: ExceptionsConfigurator = (
  (globalThis as Record<symbol, unknown>)[EXCEPTIONS_SINGLETON_KEY] as ExceptionsConfigurator | undefined
) ?? (() => {
  const instance = new ExceptionsConfigurator()
  ;(globalThis as Record<symbol, unknown>)[EXCEPTIONS_SINGLETON_KEY] = instance
  return instance
})()

const loadedExceptionFiles = new Set<string>()

/**
 * Load an application's optional `app/Exceptions.ts` at boot (stacksjs/stacks#3650),
 * mirroring `initializeAuthorization()` for `app/Gates.ts`.
 *
 * The file may register renderers at top level (`Exceptions.renderable(...)`)
 * and/or export a `default` or `register` function receiving `Exceptions`.
 * Idempotent per file path until `Exceptions.reset()` is called.
 */
export async function initializeExceptions(options: { base?: string } = {}): Promise<boolean> {
  let exceptionsPath: string

  if (options.base) {
    exceptionsPath = resolve(options.base, 'app/Exceptions.ts')
  }
  else {
    try {
      const p = await import('@stacksjs/path')
      exceptionsPath = p.appPath('Exceptions.ts')
    }
    catch {
      exceptionsPath = resolve(process.cwd(), 'app/Exceptions.ts')
    }
  }

  if (!existsSync(exceptionsPath))
    return false

  if (loadedExceptionFiles.has(exceptionsPath))
    return true

  loadedExceptionFiles.add(exceptionsPath)

  try {
    const mod = await import(exceptionsPath) as {
      default?: ((exceptions: ExceptionsConfigurator) => void | Promise<void>) | unknown
      register?: (exceptions: ExceptionsConfigurator) => void | Promise<void>
    }
    if (typeof mod.default === 'function')
      await mod.default(Exceptions)
    else if (typeof mod.register === 'function')
      await mod.register(Exceptions)
    return true
  }
  catch (err) {
    loadedExceptionFiles.delete(exceptionsPath)
    throw err
  }
}
