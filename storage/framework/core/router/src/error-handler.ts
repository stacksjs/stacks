/**
 * Stacks Error Handler - Ignition-style error pages
 *
 * Provides beautiful development error pages with full stack traces,
 * database queries, and request context.
 */

import type { EnhancedRequest } from '@stacksjs/bun-router'
import process from 'node:process'
import { log } from '@stacksjs/logging/runtime'
import type { ErrorPageConfig } from '@stacksjs/error-handling'
import { isApiRequest } from './api-shape'
import { getRecentQueries, isDebugAllowed, registerQueryTracker } from './query-tracking'
import type { ErrorBodyOptions } from './error-body'
import { errorBody, wantsProblemJson } from './error-body'
import { applySecurityHeaders, createSecurityHeaders } from './security-headers'

export {
  clearTrackedQueries,
  configureN1Detection,
  getN1DetectionConfig,
  getQueryShapeCounts,
  NPlusOneQueryError,
  resetN1DetectionConfig,
  runWithQueryTracking,
  trackQuery,
} from './query-tracking'

export type { N1DetectionConfig, N1DetectionMode, N1Violation, ResolvedN1DetectionConfig } from './query-tracking'

registerQueryTracker()

let cachedErrorPageModulePromise: Promise<typeof import('@stacksjs/error-handling/error-page')> | undefined

function getErrorPageModule(): Promise<typeof import('@stacksjs/error-handling/error-page')> {
  return cachedErrorPageModulePromise ??= import('@stacksjs/error-handling/error-page')
}

export type { ErrorResponseBody } from './error-body'

interface ExceptionsModuleLike {
  Exceptions: {
    mapError: (err: unknown) => Error
    shouldReport: (err: unknown) => boolean
    shouldRenderJson: (request?: Request, error?: unknown) => boolean
    isUsingProblemDetails: () => boolean
    render: (err: unknown, request?: Request) => Promise<Response | undefined>
    renderables?: Array<(error: Error, request?: Request) => Response | undefined | null | Promise<Response | undefined | null>>
    shouldRenderJsonCallbacks?: Array<(request: Request | undefined, error: Error) => boolean>
  }
  createProblemDetailsResponse: (
    error: unknown,
    request?: Request,
    options?: {
      status?: number
      includeDetail?: boolean
      type?: string
      title?: string
      instance?: string
      extensions?: Record<string, unknown>
    },
  ) => Response
}

interface PulseExceptionRecorderLike {
  recordException: (input: { name: string, message: string, file?: string, line?: number }) => void
}

let cachedExceptionsModule: Promise<ExceptionsModuleLike | null> | undefined
let cachedPulseExceptionRecorder: Promise<PulseExceptionRecorderLike | null> | undefined

function loadExceptionsModule(): Promise<ExceptionsModuleLike | null> {
  if (!cachedExceptionsModule) {
    cachedExceptionsModule = import('@stacksjs/error-handling/exceptions')
      .then((mod) => {
        if (mod && mod.Exceptions && typeof mod.createProblemDetailsResponse === 'function')
          return mod as unknown as ExceptionsModuleLike

        return null
      })
      .catch(() => null)
  }

  return cachedExceptionsModule
}

function loadPulseExceptionRecorder(): Promise<PulseExceptionRecorderLike | null> {
  if (!cachedPulseExceptionRecorder) {
    const spec = '@stacksjs/debugbar'
    cachedPulseExceptionRecorder = import(spec)
      .then((mod: Record<string, unknown>) => {
        const pulse = mod?.Pulse as PulseExceptionRecorderLike | undefined
        if (pulse && typeof pulse.recordException === 'function')
          return pulse

        return null
      })
      .catch(() => null)
  }

  return cachedPulseExceptionRecorder
}

function extractErrorLocation(error: Error): { file?: string, line?: number } {
  const stack = error.stack
  if (!stack) return {}

  for (const rawLine of stack.split('\n').slice(1)) {
    const match = rawLine.match(/\(?([^()\s]+):(\d+):\d+\)?/)

    if (match) {
      const lineNum = Number.parseInt(match[2]!, 10)
      return {
        file: match[1],
        line: Number.isFinite(lineNum) ? lineNum : undefined,
      }
    }
  }

  return {}
}

