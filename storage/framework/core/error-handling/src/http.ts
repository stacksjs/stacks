import {
  createErrorHandler,
  renderProductionErrorPage,
} from './error-page'
import type {
  ErrorPageConfig,
  RequestContext,
  RoutingContext,
} from './error-page'
import { HttpError } from './http-error'

export { HttpError } from './http-error'

function normalizeHttpStatus(candidate: unknown, fallback = 500): number {
  if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 200 && candidate <= 599)
    return candidate
  return fallback
}

/**
 * HTTP error handler with Ignition-style error pages
 */
export class HttpErrorHandler {
  private handler = createErrorHandler()
  private isDevelopment: boolean

  constructor(options?: {
    isDevelopment?: boolean
    config?: ErrorPageConfig
  }) {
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
   * Handle an error and return an HTML response
   */
  async handle(error: Error, status: number = 500): Promise<Response> {
    const safeStatus = normalizeHttpStatus(status, 500)
    if (this.isDevelopment) {
      return this.handler.handleError(error, safeStatus)
    }

    // Production: show simple error page without details
    return new Response(renderProductionErrorPage(safeStatus), {
      status: safeStatus,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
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
export function createHttpErrorHandler(options?: {
  isDevelopment?: boolean
  config?: ErrorPageConfig
}): HttpErrorHandler {
  return new HttpErrorHandler(options)
}

/**
 * Quick helper to render an error page for HTTP errors
 */
export async function renderHttpError(
  error: Error,
  request?: Request,
  options?: {
    status?: number
    isDevelopment?: boolean
    config?: ErrorPageConfig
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
export function errorMiddleware(options?: {
  isDevelopment?: boolean
  config?: ErrorPageConfig
}) {
  return async (error: Error, request: Request): Promise<Response> => {
    const handler = createHttpErrorHandler(options)
    handler.setRequest(request)

    // Determine status code
    let status = 500
    if (error instanceof HttpError) {
      status = error.status
    }
    else if ('status' in error && typeof error.status === 'number') {
      status = error.status as number
    }
    else if ('statusCode' in error && typeof error.statusCode === 'number') {
      status = error.statusCode as number
    }

    return handler.handle(error, status)
  }
}
