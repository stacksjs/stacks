import type { BodyData, FetcherResponse, FileAttachment, QueryParams } from './types'
import { withQuery } from './query'

const HTTP_INTERCEPTOR_SYMBOL = Symbol.for('stacks.http.interceptor')

interface SharedHttpInterceptor {
  isActive: () => boolean
  handle: (request: Request, rawBody?: Uint8Array | string | FormData) => Promise<Response | null>
}

export type FetcherHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'

export interface FetcherRequestContext {
  url: string
  method: FetcherHttpMethod
  headers: Headers
  body?: string | FormData
}

export type FetcherRequestMiddleware = (
  context: FetcherRequestContext,
) => FetcherRequestContext | void | Promise<FetcherRequestContext | void>

export type FetcherResponseMiddleware = (
  response: Response,
  request: Request,
) => Response | void | Promise<Response | void>

export type FetcherBeforeSendingHook = (request: Request) => void | Promise<void>

function getSharedHttpInterceptor(): SharedHttpInterceptor | undefined {
  const candidate = (globalThis as Record<PropertyKey, unknown>)[HTTP_INTERCEPTOR_SYMBOL] as SharedHttpInterceptor | undefined
  if (candidate && typeof candidate.isActive === 'function' && candidate.isActive())
    return candidate

  return undefined
}

