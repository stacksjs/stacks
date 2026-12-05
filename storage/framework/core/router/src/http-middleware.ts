/**
 * Built-in HTTP middleware factories:
 * - `createTrimStringsMiddleware`
 * - `createConvertEmptyStringsToNullMiddleware`
 * - `createTrustProxiesMiddleware`
 * - `createTrustHostsMiddleware`
 * - `createSetCacheHeadersMiddleware`
 * - `createIdempotencyMiddleware`
 */

import type { EnhancedRequest, MiddlewareHandler as BunMiddlewareHandler, NextFunction } from '@stacksjs/bun-router'
import type { CachePolicy } from './cache-control'
import { Buffer } from 'node:buffer'
import { applyCachePolicy, ifNoneMatchMatches, validateCachePolicy } from './cache-control'
import { peerSocket } from './peer-socket'

const DEFAULT_TRIM_EXCEPT = [
  'current_password',
  'password',
  'password_confirmation',
]

export interface TrimStringsOptions {
  /** Input keys to skip trimming (merged with password fields by default). */
  except?: string[]
  /** When `true`, password fields are not automatically excluded. Default: `false`. */
  includePasswords?: boolean
}

function transformObjectStrings(
  value: unknown,
  except: Set<string>,
  transform: (s: string) => unknown,
  keyPath = '',
): unknown {
  if (typeof value === 'string') {
    return except.has(keyPath) ? value : transform(value)
  }
  if (Array.isArray(value)) {
    return value.map(item => transformObjectStrings(item, except, transform, keyPath))
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = Object.getPrototypeOf(value) === null ? Object.create(null) : {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const fullPath = keyPath ? `${keyPath}.${k}` : k
      if (except.has(k) || except.has(fullPath)) {
        out[k] = v
      }
      else {
        out[k] = transformObjectStrings(v, except, transform, fullPath)
      }
    }
    return out
  }
  return value
}

function mutateRequestInput(
  req: EnhancedRequest,
  except: Set<string>,
  transform: (s: string) => unknown,
): void {
  if (req.jsonBody && typeof req.jsonBody === 'object') {
    req.jsonBody = transformObjectStrings(req.jsonBody, except, transform) as EnhancedRequest['jsonBody']
  }
  if (req.formBody && typeof req.formBody === 'object') {
    req.formBody = transformObjectStrings(req.formBody, except, transform) as EnhancedRequest['formBody']
  }
  const query = req.query as Record<string, unknown> | undefined
  if (query && typeof query === 'object') {
    const transformed = transformObjectStrings(query, except, transform) as Record<string, unknown>
    for (const [k, v] of Object.entries(transformed)) {
      query[k] = v
    }
  }
  // Invalidate memoized `all()` snapshot so downstream reads see updated values.
  if (req._allInputCache !== undefined) {
    req._allInputCache = undefined
  }
}

/**
 * Trim leading/trailing whitespace from string values in request body & query.
 * Skips password fields by default.
 */
export function createTrimStringsMiddleware(options: TrimStringsOptions = {}): BunMiddlewareHandler {
  const except = new Set<string>(options.includePasswords ? [] : DEFAULT_TRIM_EXCEPT)
  if (options.except) {
    for (const key of options.except)
      except.add(key)
  }

  return async (req: EnhancedRequest, next: NextFunction): Promise<Response | null> => {
    mutateRequestInput(req, except, s => s.trim())
    return await next()
  }
}

export interface ConvertEmptyStringsOptions {
  /** Input keys to keep as empty strings instead of converting to `null`. */
  except?: string[]
}

/**
 * Convert empty string (`''`) inputs in request body & query to `null`.
 */
export function createConvertEmptyStringsToNullMiddleware(
  options: ConvertEmptyStringsOptions = {},
): BunMiddlewareHandler {
  const except = new Set<string>(options.except ?? [])

  return async (req: EnhancedRequest, next: NextFunction): Promise<Response | null> => {
    mutateRequestInput(req, except, s => (s === '' ? null : s))
    return await next()
  }
}

export type ForwardedHeaderKind = 'for' | 'proto' | 'host' | 'port'

