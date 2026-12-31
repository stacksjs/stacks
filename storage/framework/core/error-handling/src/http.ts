import {
  createErrorHandler,
  HTTP_ERRORS,
  renderProductionErrorPage,
} from './error-page'
import type {
  ErrorPageConfig,
  RequestContext,
  RoutingContext,
} from './error-page'
import { createProblemDetailsResponse } from './exceptions'
import { HttpError, type HttpErrorStatus, resolveErrorStatus } from './http-error'

export { HttpError } from './http-error'
export type { HttpErrorStatus } from './http-error'

export type HttpErrorFormat = 'problem' | 'json' | 'html'

export interface HttpErrorHandlerOptions {
  isDevelopment?: boolean
  config?: ErrorPageConfig
}

const ERROR_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
}

function readAcceptHeader(request?: Request | RequestContext): string {
  if (!request)
    return ''
  if (request instanceof Request)
    return request.headers.get('accept') ?? ''

  const headers = request.headers
  if (!headers)
    return ''
  if (typeof (headers as unknown as Headers).get === 'function')
    return (headers as unknown as Headers).get('accept') ?? ''

  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'accept' && typeof v === 'string')
      return v
  }

  return ''
}

function negotiateExplicitAcceptFormat(request?: Request | RequestContext): HttpErrorFormat {
  const accept = readAcceptHeader(request)
  if (!accept)
    return 'html'

  let bestProblemQ = -1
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

    if (type === 'application/problem+json') {
      if (q > bestProblemQ) bestProblemQ = q
      if (q > bestJsonQ) bestJsonQ = q
    }
    else if (type === 'application/json' || (type.startsWith('application/') && type.endsWith('+json'))) {
      if (q > bestJsonQ) bestJsonQ = q
    }
    else if (type === 'text/html') {
      if (q > bestHtmlQ) bestHtmlQ = q
    }
  }

  if (bestProblemQ > 0 && bestProblemQ >= bestHtmlQ && bestProblemQ >= bestJsonQ)
    return 'problem'
  if (bestJsonQ > 0 && bestJsonQ >= bestHtmlQ)
    return 'json'

  return 'html'
}

