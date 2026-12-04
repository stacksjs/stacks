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
import { errorBody } from './error-body'
import { applySecurityHeaders, createSecurityHeaders } from './security-headers'

export { clearTrackedQueries, getQueryShapeCounts, trackQuery } from './query-tracking'

registerQueryTracker()

export type { ErrorResponseBody } from './error-body'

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
  if (extra)
    applySecurityHeaders(headers)
  headers.set('Content-Type', contentType)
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

function sanitizeData(data: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (!data || typeof data !== 'object' || depth >= MAX_SANITIZE_DEPTH) {
    return data
  }
  if (seen.has(data as object)) return CIRCULAR_PLACEHOLDER
  seen.add(data as object)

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
    else {
      sanitized[key] = value
    }
  }
  return sanitized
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
  },
): Promise<Response> {
  const status = options?.status || 500
  const errorHeaders = (error as Error & { headers?: Record<string, string> }).headers
  log.debug(`[error] ${status} ${error.message}`)
  const debugAllowed = isDebugAllowed()

  if (!debugAllowed) {
    // Production OR staging: JSON-first. Only render the HTML production
    // error page
    // when the client explicitly opted into HTML (top-level browser nav).
    // The old check required `Accept: application/json` literally, which
    // missed `Accept: */*` (curl + fetch default) and silently leaked an
    // HTML page to JSON-consuming clients.
    if (isApiRequest(request)) {
      // 4xx messages are meant for the caller (validation copy, dedupe vs.
      // invalid, field-level errors), so surface `error.name` / `error.message`
      // / `details` for client errors and keep masking 5xx to avoid leaking
      // internals. Mirrors `createMiddlewareErrorResponse` so an
      // `HttpError(4xx, …)` reads the same whether it's thrown from middleware
      // or an action handler. See stacksjs/stacks#1946.
      const isClientError = status >= 400 && status < 500
      const errDetails = (error as { details?: unknown }).details
      return new Response(
        buildErrorJson({
          error: isClientError ? (error.name || 'Client Error') : 'Internal Server Error',
          message: isClientError ? error.message : 'An unexpected error occurred.',
          status,
          details: isClientError && errDetails && typeof errDetails === 'object'
            ? errDetails as Record<string, unknown>
            : undefined,
        }),
        { status, headers: getJsonHeaders(errorHeaders) },
      )
    }
    const { renderProductionErrorPage } = await import('@stacksjs/error-handling/error-page')
    return new Response(renderProductionErrorPage(status), {
      status,
      headers: getErrorHeaders('text/html; charset=utf-8', errorHeaders),
    })
  }

  // Development: create full Ignition-style error page
  try {
    const { createErrorHandler } = await import('@stacksjs/error-handling/error-page')
    const handler = createErrorHandler(getErrorHandlerConfig())

    // Set framework info
    handler.setFramework('Stacks', process.env.STACKS_VERSION || '')

    // Set request context with body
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

    // Set user context if authenticated
    const userContext = await getUserContext(request)
    if (userContext) {
      handler.setUser(userContext)
    }

    // Set routing context if available
    if (options?.routingContext) {
      handler.setRouting(options.routingContext)
    }
    else if (options?.handlerPath) {
      // Create basic routing context from handler path
      handler.setRouting({
        controller: options.handlerPath,
      })
    }

    // Add tracked queries
    for (const query of getRecentQueries()) {
      handler.addQuery(query.query, query.time, query.connection)
    }

    // Decide JSON vs HTML via the shared `isApiRequest()` predicate so
    // every response path (errors, formatResult, 404s) makes the same call.
    // The Ignition-style HTML page only renders for explicit top-level
    // browser navigations; everything else — fetch, curl, API clients —
    // gets JSON.
    if (isApiRequest(request)) {
      // Return JSON error for API requests. Outside development, strip
      // the stack trace and recent-queries log — those leak file paths,
      // function names, query shapes, and (potentially) parameter
      // values that an attacker can use to fingerprint the deployment.
      // Staging used to receive the dev payload here, which leaked
      // details on shared infra (stacksjs/stacks#1859 H-10).
      const details: Record<string, unknown> = { handler: options?.handlerPath }
      if ((error as { details?: unknown }).details !== undefined)
        details.errorDetails = (error as { details?: unknown }).details
      if (isDebugAllowed()) {
        details.stack = error.stack?.split('\n').slice(0, 10)
        details.queries = getRecentQueries().slice(-10)
      }
      return new Response(
        buildErrorJson({
          error: error.name || 'Error',
          message: error.message,
          status,
          details,
        }),
        { status, headers: getJsonHeadersFull(errorHeaders) },
      )
    }

    // Return HTML error page. CORS origin: prefer the configured APP_URL.
    // Wildcard `*` for CORS on a 5xx response is safe-ish (no credentials),
    // but it's better DX to reflect the configured origin so curl/Postman
    // see consistent behavior with successful responses.
    const corsOrigin = process.env.APP_URL
      ? (process.env.APP_URL.startsWith('http') ? process.env.APP_URL : `https://${process.env.APP_URL}`)
      : (isDebugAllowed() ? '*' : request.headers.get('origin') ?? 'null')
    const html = await handler.render(error, status)
    return new Response(html, {
      status,
      headers: getErrorHeaders('text/html; charset=utf-8', {
        ...errorHeaders,
        'Access-Control-Allow-Origin': corsOrigin,
      }),
    })
  }
  catch (renderError) {
    // Fallback to simple error page if rendering fails
    console.error('[Error Handler] Failed to render error page:', renderError)
    const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    return new Response(`
      <html>
        <head><title>Error</title></head>
        <body>
          <h1>Error</h1>
          <p>${escapeHtml(error.message)}</p>
          <pre>${escapeHtml(error.stack || '')}</pre>
        </body>
      </html>
    `, {
      status,
      headers: getErrorHeaders('text/html; charset=utf-8', errorHeaders),
    })
  }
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
  const status = error.statusCode ?? error.status ?? 500
  const isDevelopment = isDebugAllowed()

  // For 4xx errors, answer in the shape the caller asked for.
  if (status >= 400 && status < 500) {
    if (isApiRequest(request)) {
      // Merge in any per-error headers (e.g. `Retry-After` from
      // rate-limit 429s — stacksjs/stacks#1870 R-8). JSON headers
      // win on collision so content-type stays correct.
      const headers = getJsonHeaders(error.headers)
      return new Response(
        buildErrorJson({
          error: error.name || 'ClientError',
          message: error.message,
          status,
        }),
        { status, headers },
      )
    }

    /*
     * A browser navigation gets the page, not the JSON.
     *
     * `createErrorResponse` has always asked `isApiRequest` before choosing a
     * shape, and its comment says this function mirrors it. It did not: every
     * 4xx raised by middleware answered in JSON whatever the caller was, so a
     * form post that failed the CSRF check put `{"error":"HttpError",...}` on
     * screen instead of the 403 page. The same was true of every other 4xx a
     * middleware raises before an action is ever reached - the 401 from auth,
     * the 429 from the rate limiter, maintenance mode - which is the whole
     * class of error a visitor is most likely to meet.
     *
     * In development the full error page is more use than the production one,
     * and it is the same page `createErrorResponse` draws there, so defer to
     * it rather than keeping a second opinion about what a developer sees.
     */
    if (isDevelopment)
      return await createErrorResponse(error, request, { status })

    const { renderProductionErrorPage } = await import('@stacksjs/error-handling/error-page')
    return new Response(renderProductionErrorPage(status), {
      status,
      headers: getErrorHeaders('text/html; charset=utf-8', error.headers),
    })
  }

  // For 5xx errors in development, show full error page
  if (isDevelopment) {
    return await createErrorResponse(error, request, { status })
  }

  // Production 5xx: JSON for API clients, branded HTML page for browser navigations
  if (!isApiRequest(request)) {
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

  if (isDevelopment) {
    const error = new Error(`Route not found: ${path}`)
    error.name = 'NotFoundError'
    return await createErrorResponse(error, request, { status: 404 })
  }

  // Production: JSON-first 404. Only render the HTML production page when
  // the client explicitly opted into HTML (top-level browser nav).
  if (isApiRequest(request)) {
    return new Response(
      buildErrorJson({
        error: 'NotFound',
        message: `Route not found: ${path}`,
        status: 404,
      }),
      { status: 404, headers: getJsonHeaders() },
    )
  }

  const { renderProductionErrorPage } = await import('@stacksjs/error-handling/error-page')
  return new Response(renderProductionErrorPage(404), {
    status: 404,
    headers: getErrorHeaders('text/html; charset=utf-8'),
  })
}