export interface TrustProxiesOptions {
  /**
   * Trusted proxy IP addresses, CIDR ranges (e.g. `'10.0.0.0/8'`), or `'*'` / `'**'`
   * to trust all peers.
   */
  proxies: '*' | '**' | string | string[]
  /**
   * Which `X-Forwarded-*` headers to honor when peer is trusted.
   * Default: `['for', 'proto', 'host', 'port']`.
   */
  headers?: ForwardedHeaderKind[]
}

function normalizeIp(ip: string): string {
  const trimmed = ip.trim()
  return trimmed.toLowerCase().startsWith('::ffff:') ? trimmed.slice(7) : trimmed
}

function isValidPort(port: string): boolean {
  if (!/^\d{1,5}$/.test(port))
    return false
  const num = Number(port)
  return num >= 1 && num <= 65535
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let result = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet < 0 || octet > 255) return null
    result = ((result << 8) | octet) >>> 0
  }
  return result
}

function ipMatchesRule(ip: string, rule: string): boolean {
  const normIp = normalizeIp(ip)
  const normRule = normalizeIp(rule)
  if (normRule === '*' || normRule === '**')
    return true
  if (normIp === normRule)
    return true

  const slashIdx = normRule.indexOf('/')
  if (slashIdx !== -1) {
    const netStr = normRule.slice(0, slashIdx)
    const prefixLen = Number(normRule.slice(slashIdx + 1))
    const ipInt = ipv4ToInt(normIp)
    const netInt = ipv4ToInt(netStr)
    if (ipInt !== null && netInt !== null && Number.isInteger(prefixLen) && prefixLen >= 0 && prefixLen <= 32) {
      if (prefixLen === 0) return true
      const mask = (~0 << (32 - prefixLen)) >>> 0
      return (ipInt & mask) === (netInt & mask)
    }
  }
  return false
}

function isPeerTrusted(peerIp: string | undefined, rules: string[]): boolean {
  if (rules.includes('*') || rules.includes('**'))
    return true
  if (!peerIp)
    return false
  return rules.some(rule => ipMatchesRule(peerIp, rule))
}

function readPeerAddress(req: EnhancedRequest): string | undefined {
  const socket = peerSocket(req as unknown as Request)
  if (socket?.address)
    return socket.address
  const rec = req as unknown as Record<string, unknown>
  if (typeof rec._peerAddress === 'string' && rec._peerAddress)
    return rec._peerAddress
  if (typeof rec.remoteAddress === 'string' && rec.remoteAddress)
    return rec.remoteAddress
  if (typeof rec.ip === 'string' && rec.ip)
    return rec.ip
  return undefined
}

/**
 * Trust reverse-proxy `X-Forwarded-*` headers ONLY when the immediate peer IP
 * matches the configured `proxies` list/CIDR.
 *
 * When trusted, resolves the real client IP (walking `X-Forwarded-For`
 * right-to-left past trusted hops) and stamps normalized proxy metadata on the
 * request (`_trustedProxy`, `_trustedClientIp`, `_forwardedProto`,
 * `_forwardedHost`, `_forwardedPort`). When untrusted, ignores forwarded
 * headers so spoofed client headers are never trusted.
 */
