import { CSRF_COOKIE_NAME, readCsrfToken } from '../composables/csrf'

/**
 * Loose payload type for `Fetch.{get,post,patch,put,destroy}`.
 *
 * GET sends this as a query string; POST/PATCH/PUT send it as a JSON body.
 * Values are constrained to JSON-serializable primitives + nested
 * arrays/objects so we catch unintentional `Function` / `Date` / `Symbol`
 * payloads at the call site instead of seeing them silently coerced
 * to `[object Object]` over the wire.
 */
type Primitive = string | number | boolean | null | undefined
interface Params {
  [key: string]: Primitive | Primitive[] | Params | Params[]
}

interface ApiFetch {
  get: (url: string, params?: Params, header?: Headers) => Promise<FetchResponse>
  post: (url: string, params?: Params, header?: Headers) => Promise<FetchResponse>
  destroy: (url: string, params?: Params, header?: Headers) => Promise<FetchResponse>
  patch: (url: string, params?: Params, header?: Headers) => Promise<FetchResponse>
  put: (url: string, params?: Params, header?: Headers) => Promise<FetchResponse>
  setToken: (authToken: string) => void
  baseURL: '/' | string
  readonly loading: boolean
  token: string
}

type FetchResponse = string | Blob | ArrayBuffer | ReadableStream<Uint8Array> | object | null

let activeRequests = 0
let token = ''
let baseURL = '/'

function appendParam(search: URLSearchParams, key: string, value: unknown): void {
  if (value === undefined || value === null)
    return

  if (Array.isArray(value)) {
    for (const v of value) appendParam(search, key, v)
    return
  }

  if (typeof value === 'object') {
    search.append(key, JSON.stringify(value))
    return
  }

  search.append(key, String(value))
}

function buildUrl(url: string, params?: Params): string {
  // Reject or preserve protocol-relative URLs (`//evil.com`) rather than stripping one slash
  // or prepending baseURL inconsistently.
  const absolute = /^https?:\/\//i.test(url) || url.startsWith('//')
  const full = absolute ? url : `${baseURL.replace(/\/$/, '')}/${url.replace(/^\//, '')}`
  if (!params || Object.keys(params).length === 0)
    return full

  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) appendParam(search, key, value)
  const qs = search.toString()
  if (!qs)
    return full

  return full.includes('?') ? `${full}&${qs}` : `${full}?${qs}`
}

function isAuthTarget(url: string): boolean {
  const pageOrigin = typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
    ? window.location.origin
    : undefined
  const configuredBaseOrigin = /^https?:\/\//i.test(baseURL)
    ? (() => {
        try { return new URL(baseURL).origin }
        catch { return undefined }
      })()
    : undefined

  // Protocol-relative URLs (`//evil.com/steal`) specify an explicit authority and
  // MUST be resolved against the page/base scheme and origin-checked, never blindly trusted.
  if (url.startsWith('//')) {
    const referenceOrigin = pageOrigin ?? configuredBaseOrigin
    if (!referenceOrigin)
      return false

    try {
      const resolved = new URL(url, referenceOrigin)
      if (pageOrigin && resolved.origin === pageOrigin) return true
      if (configuredBaseOrigin && resolved.origin === configuredBaseOrigin) return true

      return false
    }
    catch {
      return false
    }
  }

  // Relative path without scheme/authority (e.g. `/api/me` or `users`)
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) {
    return true
  }

  try {
    const target = new URL(url)
    if (target.protocol !== 'http:' && target.protocol !== 'https:')
      return false
    if (pageOrigin && target.origin === pageOrigin)
      return true
    if (configuredBaseOrigin && target.origin === configuredBaseOrigin)
      return true

    return false
  }
  catch {
    return false
  }
}

function readCookieByName(name: string): string | null {
  if (typeof document === 'undefined' || !document.cookie)
    return null

  for (const part of document.cookie.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1)
      continue
    if (part.slice(0, separator).trim() !== name)
      continue

    const value = part.slice(separator + 1).trim()
    if (!value)
      return null

    try {
      return decodeURIComponent(value)
    }
    catch {
      return value
    }
  }

  return null
}