async function recordExceptionToPulse(error: Error, shouldReport: boolean): Promise<void> {
  if (!shouldReport)
    return

  try {
    const pulse = await loadPulseExceptionRecorder()
    if (!pulse) return

    const loc = extractErrorLocation(error)
    pulse.recordException({
      name: error.name || 'Error',
      message: error.message || 'Unknown error',
      ...(loc.file ? { file: loc.file } : {}),
      ...(loc.line !== undefined ? { line: loc.line } : {}),
    })
  }
  catch {
    // Telemetry must never interfere with error rendering.
  }
}

function resolveStatusFromError(error: Error, explicitStatus?: number, preferErrorStatus = false): number {
  const errObj = error as Error & { statusCode?: unknown, status?: unknown }
  const errStatus = typeof errObj.statusCode === 'number' && Number.isInteger(errObj.statusCode) && errObj.statusCode >= 400 && errObj.statusCode <= 599
    ? errObj.statusCode
    : (typeof errObj.status === 'number' && Number.isInteger(errObj.status) && errObj.status >= 400 && errObj.status <= 599
        ? errObj.status
        : undefined)

  if (preferErrorStatus && errStatus !== undefined)
    return errStatus
  if (typeof explicitStatus === 'number' && Number.isInteger(explicitStatus) && explicitStatus >= 400 && explicitStatus <= 599)
    return explicitStatus
  if (errStatus !== undefined)
    return errStatus

  return 500
}

function withErrorHeaders(response: Response, extra?: Record<string, string>): Response {
  const headers = new Headers(response.headers)

  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (!headers.has(k))
        headers.set(k, v)
    }
  }

  applySecurityHeaders(headers)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

async function resolveDeclarativeExceptions(
  error: Error,
  request: Request | EnhancedRequest,
  explicitStatus?: number,
): Promise<{
  error: Error
  status: number
  shouldReport: boolean
  customResponse?: Response
  wantsJsonOverride?: boolean
  wantsProblemDetails: boolean
  createProblemDetails?: ExceptionsModuleLike['createProblemDetailsResponse']
}> {
  const mod = await loadExceptionsModule()
  const rawReq = request as unknown as Request
  const acceptsProblem = wantsProblemJson(request.headers)

  if (!mod) {
    return {
      error,
      status: resolveStatusFromError(error, explicitStatus),
      shouldReport: true,
      wantsProblemDetails: acceptsProblem,
    }
  }

  const { Exceptions, createProblemDetailsResponse } = mod
  const mappedError = Exceptions.mapError(error)
  const wasMapped = mappedError !== error
  const status = resolveStatusFromError(mappedError, explicitStatus, wasMapped)
  const shouldReport = Exceptions.shouldReport(mappedError)

  const renderables = Exceptions.renderables
  if (Array.isArray(renderables) && renderables.length > 0) {
    for (const cb of renderables) {
      try {
        const rendered = await cb(mappedError, rawReq)
        if (rendered instanceof Response) {
          return {
            error: mappedError,
            status: rendered.status,
            shouldReport,
            customResponse: rendered,
            wantsProblemDetails: false,
          }
        }
      }
      catch (renderErr) {
        log.warn('[Router] Exceptions.renderable() callback threw; falling through to default error handler', { error: renderErr })
      }
    }
  }

  const hasCustomShouldRenderJson = Array.isArray(Exceptions.shouldRenderJsonCallbacks)
    && Exceptions.shouldRenderJsonCallbacks.length > 0
  const wantsJsonOverride = hasCustomShouldRenderJson
    ? Exceptions.shouldRenderJson(rawReq, mappedError)
    : undefined
  const wantsProblemDetails = Exceptions.isUsingProblemDetails() || acceptsProblem

  return {
    error: mappedError,
    status,
    shouldReport,
    wantsJsonOverride,
    wantsProblemDetails,
    createProblemDetails: createProblemDetailsResponse,
  }
}

function buildErrorJson(opts: ErrorBodyOptions): string {
  return JSON.stringify(errorBody(opts))
}

