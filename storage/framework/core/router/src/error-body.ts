/**
 * The one JSON error shape every Stacks HTTP answer uses:
 * `{ error, message, status, timestamp, details? }` (stacksjs/stacks#3361).
 *
 * The router's error handler always wrote it. Two other answers did not: a
 * direct native route that failed without an error handler sent
 * `{ success, message, error }` with the raw `error.message`, and the desktop
 * agent sent `{ error: message }`. A client had to read three shapes, and
 * two of them told it the cause of a server error.
 *
 * Pure, with no imports, so code that must stay light (the desktop agent)
 * can use it.
 */

export interface ErrorResponseBody {
  /** The kind of error: an HTTP reason phrase or an error's name. */
  error: string
  /** What to tell the caller. Never the cause of a 5xx. */
  message: string
  status: number
  timestamp: string
  details?: Record<string, unknown>
  /** Development-only diagnostics (stack, handler, recent queries). Never emitted in production/staging. */
  debug?: Record<string, unknown>
}

export interface ErrorBodyOptions {
  error: string
  message: string
  status: number
  details?: Record<string, unknown>
  debug?: Record<string, unknown>
}

/** An error answer's body, in the standard shape. */
export function errorBody(options: ErrorBodyOptions): ErrorResponseBody {
  const body: ErrorResponseBody = {
    error: options.error,
    message: options.message,
    status: options.status,
    timestamp: new Date().toISOString(),
  }
  if (options.details)
    body.details = options.details
  if (options.debug)
    body.debug = options.debug
  return body
}

/** The body of a 500: it names no cause, which belongs in the log. */
export function internalServerErrorBody(): ErrorResponseBody {
  return errorBody({ error: 'Internal Server Error', message: 'An unexpected error occurred.', status: 500 })
}

export interface ProblemDetailsBody {
  type: string
  title: string
  status: number
  detail: string
  code: string
  instance?: string
  requestId?: string
  errors?: Record<string, unknown>
}

export interface ProblemDetailsOptions {
  status: number
  code: string
  title: string
  detail: string
  typeBaseUrl?: string
  instance?: string
  requestId?: string
  errors?: Record<string, unknown>
}

/** Build an RFC 9457 `application/problem+json` error payload (zero imports). */
export function problemDetailsBody(options: ProblemDetailsOptions): ProblemDetailsBody {
  const safeCode = options.code.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_') || 'internal_error'
  const base = (options.typeBaseUrl ?? 'https://stacksjs.org/problems').replace(/\/+$/, '')
  const rawStatus = Number.isFinite(options.status) ? Math.floor(options.status) : 500
  const status = Math.max(400, Math.min(599, rawStatus))
  const body: ProblemDetailsBody = {
    type: `${base}/${safeCode}`,
    title: options.title.trim().slice(0, 140),
    status,
    detail: options.detail.trim().slice(0, 400),
    code: safeCode,
  }
  if (options.instance)
    body.instance = options.instance.replace(/\?.*$/s, '').slice(0, 200)

  if (options.requestId) {
    // eslint-disable-next-line no-control-regex
    const cleanId = options.requestId.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, 64)
    if (cleanId)
      body.requestId = cleanId
  }

  if (options.errors)
    body.errors = options.errors
  return body
}

/** Whether a request explicitly accepts RFC 9457 `application/problem+json` with `q > 0`. */
export function wantsProblemJson(headers?: Headers | Record<string, string | undefined> | null): boolean {
  if (!headers) return false

  let accept = ''

  if (typeof (headers as Headers).get === 'function') {
    accept = String((headers as Headers).get('accept') ?? '')
  }
  else {
    const rec = headers as Record<string, string | undefined>
    const key = Object.keys(rec).find(k => k.toLowerCase() === 'accept')
    accept = key ? String(rec[key] ?? '') : ''
  }

  if (!accept) return false

  for (const part of accept.split(',')) {
    const [rawType = '', ...params] = part.trim().toLowerCase().split(';')
    if (rawType.trim() !== 'application/problem+json')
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

    if (q > 0)
      return true
  }

  return false
}

/**
 * Negotiate between standard Stacks JSON errors and RFC 9457 `application/problem+json`
 * when the caller sends `Accept: application/problem+json` or `forceProblemJson: true`.
 */
export function negotiatedErrorResponse(
  options: ErrorBodyOptions & { code?: string, typeBaseUrl?: string, instance?: string, requestId?: string, forceProblemJson?: boolean },
  request?: { headers?: Headers | Record<string, string | undefined> | null } | null,
): Response {
  const rawStatus = Number.isFinite(options.status) ? Math.floor(options.status) : 500
  const status = Math.max(400, Math.min(599, rawStatus))
  const useProblem = options.forceProblemJson === true || wantsProblemJson(request?.headers)

  if (useProblem) {
    const problem = problemDetailsBody({
      status,
      code: options.code ?? options.error.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
      title: options.error,
      detail: options.message,
      typeBaseUrl: options.typeBaseUrl,
      instance: options.instance,
      requestId: options.requestId,
      errors: options.details,
    })
    return new Response(JSON.stringify(problem), {
      status: problem.status,
      headers: {
        'Content-Type': 'application/problem+json; charset=utf-8',
        'Cache-Control': 'private, no-store',
        ...(problem.requestId ? { 'X-Request-Id': problem.requestId } : {}),
      },
    })
  }

  return Response.json(errorBody({ ...options, status }), {
    status,
    headers: { 'Cache-Control': 'private, no-store' },
  })
}