export function createTrustProxiesMiddleware(options: TrustProxiesOptions): BunMiddlewareHandler {
  const rules = Array.isArray(options.proxies) ? options.proxies : [options.proxies]
  const allowed = new Set<ForwardedHeaderKind>(options.headers ?? ['for', 'proto', 'host', 'port'])

  return async (req: EnhancedRequest, next: NextFunction): Promise<Response | null> => {
    const peerIp = readPeerAddress(req)
    const trusted = isPeerTrusted(peerIp, rules)
    const rec = req as unknown as Record<string, unknown>
    rec._trustedProxy = trusted

    if (!trusted) {
      if (peerIp)
        rec._trustedClientIp = normalizeIp(peerIp)
      return await next()
    }

    if (allowed.has('for')) {
      const xff = req.headers.get('x-forwarded-for')
      if (xff) {
        const hops = xff.split(',').map(s => normalizeIp(s)).filter(Boolean)
        // Walk right-to-left skipping trusted proxy hops so a spoofed leftmost entry cannot forge client IP
        let clientIp = hops[0]
        if (!rules.includes('*') && !rules.includes('**')) {
          for (let i = hops.length - 1; i >= 0; i--) {
            if (!isPeerTrusted(hops[i], rules)) {
              clientIp = hops[i]
              break
            }
          }
        }
        if (clientIp) {
          rec._trustedClientIp = clientIp
          rec.ip = clientIp
        }
      }
      else if (peerIp) {
        rec._trustedClientIp = normalizeIp(peerIp)
      }
    }

    if (allowed.has('proto')) {
      const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
      if (proto === 'http' || proto === 'https') {
        rec._forwardedProto = proto
      }
    }

    if (allowed.has('host')) {
      const host = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim()
      if (host && !/[\r\n\s]/.test(host)) {
        rec._forwardedHost = host
      }
    }

    if (allowed.has('port')) {
      const port = req.headers.get('x-forwarded-port')?.split(',')[0]?.trim()
      if (port && isValidPort(port)) {
        rec._forwardedPort = Number(port)
      }
    }

    return await next()
  }
}

export interface TrustHostsOptions {
  /** Allowed hostnames, glob patterns (e.g. `'*.example.com'`), or regular expressions. */
  hosts: Array<string | RegExp>
}

function compileHostMatcher(pattern: string | RegExp): RegExp {
  if (pattern instanceof RegExp)
    return pattern
  const trimmed = pattern.trim().toLowerCase()
  const escaped = trimmed
    .split('*')
    .map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^.]+(?:\\.[^.]+)*')
  return new RegExp(`^${escaped}$`, 'i')
}

function extractHostname(hostHeader: string): string | null {
  const trimmed = hostHeader.trim()
  if (!trimmed || /[\s/\\@\r\n]/.test(trimmed))
    return null
  // IPv6 literal like `[::1]:3000`
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']')
    if (end === -1) return null
    const rest = trimmed.slice(end + 1)
    if (rest.length > 0 && (!rest.startsWith(':') || !isValidPort(rest.slice(1))))
      return null
    return trimmed.slice(0, end + 1).toLowerCase()
  }
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx !== -1) {
    const port = trimmed.slice(colonIdx + 1)
    if (!isValidPort(port))
      return null
    const host = trimmed.slice(0, colonIdx)
    return host ? host.toLowerCase() : null
  }
  return trimmed.toLowerCase()
}

/**
 * Validate the incoming `Host` header against an allowlist of strings, globs,
 * or regexes. Rejects untrusted or missing hosts with `400 Bad Request`.
 */
export function createTrustHostsMiddleware(options: TrustHostsOptions): BunMiddlewareHandler {
  const matchers = options.hosts.map(compileHostMatcher)

  return async (req: EnhancedRequest, next: NextFunction): Promise<Response | null> => {
    let rawHost = req.headers.get('host')
    if (!rawHost) {
      try {
        rawHost = new URL(req.url).host
      }
      catch {
        rawHost = null
      }
    }
    const hostname = rawHost ? extractHostname(rawHost) : null
    if (!hostname || !matchers.some(re => re.test(hostname))) {
      return Response.json(
        { error: 'Bad Request', message: 'Untrusted Host header' },
        { status: 400 },
      )
    }
    return await next()
  }
}