/**
 * Single source of truth for "is this deployment allowed to surface
 * debug info (stack traces, recent queries, error names) to API
 * clients?" Default-deny: only an explicit `APP_ENV='development'`
 * (or `NODE_ENV='development'` when APP_ENV is unset) opts in.
 *
 * The previous predicates were asymmetric: `isDevelopment` checked
 * `APP_ENV !== 'production' && NODE_ENV !== 'production'`, which
 * treated `APP_ENV='staging'` as "development" and leaked stack
 * traces + recent-query shapes to staging API clients. Staging
 * deployments often touch real data and real third-party tokens, so
 * those leaks are exploitable. See stacksjs/stacks#1859 H-10.
 */
function getErrorHeaders(contentType: string, extra?: Record<string, string>): Headers {
  const headers = extra ? new Headers(extra) : createSecurityHeaders()
  // The type goes on first, so a JSON error takes the API policy a
  // compliance profile sets (stacksjs/stacks#3616). Headers the error named
  // itself, or the template already carries, are kept.
  headers.set('Content-Type', contentType)
  if (!headers.has('cache-control'))
    headers.set('Cache-Control', 'private, no-store')
  applySecurityHeaders(headers)
  return headers
}

function getJsonHeaders(extra?: Record<string, string>): Headers {
  // CORS headers used to be emitted here directly using `APP_URL` env,
  // independent of the configured CORS policy. That meant error
  // responses could advertise different allowed origins than success
  // responses (and in dev defaulted to `*` regardless of policy).
  // The router's post-response CORS wrapper now owns all CORS header
  // injection, applying the configured policy uniformly to success
  // and error paths. See stacksjs/stacks#1859 H-3.
  return getErrorHeaders('application/json', extra)
}

function getJsonHeadersFull(extra?: Record<string, string>): Headers {
  // Same rationale as `getJsonHeaders` — defer CORS to the post-response
  // wrapper rather than emit policy-inconsistent headers from here.
  return getJsonHeaders(extra)
}

/**
 * Get the error handler configuration
 */
function getErrorHandlerConfig(): ErrorPageConfig {
  return {
    appName: process.env.APP_NAME || 'Stacks',
    theme: 'auto',
    showEnvironment: true,
    showQueries: true,
    showRequest: true,
    enableCopyMarkdown: true,
    snippetLines: 8,
    basePaths: [process.cwd()],
  }
}

/**
 * Sensitive fields that should be hidden in error pages
 */
/**
 * Patterns for detecting sensitive fields (matched case-insensitively).
 * Each entry is checked via `lowerKey.includes(pattern)`.
 */
const SENSITIVE_PATTERNS = [
  'password',
  'secret',
  'token',
  'api_key',
  'apikey',
  'access_key',
  'accesskey',
  'private_key',
  'privatekey',
  'credit_card',
  'creditcard',
  'card_number',
  'cardnumber',
  'cvv',
  'cvc',
  'otp',
  'totp',
  'recovery',
  'passphrase',
  'private_key',
  'access_key',
  'ssn',
  'authorization',
  'credential',
  'aws_secret',
  'aws_access',
  'database_password',
  'db_password',
  'encryption_key',
  'signing_key',
  'bearer',
  'session_id',
  'sessionid',
  'cookie',
]

/**
 * Sanitize object by hiding sensitive fields.
 *
 * Walks objects + arrays, redacting any field whose key matches a
 * sensitive pattern (token/password/secret/etc). Cycle-safe via a
 * WeakSet — a circular request body (or an Express-style req object
 * that links back to itself through `req.connection.server.connections`)
 * used to send the recursion past `MAX_SANITIZE_DEPTH` and silently
 * truncate; cycle detection keeps the structure intact while still
 * bounding work.
 */
const MAX_SANITIZE_DEPTH = 10
const CIRCULAR_PLACEHOLDER = '[Circular]'

const INLINE_BEARER_REGEX = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi

function scrubInlineSecrets(value: string): string {
  return value.replace(INLINE_BEARER_REGEX, 'Bearer ********')
}

