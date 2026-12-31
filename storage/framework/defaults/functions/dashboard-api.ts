import type { ApiErrorBody } from '@stacksjs/browser/composables/request-error'
import { withCsrfHeader } from '@stacksjs/browser/composables/csrf'
import { describeResponseError, describeThrownError } from '@stacksjs/browser/composables/request-error'
import { clearDashboardClientCaches, useAuth } from './auth'

/**
 * Dashboard API client.
 *
 * Every mutating dashboard endpoint sits behind a stateless double-submit
 * CSRF cookie: the server seeds a readable `X-CSRF-Token` cookie on safe
 * requests, and a POST/PATCH/DELETE has to echo it back in a header. Pages
 * were each re-implementing that cookie read inline, which put bare
 * `document.*` access into template scripts and meant a change to the
 * scheme had to be made in every page that writes.
 */

export interface ApiRequestOptions {
  method?: 'GET' | 'HEAD' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  /** Send the stored bearer token when available. Disable for public bearer-link reads. */
  auth?: boolean
  /** JSON request body. Omitted entirely for GET and HEAD. */
  body?: unknown
  /** Multipart request body. The browser supplies its boundary header. */
  formData?: FormData
  signal?: AbortSignal
  /** Optional timeout in milliseconds, composed with `signal` when both are provided. */
  timeoutMs?: number
  /** Explicit access to the same-origin local project source API. */
  projectConfig?: boolean
}

export class DashboardApiError extends Error {
  readonly status: number
  readonly fields?: Record<string, string>
  /**
   * The answer's body as it came, for a caller that needs more of it than the
   * message and the fields: where a combined save was refused, say.
   */
  readonly body?: unknown

  constructor(message: string, status: number, fields?: Record<string, string>, body?: unknown) {
    super(message)
    this.name = 'DashboardApiError'
    this.status = status
    this.fields = fields
    this.body = body
  }

  /** The message alone: a toast shows `String(error)` to a person, class name and all. */
  override toString(): string {
    return this.message
  }
}

/**
 * No answer came: the server was down, too slow, or dropped the connection.
 * Not a `DashboardApiError`, which means the server answered and refused. A page
 * that expects the line to go down, as a restart does, tells the two apart.
 */
export class DashboardConnectionError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause })
    this.name = 'DashboardConnectionError'
  }

  /** As on `DashboardApiError`: a toast shows this to a person. */
  override toString(): string {
    return this.message
  }
}

const DEFAULT_API_TIMEOUT_MS = 30_000
let pendingCsrfRefresh: Promise<boolean> | null = null

function composedSignal(signal?: AbortSignal, timeoutMs?: number): { signal: AbortSignal | undefined, cleanup: () => void } {
  if (!timeoutMs || timeoutMs <= 0)
    return { signal, cleanup: () => {} }

  const timeoutSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined

  if (!timeoutSignal) {
    if (typeof AbortController === 'undefined')
      return { signal, cleanup: () => {} }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), timeoutMs)
    const onParentAbort = () => controller.abort(signal?.reason)

    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer)
        controller.abort(signal.reason)
      }
      else {
        signal.addEventListener('abort', onParentAbort, { once: true })
      }
    }

    return {
      signal: controller.signal,
      cleanup: () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onParentAbort)
      },
    }
  }

  if (!signal)
    return { signal: timeoutSignal, cleanup: () => {} }
  if (typeof AbortSignal.any === 'function')
    return { signal: AbortSignal.any([signal, timeoutSignal]), cleanup: () => {} }
  if (typeof AbortController === 'undefined')
    return { signal, cleanup: () => {} }

  const controller = new AbortController()
  const abortFromParent = () => controller.abort(signal.reason)
  const abortFromTimeout = () => controller.abort(timeoutSignal.reason)

  if (signal.aborted) {
    controller.abort(signal.reason)
  }
  else if (timeoutSignal.aborted) {
    controller.abort(timeoutSignal.reason)
  }
  else {
    signal.addEventListener('abort', abortFromParent, { once: true })
    timeoutSignal.addEventListener('abort', abortFromTimeout, { once: true })
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      signal.removeEventListener('abort', abortFromParent)
      timeoutSignal.removeEventListener('abort', abortFromTimeout)
    },
  }
}