function ifMatchMatches(header: string | null, etag: string | null): boolean {
  if (!header) return true
  if (!etag) return false
  const stripWeak = (v: string) => v.trim().replace(/^W\//, '')
  const target = stripWeak(etag)
  return header.split(',').some(tag => tag.trim() === '*' || stripWeak(tag) === target)
}

/**
 * Apply HTTP caching headers (`Cache-Control`, `ETag`, `CDN-Cache-Control`, `Vary`)
 * and evaluate conditional request preconditions:
 * - `If-None-Match` / `If-Modified-Since` -> `304 Not Modified`
 * - `If-Match` / `If-Unmodified-Since` -> `412 Precondition Failed`
 */
export function createSetCacheHeadersMiddleware(policy: CachePolicy): BunMiddlewareHandler {
  validateCachePolicy(policy)

  return async (req: EnhancedRequest, next: NextFunction): Promise<Response | null> => {
    const rawResponse = await next()
    if (!rawResponse)
      return rawResponse

    const response = await applyCachePolicy(req as unknown as Request, rawResponse, policy)

    // Evaluate `If-Modified-Since` -> 304 when `If-None-Match` was not present
    const method = req.method.toUpperCase()
    const lastModified = response.headers.get('last-modified')
    if (
      response.status === 200
      && (method === 'GET' || method === 'HEAD')
      && !req.headers.get('if-none-match')
      && lastModified
    ) {
      const ims = req.headers.get('if-modified-since')
      if (ims) {
        const imsMs = Date.parse(ims)
        const lmMs = Date.parse(lastModified)
        if (Number.isFinite(imsMs) && Number.isFinite(lmMs) && lmMs <= imsMs) {
          const headers = new Headers(response.headers)
          headers.delete('content-length')
          headers.delete('content-type')
          return new Response(null, { status: 304, headers })
        }
      }
    }

    // Evaluate `If-Match` -> 412 Precondition Failed
    const ifMatch = req.headers.get('if-match')
    if (ifMatch) {
      const etag = response.headers.get('etag')
      if (!ifMatchMatches(ifMatch, etag)) {
        return new Response(null, { status: 412 })
      }
    }

    // Evaluate `If-Unmodified-Since` -> 412 Precondition Failed
    const ifUnmodifiedSince = req.headers.get('if-unmodified-since')
    if (ifUnmodifiedSince && !ifMatch && lastModified) {
      const iusMs = Date.parse(ifUnmodifiedSince)
      const lmMs = Date.parse(lastModified)
      if (Number.isFinite(iusMs) && Number.isFinite(lmMs) && lmMs > iusMs) {
        return new Response(null, { status: 412 })
      }
    }

    // Also handle `If-None-Match` when response already had an ETag on non-GET/HEAD -> 412
    const ifNoneMatch = req.headers.get('if-none-match')
    if (ifNoneMatch && method !== 'GET' && method !== 'HEAD') {
      const etag = response.headers.get('etag')
      if (etag && ifNoneMatchMatches(ifNoneMatch, etag)) {
        return new Response(null, { status: 412 })
      }
    }

    return response
  }
}

export interface IdempotencyRecord {
  state: 'in-flight' | 'completed'
  fingerprint: string
  expiresAt: number
  status?: number
  headers?: Array<[string, string]>
  bodyBase64?: string
}

export interface IdempotencyStore {
  get: (key: string) => IdempotencyRecord | undefined | Promise<IdempotencyRecord | undefined>
  set: (key: string, record: IdempotencyRecord, ttlSeconds: number) => void | Promise<void>
  delete: (key: string) => void | Promise<void>
}

export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, IdempotencyRecord>()
  private readonly maxEntries: number

  constructor(maxEntries = 10_000) {
    this.maxEntries = Math.max(1, maxEntries)
  }

  get(key: string): IdempotencyRecord | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (Date.now() > entry.expiresAt) {
      this.entries.delete(key)
      return undefined
    }
    return entry
  }

  set(key: string, record: IdempotencyRecord): void {
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined)
        this.entries.delete(oldest)
    }
    this.entries.set(key, record)
  }

  delete(key: string): void {
    this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }
}

export interface IdempotencyOptions {
  /** Backing store for idempotency records (defaults to bounded in-memory store). */
  store?: IdempotencyStore
  /** Cache lifetime in seconds (default: `86400` / 24 hours). */
  ttlSeconds?: number
  /** HTTP methods enforced (default: `['POST', 'PUT', 'PATCH', 'DELETE']`). */
  methods?: string[]
  /** Header name carrying the idempotency key (default: `'Idempotency-Key'`). */
  headerName?: string
  /** Whether to cache 5xx responses (default: `false` so server failures can be retried). */
  cacheServerErrors?: boolean
}