export function sanitizeData(data: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof data === 'string') {
    return scrubInlineSecrets(data)
  }

  if (!data || typeof data !== 'object' || depth >= MAX_SANITIZE_DEPTH) {
    return data
  }

  if (seen.has(data as object)) return CIRCULAR_PLACEHOLDER

  seen.add(data as object)

  try {
    if (Array.isArray(data)) {
      return data.map(item => sanitizeData(item, depth + 1, seen))
    }

    const sanitized: Record<string, unknown> = {}

    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      const lowerKey = key.toLowerCase()

      if (SENSITIVE_PATTERNS.some(pattern => lowerKey.includes(pattern))) {
        sanitized[key] = '********'
      }
      else if (typeof value === 'object' && value !== null) {
        sanitized[key] = sanitizeData(value, depth + 1, seen)
      }
      else if (typeof value === 'string') {
        sanitized[key] = scrubInlineSecrets(value)
      }
      else {
        sanitized[key] = value
      }
    }

    return sanitized
  }
  finally {
    seen.delete(data as object)
  }
}

/**
 * Get request body from enhanced request (already parsed)
 */
function getRequestBody(request: Request | EnhancedRequest): unknown {
  const req = request as EnhancedRequest
  if (req.jsonBody) {
    return sanitizeData(req.jsonBody)
  }

  if (req.formBody) {
    return sanitizeData(req.formBody)
  }

  return undefined
}

/**
 * Get user context from authenticated user on request
 */
async function getUserContext(request: Request | EnhancedRequest): Promise<{ id?: string | number, email?: string, name?: string } | undefined> {
  const req = request as EnhancedRequest
  // Check if user was set by auth middleware. Its columns are the app's,
  // so the ones read here are read only when they are text.
  const authed: { readonly id: number | string, readonly email?: unknown, readonly name?: unknown, readonly username?: unknown } | undefined = req._authenticatedUser

  if (authed) {
    const text = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined
    return {
      id: authed.id,
      email: text(authed.email),
      name: text(authed.name) ?? text(authed.username),
    }
  }

  return undefined
}

/**
 * Create an Ignition-style error response for development
 */