/**
 * What went wrong before an answer came, in words for the page. Pages show an
 * error's message as it is, so a server that was down read "TypeError: Failed
 * to fetch". A request the page called off itself is passed through untouched.
 */
function readableFailure(error: unknown): unknown {
  if (error instanceof DOMException && error.name === 'TimeoutError')
    return new DashboardConnectionError('The server took too long to answer. Try again in a moment.', error)

  const failure = describeThrownError(error)
  return error instanceof TypeError && !failure.unexpected
    ? new DashboardConnectionError(failure.message, error)
    : error
}

function refreshCsrfCookie(signal?: AbortSignal): Promise<boolean> {
  if (!pendingCsrfRefresh) {
    pendingCsrfRefresh = fetch('/', {
      method: 'HEAD',
      credentials: 'same-origin',
      headers: { 'X-Stacks-Csrf-Refresh': '1' },
      signal,
    })
      .then(res => res.ok)
      .catch(() => false)
      .finally(() => {
        pendingCsrfRefresh = null
      })
  }

  return pendingCsrfRefresh
}

function isCsrfFailure(status: number, payload: (ApiErrorBody & { code?: string }) | null): boolean {
  if (status === 419)
    return true
  if (status !== 403 || !payload)
    return false
  if (payload.code === 'CSRF_MISMATCH')
    return true

  const msg = String(payload.message ?? payload.error ?? '').toLowerCase()
  return msg.includes('csrf')
}

function clearRejectedSession(sentToken: string | null, allowEvict: boolean): void {
  if (!allowEvict)
    return

  const auth = useAuth()

  if (sentToken) {
    if (auth.getToken() !== sentToken)
      return

    auth.token.value = ''
    auth.user.value = null
    auth.isAuthenticated.value = false
    clearDashboardClientCaches()
    if (typeof globalThis.dispatchEvent === 'function')
      globalThis.dispatchEvent(new Event('stacks:auth-changed'))
    return
  }
  // Cookie-only authenticated session rejected with 401: evict stale client state.
  if (!auth.getToken() && (auth.isAuthenticated.value || auth.user.value !== null)) {
    auth.user.value = null
    auth.isAuthenticated.value = false
    clearDashboardClientCaches()
    if (typeof globalThis.dispatchEvent === 'function')
      globalThis.dispatchEvent(new Event('stacks:auth-changed'))
  }
}

async function dashboardResponse(path: string, options: ApiRequestOptions, accept: string): Promise<{ res: Response, sentToken: string | null }> {
  const method = options.method ?? 'GET'
  const isSafeMethod = method === 'GET' || method === 'HEAD'
  const headers: Record<string, string> = { accept }
  const authToken = useAuth().getToken()
  const sentToken = authToken && options.auth !== false ? authToken : null
  if (options.projectConfig)
    headers['X-Stacks-Config'] = '1'

  if (options.body !== undefined && options.formData)
    throw new TypeError('dashboardApi accepts either body or formData, not both.')

  if (sentToken)
    headers.Authorization = `Bearer ${sentToken}`

  const hasJsonBody = !isSafeMethod && options.body !== undefined
  const hasFormData = !isSafeMethod && Boolean(options.formData)
  if (hasJsonBody)
    headers['content-type'] = 'application/json'

  const requestHeaders = isSafeMethod
    ? headers
    : withCsrfHeader(headers)

  const composed = composedSignal(options.signal, options.timeoutMs)

  try {
    const res = await fetch(path, {
      method,
      headers: requestHeaders,
      credentials: 'same-origin',
      signal: composed.signal,
      ...(options.projectConfig && { cache: 'no-store' }),
      ...(hasJsonBody && { body: JSON.stringify(options.body) }),
      ...(hasFormData && { body: options.formData }),
    })
    return { res, sentToken }
  }
  catch (error) {
    throw readableFailure(error)
  }
  finally {
    composed.cleanup()
  }
}