async function computeRequestFingerprint(req: EnhancedRequest): Promise<string> {
  const url = new URL(req.url)
  let bodyText = ''
  if (typeof req._rawBody === 'string') {
    bodyText = req._rawBody
  }
  else if (req.jsonBody !== undefined) {
    bodyText = JSON.stringify(req.jsonBody)
  }
  else if (req.formBody !== undefined) {
    bodyText = JSON.stringify(req.formBody)
  }
  else if (req.body !== null) {
    try {
      bodyText = await req.clone().text()
    }
    catch {
      bodyText = ''
    }
  }

  const payload = `${req.method.toUpperCase()}\n${url.pathname}${url.search}\n${bodyText}`
  return new Bun.CryptoHasher('sha256').update(payload).digest('hex')
}

/**
 * RFC draft `Idempotency-Key` middleware:
 * - Fingerprints `method + path + body` via SHA-256
 * - Rejects mismatched fingerprint on same key with `422 Unprocessable Entity`
 * - Rejects concurrent in-flight duplicate with `409 Conflict`
 * - Caches and replays completed responses with `Idempotency-Replayed: true`
 */
export function createIdempotencyMiddleware(options: IdempotencyOptions = {}): BunMiddlewareHandler {
  const store = options.store ?? new MemoryIdempotencyStore()
  const ttlSeconds = Math.max(1, Math.floor(options.ttlSeconds ?? 86_400))
  const methods = new Set((options.methods ?? ['POST', 'PUT', 'PATCH', 'DELETE']).map(m => m.toUpperCase()))
  const headerName = options.headerName ?? 'Idempotency-Key'
  const cacheServerErrors = options.cacheServerErrors ?? false

  return async (req: EnhancedRequest, next: NextFunction): Promise<Response | null> => {
    if (!methods.has(req.method.toUpperCase()))
      return await next()

    const rawKey = req.headers.get(headerName)?.trim()
    if (!rawKey)
      return await next()

    const fingerprint = await computeRequestFingerprint(req)
    const existing = await store.get(rawKey)

    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return Response.json(
          {
            error: 'Unprocessable Entity',
            message: `${headerName} was already used with a different request payload.`,
          },
          { status: 422 },
        )
      }

      if (existing.state === 'in-flight') {
        return Response.json(
          {
            error: 'Conflict',
            message: `A request with this ${headerName} is currently in progress.`,
          },
          { status: 409 },
        )
      }

      const replayHeaders = new Headers(existing.headers ?? [])
      replayHeaders.set('Idempotency-Replayed', 'true')
      const status = existing.status ?? 200
      if (status === 204 || status === 205 || status === 304)
        return new Response(null, { status, headers: replayHeaders })

      const bodyBytes = existing.bodyBase64 ? Buffer.from(existing.bodyBase64, 'base64') : new Uint8Array(0)
      return new Response(bodyBytes, { status, headers: replayHeaders })
    }

    const expiresAt = Date.now() + ttlSeconds * 1000
    await store.set(rawKey, {
      state: 'in-flight',
      fingerprint,
      expiresAt,
    }, ttlSeconds)

    try {
      const response = await next()
      if (!response) {
        await store.delete(rawKey)
        return response
      }

      if (!cacheServerErrors && response.status >= 500) {
        await store.delete(rawKey)
        return response
      }

      const rawBytes = response.status === 204 || response.status === 205 || response.status === 304
        ? new Uint8Array(0)
        : new Uint8Array(await response.arrayBuffer())

      const storedHeaders: Array<[string, string]> = []
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() !== 'set-cookie')
          storedHeaders.push([key, value])
      })

      await store.set(rawKey, {
        state: 'completed',
        fingerprint,
        expiresAt: Date.now() + ttlSeconds * 1000,
        status: response.status,
        headers: storedHeaders,
        bodyBase64: rawBytes.byteLength > 0 ? Buffer.from(rawBytes).toString('base64') : '',
      }, ttlSeconds)

      return new Response(
        response.status === 204 || response.status === 205 || response.status === 304 ? null : rawBytes,
        {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        },
      )
    }
    catch (err) {
      await store.delete(rawKey)
      throw err
    }
  }
}
