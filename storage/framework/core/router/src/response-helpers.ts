/**
 * Rich streaming, file/download (with HTTP Range + ETag/Last-Modified + RFC 5987),
 * fluent `RedirectResponse`, and open-redirect-safe `back()` helpers.
 */

import type { KnownRouteName } from '@stacksjs/bun-router'
import type { RequiresUrlParams, UrlParams, UrlParamValue } from './stacks-router'
import { realpath, stat, unlink } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import { ifNoneMatchMatches } from './cache-control'
import { isSecureCsrfOrigin } from './csrf'
import { encodeFlash, encodeFlashInput, withoutSecrets } from './flash-input'
import { getCurrentRequest } from './request-context'
import { url as resolveNamedUrl } from './stacks-router'

export const FLASH_INPUT_COOKIE = '_stacks_old_input'
export const FLASH_DATA_COOKIE = '_stacks_flash'
export const FLASH_ERRORS_COOKIE = '_stacks_errors'
export const INTENDED_URL_COOKIE = '_stacks_intended'

export type StreamChunk = string | Uint8Array
export type StreamSource =
  | ReadableStream<Uint8Array>
  | AsyncIterable<StreamChunk>
  | Iterable<StreamChunk>
  | (() => ReadableStream<Uint8Array> | AsyncIterable<StreamChunk> | Iterable<StreamChunk>)

export interface SseEvent {
  event?: string
  data: unknown
  id?: string | number
  retry?: number
  comment?: string
}

export type SseSource =
  | AsyncIterable<string | SseEvent>
  | Iterable<string | SseEvent>
  | (() => AsyncIterable<string | SseEvent> | Iterable<string | SseEvent>)

export interface StreamHelperOptions {
  type?: 'sse' | 'ndjson'
  contentType?: string
  headers?: HeadersInit
  status?: number
}

export interface FileResponseOptions {
  /** Explicit Content-Type header (auto-detected from file extension when omitted). */
  contentType?: string
  /** Extra headers to include on the response. */
  headers?: HeadersInit
  /** Content-Disposition mode (`'inline'` or `'attachment'`). */
  disposition?: 'inline' | 'attachment'
  /** Optional download/inline filename (RFC 5987 encoded). */
  filename?: string
  /** Delete the backing file after its response stream finishes or is cancelled. */
  deleteFileAfterSend?: boolean
  /** Incoming Request for Range / If-None-Match / If-Modified-Since / HEAD handling (falls back to ambient `getCurrentRequest()`). */
  request?: Request
  /** Enable ETag / Last-Modified conditional caching (default: `true`). */
  etag?: boolean
  /** Custom Cache-Control header value. */
  cacheControl?: string
  /**
   * Optional root directory confinement. When set, `filePath` is resolved
   * (following symlinks via `realpath`) and must stay within the resolved
   * `rootDir`, otherwise `403 Forbidden` is returned.
   */
  rootDir?: string
}

/**
 * RFC 5987 encode a parameter value (`UTF-8''...`).
 */
export function encodeRfc5987Value(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*!]/g,
    ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

/**
 * Build a safe `Content-Disposition` header value with both an ASCII fallback
 * `filename="..."` and an RFC 5987 `filename*=UTF-8''...` parameter.
 * Strips CR/LF and control characters to prevent header injection.
 */