export async function createErrorResponse(
  error: Error,
  request: Request | EnhancedRequest,
  options?: {
    status?: number
    handlerPath?: string
    routingContext?: {
      controller?: string
      routeName?: string
      middleware?: string[]
    }
    /** @internal Already-resolved declarative exception metadata to prevent double mapping/Pulse recording. */
    _resolved?: Awaited<ReturnType<typeof resolveDeclarativeExceptions>>
  },
): Promise<Response> {
  const declarative = options?._resolved ?? await resolveDeclarativeExceptions(error, request, options?.status)
  const effectiveError = declarative.error
  const status = declarative.status
  const errorHeaders = (effectiveError as Error & { headers?: Record<string, string> }).headers

  if (!options?._resolved && status >= 500) {
    void recordExceptionToPulse(effectiveError, declarative.shouldReport)
  }

  if (declarative.customResponse) {
    return withErrorHeaders(declarative.customResponse, errorHeaders)
  }

  const wantsJson = declarative.wantsJsonOverride !== undefined
    ? declarative.wantsJsonOverride
    : isApiRequest(request)

  if (declarative.wantsProblemDetails && (wantsJson || wantsProblemJson(request.headers)) && declarative.createProblemDetails) {
    const problemResponse = declarative.createProblemDetails(effectiveError, request as unknown as Request, {
      status,
      includeDetail: isDebugAllowed() || status < 500,
    })
    return withErrorHeaders(problemResponse, errorHeaders)
  }

  log.debug(`[error] ${status} ${effectiveError.message}`)
  const debugAllowed = isDebugAllowed()

  if (!debugAllowed) {
    if (wantsJson) {
      const isClientError = status >= 400 && status < 500
      const errDetails = (effectiveError as { details?: unknown }).details
      return new Response(
        buildErrorJson({
          error: isClientError ? (effectiveError.name || 'Client Error') : 'Internal Server Error',
          message: isClientError ? effectiveError.message : 'An unexpected error occurred.',
          status,
          details: isClientError && errDetails && typeof errDetails === 'object'
            ? errDetails as Record<string, unknown>
            : undefined,
        }),
        { status, headers: getJsonHeaders(errorHeaders) },
      )
    }

    const { renderProductionErrorPage } = await getErrorPageModule()
    return new Response(renderProductionErrorPage(status), {
      status,
      headers: getErrorHeaders('text/html; charset=utf-8', errorHeaders),
    })
  }

  // Development: create full Ignition-style error page
  try {
    const { createErrorHandler } = await getErrorPageModule()
    const handler = createErrorHandler(getErrorHandlerConfig())

    handler.setFramework('Stacks', process.env.STACKS_VERSION || '')

    const requestBody = getRequestBody(request)

    if (requestBody) {
      const url = new URL(request.url)
      handler.setRequest({
        method: request.method,
        url: request.url,
        headers: Object.fromEntries(request.headers.entries()),
        queryParams: Object.fromEntries(url.searchParams.entries()),
        body: requestBody,
      })
    }
    else {
      handler.setRequest(request)
    }

    const userContext = await getUserContext(request)

    if (userContext) {
      handler.setUser(userContext)
    }

    if (options?.routingContext) {
      handler.setRouting(options.routingContext)
    }
    else if (options?.handlerPath) {
      handler.setRouting({
        controller: options.handlerPath,
      })
    }

    for (const query of getRecentQueries()) {
      handler.addQuery(query.query, query.time, query.connection)
    }

    if (wantsJson) {
      const rawDetails = (effectiveError as { details?: unknown }).details
      const details = rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails)
        ? rawDetails as Record<string, unknown>
        : undefined
      const debug: Record<string, unknown> = {}
      if (options?.handlerPath)
        debug.handler = options.handlerPath

      if (isDebugAllowed()) {
        debug.stack = effectiveError.stack?.split('\n').slice(0, 10)
        debug.queries = getRecentQueries().slice(-10)
      }

      return new Response(
        buildErrorJson({
          error: effectiveError.name || 'Error',
          message: effectiveError.message,
          status,
          ...(details ? { details } : {}),
          ...(Object.keys(debug).length > 0 ? { debug } : {}),
        }),
        { status, headers: getJsonHeadersFull(errorHeaders) },
      )
    }

    const html = await handler.render(effectiveError, status)
    return new Response(html, {
      status,
      headers: getErrorHeaders('text/html; charset=utf-8', errorHeaders),
    })
  }
  catch (renderError) {
    console.error('[Error Handler] Failed to render error page:', renderError)

    if (wantsJson) {
      return new Response(
        buildErrorJson({
          error: effectiveError.name || 'Internal Server Error',
          message: effectiveError.message || 'An unexpected error occurred.',
          status,
        }),
        { status, headers: getJsonHeadersFull(errorHeaders) },
      )
    }

    const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    return new Response(`
      <html>
        <head><title>Error</title></head>
        <body>
          <h1>Error</h1>
          <p>${escapeHtml(effectiveError.message)}</p>
          <pre>${escapeHtml(effectiveError.stack || '')}</pre>
        </body>
      </html>
    `, {
      status,
      headers: getErrorHeaders('text/html; charset=utf-8', errorHeaders),
    })
  }
}

/**
 * Route framework-generated 404 (unmatched path) and 405 (Method Not Allowed)
 * responses from bun-router through registered `Exceptions.renderable()`
 * callbacks (stacksjs/stacks#3650).
 *
 * Returns `null` immediately when no renderables are registered or none match,
 * leaving default responses untouched. On a 405, preserves or attaches the
 * `Allow` header on the rendered response.
 */