function readMetaCsrfToken(): string | null {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function')
    return null

  const meta = document.querySelector('meta[name="csrf-token"]')
  const content = meta?.getAttribute('content')?.trim()
  return content || null
}

function applyAuthAndCsrf(method: string, url: string, headers?: Headers): Headers {
  const h = new Headers(headers)
  const sameTarget = isAuthTarget(url)
  if (token && !h.has('Authorization') && sameTarget)
    h.set('Authorization', `Bearer ${token}`)

  const isMutating = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'

  if (isMutating && sameTarget && !h.has(CSRF_COOKIE_NAME) && !h.has('X-XSRF-TOKEN')) {
    const csrfCookie = readCsrfToken()

    if (csrfCookie) {
      h.set(CSRF_COOKIE_NAME, csrfCookie)
    }
    else {
      const xsrfCookie = readCookieByName('XSRF-TOKEN')

      if (xsrfCookie) {
        h.set('X-XSRF-TOKEN', xsrfCookie)
      }
      else {
        const metaToken = readMetaCsrfToken()
        if (metaToken)
          h.set('X-CSRF-TOKEN', metaToken)
      }
    }
  }

  return h
}

async function parseBody(response: Response): Promise<FetchResponse> {
  if (response.status === 204 || response.status === 205 || response.status === 304)
    return null
  if (response.headers.get('content-length') === '0')
    return null

  const contentType = response.headers.get('content-type') ?? ''

  if (contentType.includes('application/json')) {
    const text = await response.text()
    if (!text.trim())
      return null

    return JSON.parse(text)
  }

  if (contentType.startsWith('text/') || contentType.includes('xml'))
    return await response.text()
  if (response.body === null)
    return null

  return await response.blob()
}

async function request(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  params?: Params,
  headers?: Headers,
): Promise<FetchResponse> {
  const sendsBody = method !== 'GET' && method !== 'DELETE'
  const finalUrl = sendsBody ? buildUrl(url) : buildUrl(url, params)
  const finalHeaders = applyAuthAndCsrf(method, finalUrl, headers)
  const init: RequestInit = { method, headers: finalHeaders }

  if (sendsBody && params !== undefined) {
    if (!finalHeaders.has('Content-Type'))
      finalHeaders.set('Content-Type', 'application/json')
    init.body = JSON.stringify(params)
  }

  activeRequests++

  try {
    const response = await fetch(finalUrl, init)

    if (!response.ok) {
      const errorBody = await parseBody(response).catch(() => null)
      const error: Error & { status?: number, data?: unknown } = new Error(`Request failed with status ${response.status}`)
      error.status = response.status
      error.data = errorBody
      throw error
    }

    return await parseBody(response)
  }
  finally {
    activeRequests = Math.max(0, activeRequests - 1)
  }
}

async function get(url: string, params?: Params, headers?: Headers): Promise<FetchResponse> {
  return await request('GET', url, params, headers)
}

async function post(url: string, params?: Params, headers?: Headers): Promise<FetchResponse> {
  return await request('POST', url, params, headers)
}

async function patch(url: string, params?: Params, headers?: Headers): Promise<FetchResponse> {
  return await request('PATCH', url, params, headers)
}

async function put(url: string, params?: Params, headers?: Headers): Promise<FetchResponse> {
  return await request('PUT', url, params, headers)
}

async function destroy(url: string, params?: Params, headers?: Headers): Promise<FetchResponse> {
  return await request('DELETE', url, params, headers)
}

function setToken(authToken: string): void {
  token = authToken
}

export const Fetch: ApiFetch = {
  get,
  post,
  patch,
  put,
  destroy,
  setToken,
  get baseURL() {
    return baseURL
  },
  set baseURL(value: string) {
    baseURL = value
  },
  get token() {
    return token
  },
  set token(value: string) {
    token = value
  },
  get loading() {
    return activeRequests > 0
  },
}