export function buildContentDisposition(
  type: 'inline' | 'attachment',
  filename: string,
): string {
  // eslint-disable-next-line no-control-regex
  const clean = filename.replace(/[\r\n\x00-\x1F\x7F]/g, '').trim() || 'download'
  const ascii = clean.replace(/[^\x20-\x7E]|["\\;]/g, '_') || 'download'
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987Value(clean)}`
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return value !== null && typeof value === 'object' && typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function'
}

function isSyncIterable(value: unknown): value is Iterable<unknown> {
  return value !== null
    && typeof value === 'object'
    && typeof value !== 'string'
    && !(value instanceof Uint8Array)
    && typeof (value as Iterable<unknown>)[Symbol.iterator] === 'function'
}

function toPullReadableStream(source: StreamSource): ReadableStream<Uint8Array> {
  const resolved = typeof source === 'function' ? source() : source
  if (resolved instanceof ReadableStream)
    return resolved

  const encoder = new TextEncoder()

  if (isAsyncIterable(resolved)) {
    let iterator: AsyncIterator<StreamChunk> | undefined
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        iterator ??= resolved[Symbol.asyncIterator]()

        try {
          const { value, done } = await iterator.next()

          if (done) {
            controller.close()
          }
          else {
            controller.enqueue(typeof value === 'string' ? encoder.encode(value) : value)
          }
        }
        catch (err) {
          controller.error(err)
        }
      },
      async cancel(reason) {
        await iterator?.return?.(reason)
      },
    }, { highWaterMark: 1 })
  }

  let iterator: Iterator<StreamChunk> | undefined
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      iterator ??= resolved[Symbol.iterator]()

      try {
        const { value, done } = iterator.next()

        if (done) {
          controller.close()
        }
        else {
          controller.enqueue(typeof value === 'string' ? encoder.encode(value) : value)
        }
      }
      catch (err) {
        controller.error(err)
      }
    },
    cancel() {
      iterator?.return?.()
    },
  }, { highWaterMark: 1 })
}

/**
 * Pull-based streaming response helper (accepts `ReadableStream`, sync/async
 * iterable, or generator factory function).
 */
export function streamResponse(source: StreamSource, options: StreamHelperOptions = {}): Response {
  const headers = new Headers()

  if (options.type === 'sse') {
    headers.set('Content-Type', 'text/event-stream; charset=utf-8')
    headers.set('Cache-Control', 'no-cache')
    headers.set('Connection', 'keep-alive')
    headers.set('X-Accel-Buffering', 'no')
  }
  else if (options.type === 'ndjson') {
    headers.set('Content-Type', 'application/x-ndjson; charset=utf-8')
  }
  else {
    headers.set('Content-Type', options.contentType ?? 'application/octet-stream')
  }

  if (options.headers) {
    new Headers(options.headers).forEach((value, key) => {
      if (key.toLowerCase() !== 'transfer-encoding')
        headers.set(key, value)
    })
  }

  return new Response(toPullReadableStream(source), {
    status: options.status ?? 200,
    headers,
  })
}

async function* jsonStreamChunks(value: unknown): AsyncGenerator<string> {
  const resolved = typeof value === 'function' ? value() : value

  if (isAsyncIterable(resolved)) {
    yield '['
    let first = true

    for await (const item of resolved) {
      if (!first) yield ','
      first = false
      yield JSON.stringify(item) ?? 'null'
    }

    yield ']'
    return
  }

  if (isSyncIterable(resolved) && !Array.isArray(resolved)) {
    yield '['
    let first = true

    for (const item of resolved) {
      if (!first) yield ','
      first = false
      yield JSON.stringify(item) ?? 'null'
    }

    yield ']'
    return
  }

  if (resolved !== null && typeof resolved === 'object' && !Array.isArray(resolved)) {
    yield '{'
    const entries = Object.entries(resolved as Record<string, unknown>)
    let first = true

    for (const [key, entryVal] of entries) {
      const unwrapped = typeof entryVal === 'function' ? entryVal() : entryVal
      const streamed = isAsyncIterable(unwrapped) || (isSyncIterable(unwrapped) && !Array.isArray(unwrapped))
      const encoded = streamed ? null : JSON.stringify(unwrapped)
      if (encoded === undefined)
        continue

      if (!first) yield ','
      first = false
      yield `${JSON.stringify(key)}:`
      if (encoded === null)
        yield* jsonStreamChunks(unwrapped)
      else
        yield encoded
    }

    yield '}'
    return
  }

  yield JSON.stringify(resolved)
}

/**
 * Stream a JSON response where one or more top-level keys (or the root value)
 * are sync/async generators or iterables — streaming array elements
 * incrementally without buffering the whole payload in memory.
 */
export function streamJson(
  data: Record<string, unknown> | AsyncIterable<unknown> | Iterable<unknown> | (() => AsyncIterable<unknown> | Iterable<unknown>),
  options: { status?: number, headers?: HeadersInit } = {},
): Response {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' })

  if (options.headers) {
    new Headers(options.headers).forEach((value, key) => {
      if (key.toLowerCase() !== 'transfer-encoding')
        headers.set(key, value)
    })
  }

  return new Response(toPullReadableStream(jsonStreamChunks(data)), {
    status: options.status ?? 200,
    headers,
  })
}

function formatSseMessage(item: string | SseEvent): string {
  if (typeof item === 'string') {
    const lines = item.split(/\r\n|[\r\n]/).map(line => `data: ${line}`).join('\n')
    return `${lines}\n\n`
  }

  const lines: string[] = []

  if (item.comment !== undefined) {
    for (const line of String(item.comment).split(/\r\n|[\r\n]/))
      lines.push(`: ${line}`)
  }

  if (item.id !== undefined)
    lines.push(`id: ${String(item.id).replace(/[\r\n]/g, '')}`)
  if (item.event !== undefined)
    lines.push(`event: ${String(item.event).replace(/[\r\n]/g, '')}`)
  if (item.retry !== undefined && Number.isFinite(item.retry))
    lines.push(`retry: ${Math.max(0, Math.floor(item.retry))}`)

  // A comment-only keepalive (`{ comment: 'ping', data: undefined }`) has no
  // data lines: JSON.stringify(undefined) is undefined, and splitting it threw
  // mid-stream.
  if (item.data !== undefined) {
    const payload = typeof item.data === 'string' ? item.data : (JSON.stringify(item.data) ?? '')
    for (const line of payload.split(/\r\n|[\r\n]/))
      lines.push(`data: ${line}`)
  }

  return `${lines.join('\n')}\n\n`
}

async function* sseChunks(source: SseSource): AsyncGenerator<string> {
  const resolved = typeof source === 'function' ? source() : source

  if (isAsyncIterable(resolved)) {
    for await (const item of resolved)
      yield formatSseMessage(item)
  }
  else {
    for (const item of resolved)
      yield formatSseMessage(item)
  }
}

/**
 * Server-Sent Events (`text/event-stream`) streaming helper.
 * Yields formatted SSE frames from raw strings or `{ event, data, id, retry }` objects.
 */
export function sse(
  source: SseSource,
  options: { status?: number, headers?: HeadersInit } = {},
): Response {
  return streamResponse(sseChunks(source), {
    type: 'sse',
    status: options.status ?? 200,
    headers: options.headers,
  })
}

/**
 * Backpressure-safe streaming file download (`Content-Disposition: attachment`
 * with RFC 5987 filename escaping). Never sets HTTP/2-illegal
 * `Transfer-Encoding: chunked`.
 */
export function streamDownload(
  source: StreamSource,
  filename: string,
  headersInit?: HeadersInit,
): Response {
  const headers = new Headers()
  headers.set('Content-Type', 'application/octet-stream')

  if (headersInit) {
    new Headers(headersInit).forEach((value, key) => {
      if (key.toLowerCase() !== 'transfer-encoding')
        headers.set(key, value)
    })
  }

  headers.set('Content-Disposition', buildContentDisposition('attachment', filename))

  return new Response(toPullReadableStream(source), {
    status: 200,
    headers,
  })
}

function weakFileEtag(size: number, mtimeMs: number): string {
  return `W/"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`
}

function parseSingleByteRange(
  rangeHeader: string,
  totalSize: number,
): { start: number, end: number } | 'unsatisfiable' | 'ignore' {
  if (!rangeHeader.toLowerCase().startsWith('bytes='))
    return 'ignore'

  const spec = rangeHeader.slice('bytes='.length).trim()
  // Multi-range requests: handle first range or ignore malformed
  if (!spec || spec.includes(','))
    return 'ignore'

  const dashIdx = spec.indexOf('-')
  if (dashIdx === -1)
    return 'unsatisfiable'

  const startStr = spec.slice(0, dashIdx).trim()
  const endStr = spec.slice(dashIdx + 1).trim()

  if (totalSize === 0)
    return 'unsatisfiable'

  if (startStr === '') {
    // Suffix byte range: `-500` -> last 500 bytes
    if (!/^\d+$/.test(endStr))
      return 'unsatisfiable'

    const suffixLen = Number.parseInt(endStr, 10)
    if (suffixLen <= 0)
      return 'unsatisfiable'

    const start = Math.max(0, totalSize - suffixLen)
    return { start, end: totalSize - 1 }
  }

  if (!/^\d+$/.test(startStr))
    return 'unsatisfiable'
  const start = Number.parseInt(startStr, 10)
  if (start >= totalSize)
    return 'unsatisfiable'

  if (endStr === '') {
    return { start, end: totalSize - 1 }
  }

  if (!/^\d+$/.test(endStr))
    return 'unsatisfiable'
  const end = Math.min(Number.parseInt(endStr, 10), totalSize - 1)
  if (end < start)
    return 'unsatisfiable'

  return { start, end }
}

function wrapStreamWithCleanup(
  stream: ReadableStream<Uint8Array>,
  onFinished: () => Promise<void>,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let cleaned = false
  const cleanup = async () => {
    if (cleaned) return

    cleaned = true

    try {
      await onFinished()
    }
    catch {
      // Best-effort post-send file deletion
    }
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      reader ??= stream.getReader()

      try {
        const { value, done } = await reader.read()

        if (done) {
          controller.close()
          await cleanup()
        }
        else if (value) {
          controller.enqueue(value)
        }
      }
      catch (err) {
        controller.error(err)
        await cleanup()
      }
    },
    async cancel(reason) {
      try {
        if (reader)
          await reader.cancel(reason)
        else
          await stream.cancel(reason)
      }
      catch { /* ignore */ }
      await cleanup()
    },
  }, { highWaterMark: 1 })
}