function joinBaseUrl(baseUrl: string | undefined, url: string): string {
  if (!baseUrl || /^[a-z][a-z\d+\-.]*:\/\//i.test(url))
    return url

  const trimmedBase = baseUrl.replace(/\/+$/, '')
  const trimmedPath = url.replace(/^\/+/, '')
  return trimmedPath ? `${trimmedBase}/${trimmedPath}` : trimmedBase
}

class FetcherResponseImpl<T> implements FetcherResponse<T> {
  constructor(
    public data: T,
    public status: number,
    public headers: Headers,
    public isOk: boolean,
  ) {}

  // 2xx Success
  ok(): boolean { return this.status === 200 }
  created(): boolean { return this.status === 201 }
  accepted(): boolean { return this.status === 202 }
  noContent(): boolean { return this.status === 204 }

  // 3xx Redirection
  movedPermanently(): boolean { return this.status === 301 }
  found(): boolean { return this.status === 302 }

  // 4xx Client Errors
  badRequest(): boolean { return this.status === 400 }
  unauthorized(): boolean { return this.status === 401 }
  paymentRequired(): boolean { return this.status === 402 }
  forbidden(): boolean { return this.status === 403 }
  notFound(): boolean { return this.status === 404 }
  requestTimeout(): boolean { return this.status === 408 }
  conflict(): boolean { return this.status === 409 }
  unprocessableEntity(): boolean { return this.status === 422 }
  tooManyRequests(): boolean { return this.status === 429 }

  // 5xx Server Errors
  serverError(): boolean { return this.status >= 500 && this.status < 600 }
}

class Fetcher {
  private defaultHeaders: Record<string, string> = {
    'Accept': 'application/json',
    'Content-Type': 'application/json',
  }

  private queryParams?: QueryParams
  private bodyData?: BodyData
  private isFormData: boolean = false
  private customHeaders: Record<string, string> = {}
  private attachments: FileAttachment[] = []
  private isMultipart: boolean = false
  private digestAuth?: {
    username: string
    password: string
  }

  private baseUrlValue?: string
  private timeoutMsValue: number = 30_000
  private retryConfig?: { times: number, sleepMs: number }
  private requestMiddleware: FetcherRequestMiddleware[] = []
  private responseMiddleware: FetcherResponseMiddleware[] = []
  private beforeSendingHooks: FetcherBeforeSendingHook[] = []

  private clone(): Fetcher {
    const copy = new Fetcher()
    copy.defaultHeaders = { ...this.defaultHeaders }
    copy.queryParams = this.queryParams ? { ...this.queryParams } : undefined
    copy.bodyData = this.bodyData
    copy.isFormData = this.isFormData
    copy.customHeaders = { ...this.customHeaders }
    copy.attachments = [...this.attachments]
    copy.isMultipart = this.isMultipart
    copy.digestAuth = this.digestAuth ? { ...this.digestAuth } : undefined
    copy.baseUrlValue = this.baseUrlValue
    copy.timeoutMsValue = this.timeoutMsValue
    copy.retryConfig = this.retryConfig ? { ...this.retryConfig } : undefined
    copy.requestMiddleware = [...this.requestMiddleware]
    copy.responseMiddleware = [...this.responseMiddleware]
    copy.beforeSendingHooks = [...this.beforeSendingHooks]
    return copy
  }

  baseUrl(url: string): Fetcher {
    const next = this.clone()
    next.baseUrlValue = url
    return next
  }

  timeout(seconds: number): Fetcher {
    const next = this.clone()
    next.timeoutMsValue = Number.isFinite(seconds) ? Math.max(1, Math.round(seconds * 1000)) : 30_000
    return next
  }

  retry(times: number, sleepMs = 0): Fetcher {
    const next = this.clone()
    next.retryConfig = {
      times: Number.isFinite(times) ? Math.max(1, Math.floor(times)) : 1,
      sleepMs: Number.isFinite(sleepMs) ? Math.max(0, sleepMs) : 0,
    }
    return next
  }

  withRequestMiddleware(fn: FetcherRequestMiddleware): Fetcher {
    const next = this.clone()
    next.requestMiddleware.push(fn)
    return next
  }

  withResponseMiddleware(fn: FetcherResponseMiddleware): Fetcher {
    const next = this.clone()
    next.responseMiddleware.push(fn)
    return next
  }

  beforeSending(fn: FetcherBeforeSendingHook): Fetcher {
    const next = this.clone()
    next.beforeSendingHooks.push(fn)
    return next
  }

  withQueryParams(params: QueryParams): Fetcher {
    const next = this.clone()
    next.queryParams = params
    return next
  }

  withQueryParameters(params: QueryParams): Fetcher {
    return this.withQueryParams(params)
  }

  asJson(): Fetcher {
    const next = this.clone()
    next.isFormData = false
    next.isMultipart = false
    next.defaultHeaders['Content-Type'] = 'application/json'
    return next
  }

  withHeaders(headers: Record<string, string>): Fetcher {
    const next = this.clone()
    for (const [name, value] of Object.entries(headers))
      next.customHeaders[name.toLowerCase()] = value
    return next
  }

  accept(contentType: string): Fetcher {
    const next = this.clone()
    next.defaultHeaders.Accept = contentType
    return next
  }

  acceptJson(): Fetcher {
    return this.accept('application/json')
  }

  withToken(token: string): Fetcher {
    const next = this.clone()
    next.customHeaders.authorization = `Bearer ${token}`
    return next
  }

  withBasicAuth(username: string, password: string): Fetcher {
    const next = this.clone()
    const credentials = Buffer.from(`${username}:${password}`, 'utf8').toString('base64')
    next.customHeaders.authorization = `Basic ${credentials}`
    return next
  }

  withDigestAuth(username: string, password: string): Fetcher {
    const next = this.clone()
    next.digestAuth = { username, password }
    return next
  }

  withBody<D extends BodyData>(data: D): Fetcher {
    const next = this.clone()
    next.bodyData = data
    return next
  }

  asForm(): Fetcher {
    const next = this.clone()
    next.isFormData = true
    next.defaultHeaders['Content-Type'] = 'application/x-www-form-urlencoded'
    return next
  }

  attach(
    name: string,
    content: string | Blob | File,
    filename?: string,
    headers?: Record<string, string>,
  ): Fetcher {
    const next = this.clone()
    // Convert content to Blob if it's a string
    const blobContent = typeof content === 'string'
      ? new Blob([content], { type: headers?.['Content-Type'] || 'text/plain' })
      : content

    next.attachments.push({
      name,
      content: blobContent,
      filename,
      headers,
    })

    next.isMultipart = true
    delete next.defaultHeaders['Content-Type'] // Let browser set the correct boundary
    return next
  }

  private getHeaders(): Headers {
    const headers = new Headers(this.defaultHeaders)
    for (const [name, value] of Object.entries(this.customHeaders)) headers.set(name, value)
    return headers
  }

  private addQueryParams(url: string): string {
    if (!this.queryParams) return url

    return withQuery(url, this.queryParams)
  }

  private async formatBody(body?: BodyData): Promise<string | FormData | undefined> {
    const finalBody = body || this.bodyData

    if (this.isMultipart) {
      const formData = new FormData()

      // Add any regular body fields
      if (finalBody) {
        Object.entries(finalBody).forEach(([key, value]) => {
          formData.append(key, String(value))
        })
      }

      // Add file attachments
      for (const attachment of this.attachments) {
        if (attachment.headers) {
          // If we have custom headers for the file, we need to use a Blob with type
          const blob = attachment.content instanceof Blob
            ? new Blob([attachment.content], { type: attachment.headers['Content-Type'] })
            : attachment.content

          formData.append(attachment.name, blob, attachment.filename)
        }
        else {
          formData.append(attachment.name, attachment.content, attachment.filename)
        }
      }

      return formData
    }

    if (this.isFormData && finalBody) {
      const formData = new URLSearchParams()
      Object.entries(finalBody).forEach(([key, value]) => {
        if (value != null)
          formData.append(key, String(value))
      })
      return formData.toString()
    }

    return finalBody ? JSON.stringify(finalBody) : undefined
  }

  private parseRetryAfterMs(header: string | null): number | null {
    if (!header)
      return null

    const trimmed = header.trim()
    if (/^\d+$/.test(trimmed))
      return Math.min(Number(trimmed) * 1000, 60_000)

    const parsedDate = Date.parse(trimmed)
    if (Number.isFinite(parsedDate))
      return Math.max(0, Math.min(parsedDate - Date.now(), 60_000))

    return null
  }

  /** Execute against an immutable snapshot so configured clients can be reused safely. */
  private request<T = string>(url: string, method: FetcherHttpMethod, body?: BodyData): Promise<FetcherResponse<T>> {
    return this.clone().perform<T>(url, method, body)
  }

  private async dispatchRequest(
    prepared: Request,
    rawBody?: string | FormData | Uint8Array,
  ): Promise<Response> {
    for (const hook of this.beforeSendingHooks)
      await hook(prepared)

    const interceptor = getSharedHttpInterceptor()

    if (interceptor) {
      const intercepted = await interceptor.handle(prepared, rawBody)
      if (intercepted)
        return intercepted
    }

    return await fetch(prepared, { signal: AbortSignal.timeout(this.timeoutMsValue) })
  }

  private async perform<T = string>(url: string, method: FetcherHttpMethod, body?: BodyData): Promise<FetcherResponse<T>> {
    const resolvedUrl = joinBaseUrl(this.baseUrlValue, url)
    const urlWithParams = this.addQueryParams(resolvedUrl)
    const formattedBody = await this.formatBody(body)
    const headers = this.getHeaders()
    if (this.isMultipart) headers.delete('content-type')

    let ctx: FetcherRequestContext = {
      url: urlWithParams,
      method,
      headers,
      body: formattedBody,
    }

    for (const mw of this.requestMiddleware) {
      const nextCtx = await mw(ctx)
      if (nextCtx) ctx = nextCtx
    }

    const prepared = new Request(ctx.url, { method: ctx.method, headers: ctx.headers, body: ctx.body })
    let response: Response
    let finalReq: Request = prepared
    const maxAttempts = this.retryConfig ? this.retryConfig.times : 1
    const baseSleepMs = this.retryConfig?.sleepMs ?? 0

    const sleepBeforeRetry = async (res?: Response) => {
      const retryAfterMs = res ? this.parseRetryAfterMs(res.headers.get('retry-after')) : null
      const waitMs = retryAfterMs !== null ? Math.max(baseSleepMs, retryAfterMs) : baseSleepMs
      if (waitMs > 0)
        await new Promise(resolve => setTimeout(resolve, waitMs))
    }

    if (this.digestAuth) {
      // Buffer exactly once: multipart boundaries and all body bytes must match
      // the authenticated replay, including auth-int's entity-body digest.
      const bytes = prepared.body ? new Uint8Array(await prepared.arrayBuffer()) : undefined
      // Disable the browser's native HTTP-auth dialog; this client owns the challenge.
      const sendOnce = async (requestHeaders: Headers): Promise<Response> => {
        const attemptReq = new Request(prepared.url, { method: ctx.method, headers: requestHeaders, body: bytes, credentials: 'omit' })
        finalReq = attemptReq
        return await this.dispatchRequest(attemptReq, bytes)
      }
      const sendWithDigest = async (): Promise<Response> => {
        let res = await sendOnce(prepared.headers)
        const target = new URL(prepared.url)
        target.hash = ''
        const responseUrlStr = res.url || prepared.url
        let respondedHref = target.href

        try {
          const respondedAt = new URL(responseUrlStr)
          respondedAt.hash = ''
          respondedHref = respondedAt.href
        }
        catch {
          respondedHref = ''
        }

        if (res.status === 401 && respondedHref === target.href) {
          const challenge = res.headers.get('www-authenticate')

          if (challenge) {
            const { digestAuthorization } = await import('./digest')
            const authorization = await digestAuthorization(challenge, this.digestAuth!, ctx.method, target.href, bytes ?? new Uint8Array())

            if (authorization) {
              await res.body?.cancel()
              const authenticated = new Headers(prepared.headers)
              authenticated.set('authorization', authorization)
              res = await sendOnce(authenticated)
            }
          }
        }

        return res
      }

      let lastRes: Response | undefined
      let lastErr: unknown

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        lastErr = undefined

        try {
          lastRes = await sendWithDigest()
          if (attempt >= maxAttempts || (lastRes.status < 500 && lastRes.status !== 429))
            break

          await lastRes.body?.cancel()
          await sleepBeforeRetry(lastRes)
        }
        catch (err) {
          lastErr = err
          if (attempt >= maxAttempts || (err instanceof Error && err.name === 'StrayRequestException'))
            throw err

          await sleepBeforeRetry()
        }
      }

      if (lastErr !== undefined) throw lastErr

      response = lastRes!
    }
    else {
      let lastRes: Response | undefined
      let lastErr: unknown

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        lastErr = undefined

        try {
          const attemptReq = attempt === 1
            ? prepared
            : new Request(ctx.url, { method: ctx.method, headers: ctx.headers, body: ctx.body })
          finalReq = attemptReq
          lastRes = await this.dispatchRequest(attemptReq, ctx.body)
          if (attempt >= maxAttempts || (lastRes.status < 500 && lastRes.status !== 429))
            break

          await lastRes.body?.cancel()
          await sleepBeforeRetry(lastRes)
        }
        catch (err) {
          lastErr = err
          if (attempt >= maxAttempts || (err instanceof Error && err.name === 'StrayRequestException'))
            throw err

          await sleepBeforeRetry()
        }
      }

      if (lastErr !== undefined) throw lastErr

      response = lastRes!
    }

    for (const mw of this.responseMiddleware) {
      const updated = await mw(response, finalReq)
      if (updated) response = updated
    }

    const text = await response.text()
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
    const json = contentType === 'application/json' || contentType.endsWith('+json')
    let parsed: unknown = text

    if (text === '') {
      parsed = null
    }
    else if (json) {
      try {
        parsed = JSON.parse(text)
      }
      catch {
        // Non-JSON body returned with an application/json Content-Type (e.g. proxy error page)
        parsed = text
      }
    }

    const data = parsed as T

    return new FetcherResponseImpl(
      data,
      response.status,
      response.headers,
      response.ok,
    )
  }

  async get<T = string>(url: string): Promise<FetcherResponse<T>> {
    return this.request<T>(url, 'GET')
  }

  async post<T = string, D extends BodyData = BodyData>(
    url: string,
    body?: D,
  ): Promise<FetcherResponse<T>> {
    return this.request<T>(url, 'POST', body)
  }

  async put<T = string, D extends BodyData = BodyData>(
    url: string,
    body?: D,
  ): Promise<FetcherResponse<T>> {
    return this.request<T>(url, 'PUT', body)
  }

  async patch<T = string, D extends BodyData = BodyData>(
    url: string,
    body?: D,
  ): Promise<FetcherResponse<T>> {
    return this.request<T>(url, 'PATCH', body)
  }

  async delete<T = string>(url: string): Promise<FetcherResponse<T>> {
    return this.request<T>(url, 'DELETE')
  }
}

export const fetcher: Fetcher = new Fetcher()