function withErrorHeaders(response: Response): Response {
  const headers = new Headers(response.headers)

  for (const [k, v] of Object.entries(ERROR_RESPONSE_HEADERS)) {
    if (!headers.has(k))
      headers.set(k, v)
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function extractRequestPathname(request?: Request | RequestContext): string | undefined {
  const url = request?.url
  if (!url)
    return undefined

  try {
    return new URL(url).pathname
  }
  catch {
    return url
  }
}

/**
 * HTTP error handler with Ignition-style error pages and RFC 9110
 * content negotiation (`application/problem+json`, `application/json`, `text/html`).
 */
export class HttpErrorHandler {
  private handler = createErrorHandler()
  private isDevelopment: boolean
  private rawRequest?: Request | RequestContext

  constructor(options?: HttpErrorHandlerOptions) {
    const env = (process.env.APP_ENV ?? process.env.NODE_ENV ?? '').trim().toLowerCase()
    const debugFlag = (process.env.APP_DEBUG ?? '').trim().toLowerCase()
    const debugDisabled = debugFlag === 'false' || debugFlag === '0'
    this.isDevelopment = options?.isDevelopment ?? ((env === 'development' || env === 'local') && !debugDisabled)

    const effectiveConfig: ErrorPageConfig | undefined = this.isDevelopment
      ? {
          ...options?.config,
          ...(options?.config?.forceDebug === undefined ? { forceDebug: true } : {}),
        }
      : options?.config

    if (effectiveConfig) {
      this.handler = createErrorHandler(effectiveConfig)
    }

    // Set framework info
    this.handler.setFramework('Stacks')
  }

  /**
   * Set request context
   */
  setRequest(request: Request | RequestContext): this {
    this.rawRequest = request
    this.handler.setRequest(request)
    return this
  }

  /**
   * Set routing context
   */
  setRouting(routing: RoutingContext): this {
    this.handler.setRouting(routing)
    return this
  }

  /**
   * Add a query to track
   */
  addQuery(query: string, time?: number, connection?: string): this {
    this.handler.addQuery(query, time, connection)
    return this
  }

  /**
   * Handle an error and return a content-negotiated HTTP response
   */
  async handle(error: Error, status?: HttpErrorStatus): Promise<Response> {
    const safeStatus = resolveErrorStatus(error, status)
    const format = negotiateExplicitAcceptFormat(this.rawRequest)

    if (format === 'problem') {
      const rawReq = this.rawRequest instanceof Request ? this.rawRequest : undefined
      const problemRes = createProblemDetailsResponse(error, rawReq, {
        status: safeStatus,
        includeDetail: this.isDevelopment || safeStatus < 500,
        instance: rawReq ? undefined : extractRequestPathname(this.rawRequest),
      })
      return withErrorHeaders(problemRes)
    }

    if (format === 'json') {
      const httpInfo = (HTTP_ERRORS as Record<number, { title: string } | undefined>)[safeStatus]
      const title = httpInfo?.title
        ?? (error instanceof HttpError && error.name ? error.name : (safeStatus >= 400 && safeStatus < 500 ? 'Client Error' : 'Server Error'))
      const exposeMessage = this.isDevelopment || safeStatus < 500
      const message = exposeMessage
        ? (error.message || title)
        : 'An unexpected error occurred.'
      const errFields = error as Error & { details?: unknown, errors?: unknown }
      const details = exposeMessage
        ? (errFields.details !== undefined
            ? errFields.details
            : (errFields.errors !== undefined ? { errors: errFields.errors } : undefined))
        : undefined
      const body: Record<string, unknown> = {
        error: title,
        message,
        status: safeStatus,
        timestamp: new Date().toISOString(),
        ...(details !== undefined ? { details } : {}),
        ...(this.isDevelopment && error.stack ? { debug: { stack: error.stack } } : {}),
      }
      return new Response(JSON.stringify(body), {
        status: safeStatus,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          ...ERROR_RESPONSE_HEADERS,
        },
      })
    }

    if (this.isDevelopment) {
      return withErrorHeaders(await this.handler.handleError(error, safeStatus))
    }

    // Production: show simple error page without details
    return new Response(renderProductionErrorPage(safeStatus), {
      status: safeStatus,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        ...ERROR_RESPONSE_HEADERS,
      },
    })
  }

  /**
   * Create a 404 Not Found response
   */
  notFound(message?: string): Promise<Response> {
    const error = new HttpError(404, message || 'The requested resource could not be found.')
    return this.handle(error, 404)
  }

  /**
   * Create a 500 Internal Server Error response
   */
  serverError(error: Error): Promise<Response> {
    return this.handle(error, 500)
  }

  /**
   * Create a 403 Forbidden response
   */
  forbidden(message?: string): Promise<Response> {
    const error = new HttpError(403, message || 'You do not have permission to access this resource.')
    return this.handle(error, 403)
  }

  /**
   * Create a 401 Unauthorized response
   */
  unauthorized(message?: string): Promise<Response> {
    const error = new HttpError(401, message || 'Authentication is required to access this resource.')
    return this.handle(error, 401)
  }

  /**
   * Create a 400 Bad Request response
   */
  badRequest(message?: string): Promise<Response> {
    const error = new HttpError(400, message || 'The request was malformed or invalid.')
    return this.handle(error, 400)
  }

  /**
   * Create a 422 Unprocessable Entity response
   */
  validationError(message?: string): Promise<Response> {
    const error = new HttpError(422, message || 'The request was well-formed but could not be processed.')
    return this.handle(error, 422)
  }

  /**
   * Create a 429 Too Many Requests response
   */
  tooManyRequests(message?: string): Promise<Response> {
    const error = new HttpError(429, message || 'You have exceeded the rate limit.')
    return this.handle(error, 429)
  }

  /**
   * Create a 503 Service Unavailable response
   */
  serviceUnavailable(message?: string): Promise<Response> {
    const error = new HttpError(503, message || 'The service is temporarily unavailable.')
    return this.handle(error, 503)
  }
}

/**
 * Create a new HTTP error handler
 */
export function createHttpErrorHandler(options?: HttpErrorHandlerOptions): HttpErrorHandler {
  return new HttpErrorHandler(options)
}

/**
 * Quick helper to render an error page for HTTP errors
 */
export async function renderHttpError(
  error: Error,
  request?: Request,
  options?: HttpErrorHandlerOptions & {
    status?: HttpErrorStatus
  },
): Promise<Response> {
  const handler = createHttpErrorHandler({
    isDevelopment: options?.isDevelopment,
    config: options?.config,
  })

  if (request) {
    handler.setRequest(request)
  }

  return handler.handle(error, options?.status)
}

/**
 * Express/Hono style error middleware
 */
export function errorMiddleware(options?: HttpErrorHandlerOptions): (error: Error, request: Request) => Promise<Response> {
  return async (error: Error, request: Request): Promise<Response> => {
    const handler = createHttpErrorHandler(options)
    handler.setRequest(request)

    return handler.handle(error)
  }
}