function isContainedPath(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * Serve a file from disk with full HTTP `Range` (`206` / `416`), `Accept-Ranges: bytes`,
 * `ETag` + `Last-Modified` (`304 Not Modified`), RFC 5987 `Content-Disposition`,
 * optional `rootDir` confinement (with symlink resolution), and optional `deleteFileAfterSend`.
 */
export async function fileResponse(
  filePath: string,
  options: FileResponseOptions = {},
): Promise<Response> {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0'))
    return new Response('Forbidden', { status: 403 })

  let effectivePath = filePath

  if (options.rootDir !== undefined) {
    if (typeof options.rootDir !== 'string' || options.rootDir.length === 0 || options.rootDir.includes('\0'))
      return new Response('Forbidden', { status: 403 })

    const lexicalRoot = resolve(options.rootDir)
    let resolvedRoot: string

    try {
      resolvedRoot = await realpath(lexicalRoot)
    }
    catch {
      return new Response('Forbidden', { status: 403 })
    }

    const candidate = resolve(lexicalRoot, filePath)
    let resolvedTarget: string

    try {
      resolvedTarget = await realpath(candidate)
    }
    catch {
      // Distinguish attempted traversal outside rootDir (403) from missing file inside rootDir (404).
      const candidateFromRealRoot = resolve(resolvedRoot, filePath)
      if (!isContainedPath(lexicalRoot, candidate) && !isContainedPath(resolvedRoot, candidateFromRealRoot))
        return new Response('Forbidden', { status: 403 })

      return new Response('Not Found', { status: 404 })
    }

    if (!isContainedPath(resolvedRoot, resolvedTarget))
      return new Response('Forbidden', { status: 403 })

    effectivePath = resolvedTarget
  }

  let info: Awaited<ReturnType<typeof stat>>

  try {
    info = await stat(effectivePath)
    if (!info.isFile())
      return new Response('Not Found', { status: 404 })
  }
  catch {
    return new Response('Not Found', { status: 404 })
  }

  const req = options.request ?? (getCurrentRequest() as unknown as Request | undefined)
  const size = info.size
  const mtimeMs = info.mtimeMs
  const lastModified = new Date(mtimeMs).toUTCString()
  const etag = options.etag !== false ? weakFileEtag(size, mtimeMs) : undefined

  const bunFile = Bun.file(effectivePath)
  const contentType = options.contentType || bunFile.type || 'application/octet-stream'

  const headers = new Headers()
  headers.set('Content-Type', contentType)
  headers.set('Accept-Ranges', 'bytes')
  headers.set('Last-Modified', lastModified)
  if (etag)
    headers.set('ETag', etag)
  if (options.cacheControl)
    headers.set('Cache-Control', options.cacheControl)

  if (options.disposition) {
    const name = options.filename || basename(effectivePath)
    headers.set('Content-Disposition', buildContentDisposition(options.disposition, name))
  }
  else if (options.filename) {
    headers.set('Content-Disposition', buildContentDisposition('inline', options.filename))
  }

  if (options.headers) {
    new Headers(options.headers).forEach((value, key) => {
      if (key.toLowerCase() !== 'transfer-encoding')
        headers.set(key, value)
    })
  }

  // Conditional caching (If-None-Match / If-Modified-Since) -> 304 Not Modified
  const method = (req?.method ?? 'GET').toUpperCase()

  if (req && (method === 'GET' || method === 'HEAD') && options.etag !== false) {
    const ifNoneMatch = req.headers.get('if-none-match')

    if (ifNoneMatch !== null) {
      if (ifNoneMatchMatches(ifNoneMatch, headers.get('etag') ?? '')) {
        return new Response(null, { status: 304, headers })
      }
    }
    else {
      const ifModifiedSince = req.headers.get('if-modified-since')

      if (ifModifiedSince) {
        const sinceMs = Date.parse(ifModifiedSince)
        const modifiedMs = Date.parse(headers.get('last-modified') ?? '')
        if (Number.isFinite(sinceMs) && modifiedMs <= sinceMs) {
          return new Response(null, { status: 304, headers })
        }
      }
    }
  }

  // HTTP Range handling (RFC 9110 §14)
  const rangeHeader = req?.headers.get('range')
  const ifRange = req?.headers.get('if-range')
  // A weak tag cannot establish that two byte ranges belong to the same file.
  const canResume = ifRange == null || (ifRange.startsWith('"')
    ? ifRange === headers.get('etag')
    : Number.isFinite(Date.parse(ifRange)) && ifRange === headers.get('last-modified'))

  if (method === 'GET' && rangeHeader && canResume) {
    const parsedRange = parseSingleByteRange(rangeHeader, size)

    if (parsedRange === 'unsatisfiable') {
      headers.set('Content-Range', `bytes */${size}`)
      headers.delete('Content-Length')
      return new Response(null, { status: 416, headers })
    }

    if (parsedRange !== 'ignore') {
      const { start, end } = parsedRange
      const chunkLength = end - start + 1
      headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
      headers.set('Content-Length', String(chunkLength))

      const sliceStream = bunFile.slice(start, end + 1).stream()
      const body = options.deleteFileAfterSend
        ? wrapStreamWithCleanup(sliceStream, () => unlink(effectivePath))
        : sliceStream
      return new Response(body, { status: 206, headers })
    }
  }

  headers.set('Content-Length', String(size))

  if (method === 'HEAD') {
    // HEAD is safe/idempotent: never delete a `deleteFileAfterSend` file before GET reads it.
    return new Response(null, { status: 200, headers })
  }

  const fileStream = bunFile.stream()
  const body = options.deleteFileAfterSend
    ? wrapStreamWithCleanup(fileStream, () => unlink(effectivePath))
    : fileStream
  return new Response(body, { status: 200, headers })
}

/**
 * Serve a file as a downloadable attachment (`Content-Disposition: attachment`)
 * with full Range, ETag, Last-Modified, RFC 5987 filename escaping, and
 * optional `deleteFileAfterSend`.
 */
export function downloadResponse(
  filePath: string,
  filename?: string,
  options: Omit<FileResponseOptions, 'disposition' | 'filename'> = {},
): Promise<Response> {
  return fileResponse(filePath, {
    ...options,
    disposition: 'attachment',
    filename: filename || basename(filePath),
  })
}

function parseCookiesFromHeader(header: string | null): Record<string, string> {
  if (!header) return {}

  const out: Record<string, string> = {}

  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue

    const name = part.slice(0, eq).trim()
    const val = part.slice(eq + 1).trim()
    if (name)
      out[name] = val
  }

  return out
}