export async function renderRouterRefusalResponse(
  response: Response,
  request: Request | EnhancedRequest,
  options: { isUnmatched404?: boolean } = {},
): Promise<Response | null> {
  if (response.status !== 404 && response.status !== 405)
    return null

  const mod = await loadExceptionsModule()
  const renderables = mod?.Exceptions?.renderables
  if (!mod || !Array.isArray(renderables) || renderables.length === 0)
    return null

  const reqId = (request as EnhancedRequest)._requestId as string | undefined
    ?? response.headers.get('x-request-id')
    ?? undefined

  let allowed: string[] = []
  let allowHeader = response.headers.get('allow') ?? ''

  if (response.status === 404) {
    if (!options.isUnmatched404)
      return null
  }
  else {
    // 405: recognize router-generated Method Not Allowed responses (which carry
    // `Allow` or `{ message: 'Method Not Allowed', allowed: [...] }`), leaving
    // custom action-authored 405 responses alone unless they match that shape.
    let isRouter405 = Boolean(allowHeader)

    if (response.headers.get('content-type')?.includes('json')) {
      try {
        const body = JSON.parse(await response.clone().text()) as Record<string, unknown>

        if (Array.isArray(body?.allowed)) {
          allowed = body.allowed.filter((m): m is string => typeof m === 'string' && m.length > 0)
          isRouter405 = true
        }
        else if (body?.message === 'Method Not Allowed' && body?.success === false) {
          isRouter405 = true
        }
      }
      catch {
        // Non-JSON body; rely on Allow header check above.
      }
    }

    if (!isRouter405)
      return null

    if (allowed.length === 0 && allowHeader)
      allowed = allowHeader.split(',').map(s => s.trim()).filter(Boolean)
    if (!allowHeader && allowed.length > 0)
      allowHeader = allowed.join(', ')
  }

  const err = new Error(response.status === 405 ? 'Method Not Allowed' : 'Not Found') as Error & {
    status: number
    statusCode: number
    allowed?: string[]
    headers?: Record<string, string>
    requestId?: string
  }
  err.name = response.status === 405 ? 'Method Not Allowed' : 'Not Found'
  err.status = response.status
  err.statusCode = response.status

  if (response.status === 405) {
    err.allowed = allowed
    if (allowHeader)
      err.headers = { Allow: allowHeader }
  }

  if (reqId)
    err.requestId = reqId

  const mapped = mod.Exceptions.mapError(err)
  const rawReq = request as unknown as Request

  for (const cb of renderables) {
    try {
      const rendered = await cb(mapped, rawReq)

      if (rendered instanceof Response) {
        const extraHeaders: Record<string, string> = {}
        if (response.status === 405 && allowHeader && !rendered.headers.has('allow'))
          extraHeaders.Allow = allowHeader
        if (reqId && !rendered.headers.has('x-request-id'))
          extraHeaders['X-Request-ID'] = reqId
        return Object.keys(extraHeaders).length > 0
          ? withErrorHeaders(rendered, extraHeaders)
          : rendered
      }
    }
    catch (renderErr) {
      log.warn('[Router] Exceptions.renderable() callback threw during refusal rendering; falling through', { error: renderErr })
    }
  }

  return null
}

/**
 * Create a middleware error response (401, 403, etc.)
 *
 * Reads `statusCode` OR `status` off the error so both shapes are honored:
 * - middleware that throws `Object.assign(new Error('msg'), { statusCode: 401 })`
 * - framework HttpError instances where the field is named `status`
 *
 * Without the `status` fallback, every `HttpError(401, …)` throw from auth or
 * validation middleware leaks out as a 500 with an Ignition error page —
 * which is what we used to ship for `GET /api/me` without a token.
 */