async function dashboardResponseError(res: Response, sentToken: string | null = null, allowEvict = true): Promise<DashboardApiError> {
  const text = await res.text()
  let payload: ApiErrorBody | null = null

  try {
    payload = text ? JSON.parse(text) as ApiErrorBody : null
  }
  catch {
    payload = null
  }

  if (res.status === 401)
    clearRejectedSession(sentToken, allowEvict)

  const failure = describeResponseError(res.status, payload)
  if (failure.unexpected)
    console.error('[dashboard-api] Unexpected request failure:', failure.cause)
  return new DashboardApiError(failure.message, res.status, failure.fields, payload)
}

/**
 * Call a dashboard API endpoint and return its parsed JSON.
 *
 * Throws on a non-2xx response, using the server's `message` / `error`
 * field when there is one so callers can surface something better than a
 * bare status code. Automatically refreshes the CSRF cookie and retries once
 * if a mutating request receives a CSRF token mismatch.
 */
export async function dashboardApi<T = unknown>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const method = options.method ?? 'GET'
  const effectiveTimeout = options.timeoutMs === undefined ? DEFAULT_API_TIMEOUT_MS : options.timeoutMs
  const composed = composedSignal(options.signal, effectiveTimeout)
  const requestOptions: ApiRequestOptions = { ...options, signal: composed.signal, timeoutMs: 0 }

  try {
    let { res, sentToken } = await dashboardResponse(path, requestOptions, 'application/json')

    let text = await res.text()
    let payload: unknown = null
    let parseFailed = false

    try {
      payload = text ? JSON.parse(text) : null
    }
    catch {
      payload = null
      parseFailed = Boolean(text.trim())
    }

    // Single coalesced automatic CSRF recovery when a mutating request hits a missing or stale cookie.
    if (!res.ok && method !== 'GET' && method !== 'HEAD' && isCsrfFailure(res.status, payload as ApiErrorBody | null)) {
      const refreshed = await refreshCsrfCookie(composed.signal)

      if (refreshed) {
        const retried = await dashboardResponse(path, requestOptions, 'application/json')
        res = retried.res
        sentToken = retried.sentToken
        text = await res.text()
        parseFailed = false

        try {
          payload = text ? JSON.parse(text) : null
        }
        catch {
          payload = null
          parseFailed = Boolean(text.trim())
        }
      }
    }

    if (!res.ok) {
      if (res.status === 401)
        clearRejectedSession(sentToken, options.auth !== false)
      const failure = describeResponseError(res.status, payload as ApiErrorBody | null)
      if (failure.unexpected)
        console.error('[dashboard-api] Unexpected request failure:', failure.cause)
      throw new DashboardApiError(failure.message, res.status, failure.fields, payload)
    }

    if (parseFailed)
      throw new DashboardApiError('The server returned an unexpected non-JSON response.', res.status, undefined, null)

    return payload as T
  }
  catch (error) {
    throw readableFailure(error)
  }
  finally {
    composed.cleanup()
  }
}

/**
 * Open a guarded dashboard stream - server-sent events read through `fetch`,
 * because `EventSource` cannot send the bearer token the dashboard
 * authenticates with. Throws on a non-2xx response, as `dashboardApi` does;
 * the caller reads `res.body`.
 */
export async function dashboardStream(path: string, options: Pick<ApiRequestOptions, 'signal' | 'timeoutMs'> = {}): Promise<Response> {
  const { res, sentToken } = await dashboardResponse(path, options, 'text/event-stream')
  if (!res.ok)
    throw await dashboardResponseError(res, sentToken)

  return res
}

/**
 * Download a guarded dashboard resource while preserving bearer and session
 * authentication. The object URL is kept alive long enough for Safari/WebKit
 * to start the download before being revoked.
 */
export async function dashboardDownload(path: string, filename: string, options: Pick<ApiRequestOptions, 'signal' | 'timeoutMs'> = {}): Promise<void> {
  const { res, sentToken } = await dashboardResponse(path, options, 'application/octet-stream')
  if (!res.ok)
    throw await dashboardResponseError(res, sentToken)

  const objectUrl = URL.createObjectURL(await res.blob())
  const anchor = document.createElement('a')
  anchor.href = objectUrl
  anchor.download = filename
  anchor.hidden = true
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000)
}