function isSecureRequest(req?: { url?: string, headers?: { get?: (name: string) => string | null } } | null): boolean {
  if (!req)
    return false

  const rec = req as Record<string, unknown>
  if (rec._forwardedProto === 'https')
    return true

  if (rec._trustedProxy === true) {
    const forwardedProto = req.headers?.get?.('x-forwarded-proto')?.split(',').at(-1)?.trim().toLowerCase()
    if (forwardedProto === 'https')
      return true
  }

  if (typeof req.url === 'string' && req.url.startsWith('https:'))
    return true
  // Behind a gateway that terminates TLS the request arrives as plain http,
  // and an `X-Forwarded-Proto` nobody vouched for is only a claim. A request
  // for the app's configured https origin is evidence, the same the CSRF
  // cookie takes its Secure flag from, so a flash cookie is not sent in the
  // clear by every deployment that has not also set up TrustProxies.
  return typeof req.headers?.get === 'function' && isSecureCsrfOrigin(req as Request, false)
}

function formatFlashCookie(name: string, payload: unknown, request?: Request | null): string {
  const encoded = name === FLASH_INPUT_COOKIE ? encodeFlashInput(payload as Record<string, unknown>) : encodeFlash(name, payload)
  const req = request ?? (getCurrentRequest() as unknown as Request | undefined)
  const secureAttr = isSecureRequest(req) ? '; Secure' : ''
  return `${name}=${encoded}; Path=/; HttpOnly; SameSite=Lax; Max-Age=60${secureAttr}`
}