export async function createMiddlewareErrorResponse(
  error: Error & { statusCode?: number, status?: number, headers?: Record<string, string> },
  request: Request | EnhancedRequest,
): Promise<Response> {
  const declarative = await resolveDeclarativeExceptions(error, request, error.statusCode ?? error.status)
  const effectiveError = declarative.error as Error & { statusCode?: number, status?: number, headers?: Record<string, string> }
  const status = declarative.status
  const isDevelopment = isDebugAllowed()

  if (status >= 500) {
    void recordExceptionToPulse(effectiveError, declarative.shouldReport)
  }

  if (declarative.customResponse) {
    return withErrorHeaders(declarative.customResponse, effectiveError.headers)
  }

  const wantsJson = declarative.wantsJsonOverride !== undefined
    ? declarative.wantsJsonOverride
    : isApiRequest(request)

  if (declarative.wantsProblemDetails && (wantsJson || wantsProblemJson(request.headers)) && declarative.createProblemDetails) {
    const problemResponse = declarative.createProblemDetails(effectiveError, request as unknown as Request, {
      status,
      includeDetail: isDevelopment || status < 500,
    })
    return withErrorHeaders(problemResponse, effectiveError.headers)
  }

  // For 4xx errors, answer in the shape the caller asked for.
  if (status >= 400 && status < 500) {
    if (wantsJson) {
      const headers = getJsonHeaders(effectiveError.headers)
      // An HttpError's `details` reach the client, as they do when an action
      // throws one: a middleware refusal can say which refusal it is (the
      // `email_not_verified` code from `verified`) rather than only a sentence.
      const errDetails = (effectiveError as { details?: unknown }).details
      return new Response(
        buildErrorJson({
          error: effectiveError.name || 'ClientError',
          message: effectiveError.message,
          status,
          details: errDetails && typeof errDetails === 'object' ? errDetails as Record<string, unknown> : undefined,
        }),
        { status, headers },
      )
    }

    if (isDevelopment)
      return await createErrorResponse(effectiveError, request, { status, _resolved: declarative })

    const { renderProductionErrorPage } = await import('@stacksjs/error-handling/error-page')
    return new Response(renderProductionErrorPage(status), {
      status,
      headers: getErrorHeaders('text/html; charset=utf-8', effectiveError.headers),
    })
  }

  // For 5xx errors in development, show full error page
  if (isDevelopment) {
    return await createErrorResponse(effectiveError, request, { status, _resolved: declarative })
  }

  // Production 5xx: JSON for API clients, branded HTML page for browser navigations
  if (!wantsJson) {
    const { renderProductionErrorPage } = await import('@stacksjs/error-handling/error-page')
    return new Response(renderProductionErrorPage(status), {
      status,
      headers: getErrorHeaders('text/html; charset=utf-8'),
    })
  }

  return new Response(
    buildErrorJson({
      error: 'Internal Server Error',
      message: 'An unexpected error occurred.',
      status,
    }),
    { status, headers: getJsonHeaders() },
  )
}

/**
 * Create a validation error response
 */
export function createValidationErrorResponse(
  errors: Record<string, string[]>,
  _request: Request | EnhancedRequest,
): Response {
  return new Response(
    buildErrorJson({
      error: 'ValidationError',
      message: 'Validation failed',
      status: 422,
      details: { errors },
    }),
    { status: 422, headers: getJsonHeaders() },
  )
}

/**
 * Create a 404 Not Found response
 */
export async function createNotFoundResponse(
  path: string,
  request: Request | EnhancedRequest,
): Promise<Response> {
  const isDevelopment = isDebugAllowed()
  const error = Object.assign(new Error(`Route not found: ${path}`), {
    name: isDevelopment ? 'NotFoundError' : 'NotFound',
    status: 404,
  })

  if (isDevelopment) {
    return await createErrorResponse(error, request, { status: 404 })
  }

  const declarative = await resolveDeclarativeExceptions(error, request, 404)
  const effectiveError = declarative.error
  const status = declarative.status
  const errorHeaders = (effectiveError as Error & { headers?: Record<string, string> }).headers

  if (declarative.customResponse) {
    return withErrorHeaders(declarative.customResponse, errorHeaders)
  }

  const wantsJson = declarative.wantsJsonOverride !== undefined
    ? declarative.wantsJsonOverride
    : isApiRequest(request)

  if (declarative.wantsProblemDetails && (wantsJson || wantsProblemJson(request.headers)) && declarative.createProblemDetails) {
    const problemResponse = declarative.createProblemDetails(effectiveError, request as unknown as Request, {
      status,
      includeDetail: true,
    })
    return withErrorHeaders(problemResponse, errorHeaders)
  }

  // Production: JSON-first 404. Only render the HTML production page when
  // the client explicitly opted into HTML (top-level browser nav).
  if (wantsJson) {
    return new Response(
      buildErrorJson({
        error: effectiveError.name || 'NotFound',
        message: effectiveError.message || `Route not found: ${path}`,
        status,
      }),
      { status, headers: getJsonHeaders(errorHeaders) },
    )
  }

  const { renderProductionErrorPage } = await getErrorPageModule()
  return new Response(renderProductionErrorPage(status), {
    status,
    headers: getErrorHeaders('text/html; charset=utf-8', errorHeaders),
  })
}