function isSafeRelativePath(candidate: string): boolean {
  if (!candidate || !candidate.startsWith('/') || candidate.startsWith('//'))
    return false
  if (candidate.includes('\\'))
    return false
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1F\x7F]/.test(candidate))
    return false

  try {
    const parsed = new URL(candidate, 'http://stacks.invalid')
    return parsed.origin === 'http://stacks.invalid'
  }
  catch {
    return false
  }
}

export function isSameOriginUrl(candidate: string, requestUrl: string): boolean {
  if (!candidate)
    return false
  if (/^\s/.test(candidate))
    return false
  if (candidate.includes('\\'))
    return false
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1F\x7F]/.test(candidate))
    return false
  if (candidate.startsWith('//'))
    return false

  try {
    const reqOrigin = new URL(requestUrl).origin
    if (reqOrigin === 'null')
      return false

    const parsed = new URL(candidate, reqOrigin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return false

    return parsed.origin === reqOrigin
  }
  catch {
    return false
  }
}

/**
 * Fluent HTTP Redirect Response (extends Web `Response` so it can be returned
 * directly from route handlers and actions).
 *
 * Supports `.with()`, `.withInput()`, `.withErrors()`, `.withFragment()`,
 * `.route()`, and `.intended()`, serializing flash payloads as `Set-Cookie`
 * headers that survive the redirect.
 */
/** Common HTTP redirect status codes with literal autocomplete. */
// eslint-disable-next-line ts/no-empty-object-type
export type RedirectStatus = 301 | 302 | 303 | 307 | 308 | (number & {})

/** Common HTTP response header names with literal autocomplete. */
export type KnownResponseHeader =
  | 'Cache-Control'
  | 'Content-Disposition'
  | 'Content-Encoding'
  | 'Content-Language'
  | 'Content-Length'
  | 'Content-Security-Policy'
  | 'Content-Type'
  | 'ETag'
  | 'Expires'
  | 'Last-Modified'
  | 'Link'
  | 'Location'
  | 'Referrer-Policy'
  | 'Retry-After'
  | 'Set-Cookie'
  | 'Strict-Transport-Security'
  | 'Vary'
  | 'X-Content-Type-Options'
  | 'X-Frame-Options'
  | 'X-RateLimit-Limit'
  | 'X-RateLimit-Remaining'
  | 'X-Request-Id'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export class RedirectResponse extends Response {
  private _flashData: Record<string, unknown> = {}
  private _flashInput?: Record<string, unknown>
  private _flashErrors?: Record<string, Record<string, string[]>>
  private _customCookies: string[] = []
  private _request?: Request

  constructor(location: string, status: RedirectStatus = 302, headers?: HeadersInit, request?: Request) {
    const h = new Headers(headers)
    h.set('Location', location)
    super(null, { status, headers: h })
    this._request = request
  }

  private syncFlashCookies(): void {
    // Rebuild Set-Cookie headers cleanly without duplicating flash cookies
    const existing = typeof this.headers.getSetCookie === 'function'
      ? this.headers.getSetCookie()
      : []
    const nonFlash = existing.filter(c =>
      !c.startsWith(`${FLASH_DATA_COOKIE}=`)
      && !c.startsWith(`${FLASH_INPUT_COOKIE}=`)
      && !c.startsWith(`${FLASH_ERRORS_COOKIE}=`),
    )
    this.headers.delete('Set-Cookie')
    for (const c of nonFlash)
      this.headers.append('Set-Cookie', c)
    for (const c of this._customCookies)
      this.headers.append('Set-Cookie', c)

    if (Object.keys(this._flashData).length > 0)
      this.headers.append('Set-Cookie', formatFlashCookie(FLASH_DATA_COOKIE, this._flashData, this._request))
    if (this._flashInput !== undefined)
      this.headers.append('Set-Cookie', formatFlashCookie(FLASH_INPUT_COOKIE, this._flashInput, this._request))
    if (this._flashErrors !== undefined)
      this.headers.append('Set-Cookie', formatFlashCookie(FLASH_ERRORS_COOKIE, this._flashErrors, this._request))
  }

  /** Flash a key/value pair (or object of key/value pairs) onto the redirect response. */
  with(key: string, value: unknown): this
  with(data: Record<string, unknown>): this
  with(keyOrData: string | Record<string, unknown>, value?: unknown): this {
    if (typeof keyOrData === 'string') {
      this._flashData[keyOrData] = value
    }
    else if (keyOrData && typeof keyOrData === 'object') {
      Object.assign(this._flashData, keyOrData)
    }

    this.syncFlashCookies()
    return this
  }

  /**
   * Flash form input onto the redirect so `request.old()` can read it on the next request.
   * Defaults to the current request's input (excluding password/secret fields).
   */
  withInput(input?: Record<string, unknown>): this {
    let source = input

    if (!source) {
      const current = getCurrentRequest()
      if (current && typeof current.all === 'function')
        source = current.all()
      else
        source = {}
    }

    this._flashInput = withoutSecrets(source)
    this.syncFlashCookies()
    return this
  }

  /** Flash validation errors into a named error bag (default: `'default'`). */
  withErrors(errors: Record<string, string | string[]>, bag = 'default'): this {
    const normalized: Record<string, string[]> = {}

    for (const [field, messages] of Object.entries(errors)) {
      normalized[field] = Array.isArray(messages) ? messages : [messages]
    }

    this._flashErrors ??= {}
    this._flashErrors[bag] = normalized
    this.syncFlashCookies()
    return this
  }

  /** Append or replace the `#fragment` hash on the redirect `Location`. */
  withFragment(hash: string): this {
    const clean = hash.replace(/^#+/, '')
    const current = this.headers.get('Location') || '/'
    const base = current.split('#')[0] ?? current
    this.headers.set('Location', clean ? `${base}#${clean}` : base)
    return this
  }

  /** Point this redirect at a named route resolved via `url(name, params)`. */
  route<TName extends KnownRouteName>(
    name: TName,
    ...rest: RequiresUrlParams<TName> extends true ? [params: UrlParams<TName>] : [params?: UrlParams<TName>]
  ): this
  route(name: string, params: Record<string, UrlParamValue> = {}): this {
    const target = (resolveNamedUrl as (n: string, p?: Record<string, UrlParamValue>) => string)(name, params)
    this.headers.set('Location', target)
    return this
  }

  /**
   * Redirect to the user's intended URL (from cookie/session) if it is same-origin,
   * otherwise fall back to `fallback`.
   */
  intended(fallback = '/'): this {
    const req = this._request ?? (getCurrentRequest() as unknown as Request | undefined)
    const cookies = parseCookiesFromHeader(req?.headers.get('cookie') ?? null)
    const rawIntended = cookies[INTENDED_URL_COOKIE]
    let target = fallback

    if (rawIntended) {
      try {
        const decoded = decodeURIComponent(rawIntended)
        const allowed = req && typeof req.url === 'string' && req.url.length > 0
          ? isSameOriginUrl(decoded, req.url)
          : isSafeRelativePath(decoded)

        if (allowed) {
          target = decoded
        }
      }
      catch {
        target = fallback
      }
    }

    this.headers.set('Location', target)
    return this
  }

  /** Set a response header. */
  header(name: KnownResponseHeader, value: string): this {
    this.headers.set(name, value)
    return this
  }
}

/**
 * Create a fluent {@link RedirectResponse}.
 */
export function redirect(location = '/', status: RedirectStatus = 302, headers?: HeadersInit): RedirectResponse {
  return new RedirectResponse(location, status, headers)
}

/**
 * Redirect back to the request's `Referer` if it is same-origin; otherwise
 * fall back safely to `fallback` (prevents open-redirect vulnerabilities).
 *
 * Reads the ambient request from `getCurrentRequest()` when `request` is omitted.
 */
export function back(fallback = '/', request?: Request): RedirectResponse {
  const req = request ?? (getCurrentRequest() as unknown as Request | undefined)
  const referer = req?.headers.get('referer')?.trim()
  if (req && referer && isSameOriginUrl(referer, req.url)) {
    return new RedirectResponse(referer, 302, undefined, req)
  }

  return new RedirectResponse(fallback, 302, undefined, req)
}
