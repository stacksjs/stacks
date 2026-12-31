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
import { isApiRequest } from './api-shape'
import { applyCachePolicy, ifNoneMatchMatches, validateCachePolicy } from './cache-control'
import { errorBody, negotiatedErrorResponse, wantsProblemJson } from './error-body'
import { peerSocket } from './peer-socket-store'

const BASELINE_ERROR_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
}

function escapeErrorHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** The encoded request path without query or fragment, including for relative URLs. */
export function requestPathname(req: { readonly url?: string }): string | undefined {
  if (!req.url)
    return undefined

  try {
    return new URL(req.url, 'http://localhost').pathname
  }
  catch {
    return undefined
  }
}

function negotiatedMiddlewareError(
  req: EnhancedRequest,
  status: number,
  errorTitle: string,
  message: string,
): Response {
  const reqId = (req as unknown as { _requestId?: string })._requestId

  if (wantsProblemJson(req.headers)) {
    const res = negotiatedErrorResponse(
      {
        error: errorTitle,
        message,
        status,
        instance: requestPathname(req),
        requestId: reqId,
        forceProblemJson: true,
      },
      req,
    )

    for (const [k, v] of Object.entries(BASELINE_ERROR_SECURITY_HEADERS)) {
      if (!res.headers.has(k))
        res.headers.set(k, v)
    }

    return res
  }

  if (!isApiRequest(req)) {
    const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${status} ${escapeErrorHtml(errorTitle)}</title></head><body><main><h1>${status} ${escapeErrorHtml(errorTitle)}</h1><p>${escapeErrorHtml(message)}</p></main></body></html>`
    return new Response(html, {
      status,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        ...BASELINE_ERROR_SECURITY_HEADERS,
      },
    })
  }

  return Response.json(
    errorBody({ error: errorTitle, message, status }),
    {
      status,
      headers: { ...BASELINE_ERROR_SECURITY_HEADERS },
    },
  )
}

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

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_TRANSFORM_DEPTH = 32

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object')
    return false

  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function transformObjectStrings(
  value: unknown,
  except: Set<string>,
  transform: (s: string) => unknown,
  keyPath = '',
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === 'string') {
    return except.has(keyPath) ? value : transform(value)
  }

  if (depth >= MAX_TRANSFORM_DEPTH)
    return value

  if (Array.isArray(value)) {
    if (seen.has(value))
      return value

    seen.add(value)
    return value.map(item => transformObjectStrings(item, except, transform, keyPath, depth + 1, seen))
  }

  if (isPlainObject(value)) {
    if (seen.has(value))
      return value

    seen.add(value)
    const out: Record<string, unknown> = Object.getPrototypeOf(value) === null ? Object.create(null) : {}

    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(k))
        continue

      const fullPath = keyPath ? `${keyPath}.${k}` : k

      if (except.has(k) || except.has(fullPath)) {
        out[k] = v
      }
      else {
        out[k] = transformObjectStrings(v, except, transform, fullPath, depth + 1, seen)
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

function ipv6ToBigInt(ip: string): bigint | null {
  const clean = ip.replace(/^\[|\]$/g, '').split('%')[0]!.toLowerCase()
  if (!clean.includes(':'))
    return null

  const halves = clean.split('::')
  if (halves.length > 2)
    return null

  const parsePart = (part: string): number[] | null => {
    if (!part)
      return []

    const tokens = part.split(':')
    const out: number[] = []

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!

      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null

        const v4 = ipv4ToInt(tok)
        if (v4 === null) return null

        out.push((v4 >>> 16) & 0xFFFF, v4 & 0xFFFF)
      }
      else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null

        out.push(Number.parseInt(tok, 16))
      }
    }

    return out
  }

  const left = parsePart(halves[0]!)
  if (left === null) return null

  const right = halves.length === 2 ? parsePart(halves[1]!) : []
  if (right === null) return null
  if (halves.length === 1 && left.length !== 8) return null
  if (halves.length === 2 && left.length + right.length >= 8) return null

  const zeros = halves.length === 2 ? 8 - left.length - right.length : 0
  const groups = [...left, ...Array<number>(zeros).fill(0), ...right]
  let acc = 0n
  for (const g of groups)
    acc = (acc << 16n) | BigInt(g)
  return acc
}

type CompiledProxyRule =
  | { kind: 'wildcard' }
  | { kind: 'exact', value: string }
  | { kind: 'cidr4', net: number, mask: number, zeroPrefix: boolean }
  | { kind: 'cidr6', net: bigint, shift: bigint, zeroPrefix: boolean }

function compileProxyRule(rule: string): CompiledProxyRule | null {
  const normRule = normalizeIp(rule)
  if (!normRule)
    return null
  if (normRule === '*' || normRule === '**')
    return { kind: 'wildcard' }

  const slashIdx = normRule.indexOf('/')

  if (slashIdx !== -1) {
    const netStr = normRule.slice(0, slashIdx)
    const prefixLen = Number(normRule.slice(slashIdx + 1))
    const netInt = ipv4ToInt(netStr)

    if (netInt !== null && Number.isInteger(prefixLen) && prefixLen >= 0 && prefixLen <= 32) {
      if (prefixLen === 0)
        return { kind: 'cidr4', net: 0, mask: 0, zeroPrefix: true }

      const mask = (~0 << (32 - prefixLen)) >>> 0
      return { kind: 'cidr4', net: (netInt & mask) >>> 0, mask, zeroPrefix: false }
    }

    const net6 = ipv6ToBigInt(netStr)

    if (net6 !== null && Number.isInteger(prefixLen) && prefixLen >= 0 && prefixLen <= 128) {
      if (prefixLen === 0)
        return { kind: 'cidr6', net: 0n, shift: 128n, zeroPrefix: true }

      const shift = BigInt(128 - prefixLen)
      return { kind: 'cidr6', net: net6 >> shift, shift, zeroPrefix: false }
    }

    return null
  }

  return { kind: 'exact', value: normRule }
}

function isValidIpAddress(ip: string): boolean {
  return ipv4ToInt(ip) !== null || ipv6ToBigInt(ip) !== null
}

function matchesCompiledRule(normIp: string, ip4: number | null, ip6: bigint | null, rule: CompiledProxyRule): boolean {
  switch (rule.kind) {
    case 'wildcard':
      return true
    case 'exact':
      return normIp === rule.value
    case 'cidr4':
      if (ip4 === null) return false

      return rule.zeroPrefix || (((ip4 & rule.mask) >>> 0) === rule.net)
    case 'cidr6':
      if (ip6 === null) return false

      return rule.zeroPrefix || ((ip6 >> rule.shift) === rule.net)
  }
}

function matchesCompiledRules(ip: string | undefined, compiled: CompiledProxyRule[], trustAll: boolean): boolean {
  if (trustAll)
    return true
  if (!ip)
    return false

  const normIp = normalizeIp(ip)
  const ip4 = ipv4ToInt(normIp)
  const ip6 = ip4 === null ? ipv6ToBigInt(normIp) : null

  for (let i = 0; i < compiled.length; i++) {
    if (matchesCompiledRule(normIp, ip4, ip6, compiled[i]!))
      return true
  }

  return false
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
  const compiledRules = rules.map(compileProxyRule).filter((r): r is CompiledProxyRule => r !== null)
  const trustAll = compiledRules.some(r => r.kind === 'wildcard')
  const allowed = new Set<ForwardedHeaderKind>(options.headers ?? ['for', 'proto', 'host', 'port'])

  return async (req: EnhancedRequest, next: NextFunction): Promise<Response | null> => {
    const peerIp = readPeerAddress(req)
    const trusted = matchesCompiledRules(peerIp, compiledRules, trustAll)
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
        const hops = xff.split(',').map(s => normalizeIp(s)).filter(s => s.length > 0 && isValidIpAddress(s))
        // Walk right-to-left skipping trusted proxy hops so a spoofed leftmost entry cannot forge client IP
        let clientIp = hops[0]

        if (!trustAll) {
          for (let i = hops.length - 1; i >= 0; i--) {
            if (!matchesCompiledRules(hops[i], compiledRules, false)) {
              clientIp = hops[i]
              break
            }
          }
        }

        if (clientIp) {
          rec._trustedClientIp = clientIp
          rec.ip = clientIp
        }
        else if (peerIp) {
          rec._trustedClientIp = normalizeIp(peerIp)
        }
      }
      else if (peerIp) {
        rec._trustedClientIp = normalizeIp(peerIp)
      }
    }

    if (allowed.has('proto')) {
      const proto = req.headers.get('x-forwarded-proto')?.split(',').at(-1)?.trim().toLowerCase()

      if (proto === 'http' || proto === 'https') {
        rec._forwardedProto = proto
      }
    }

    if (allowed.has('host')) {
      const host = req.headers.get('x-forwarded-host')?.split(',').at(-1)?.trim()

      if (host && !/[\r\n\s]/.test(host)) {
        rec._forwardedHost = host
      }
    }

    if (allowed.has('port')) {
      const port = req.headers.get('x-forwarded-port')?.split(',').at(-1)?.trim()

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
      return negotiatedMiddlewareError(req, 400, 'Bad Request', 'Untrusted Host header')
    }

    return await next()
  }
}

/**
 * RFC 9110 §13.1.1: `If-Match` MUST use strong comparison — weak ETags (`W/...`)
 * never match, except against `*` when a current representation exists.
 */
function ifMatchMatches(header: string | null, etag: string | null): boolean {
  if (!header) return true
  if (!etag) return false

  const target = etag.trim()
  const isTargetWeak = target.startsWith('W/')
  return header.split(',').some((rawTag) => {
    const tag = rawTag.trim()
    if (tag === '*') return true
    if (isTargetWeak || tag.startsWith('W/')) return false

    return tag === target
  })
}

export interface SetCacheHeadersOptions {
  /**
   * Optional pre-handler state resolver for mutating requests (`PUT`/`PATCH`/`DELETE`),
   * evaluated BEFORE `next()` so `If-Match` / `If-Unmodified-Since` / `If-None-Match`
   * reject stale writes with `412 Precondition Failed` without committing mutations.
   */
  resolvePreconditionState?: (req: EnhancedRequest) => Promise<{ etag?: string | null, lastModified?: string | Date | null } | null> | { etag?: string | null, lastModified?: string | Date | null } | null
}

/**
 * Apply HTTP caching headers (`Cache-Control`, `ETag`, `CDN-Cache-Control`, `Vary`)
 * and evaluate conditional request preconditions:
 * - `If-None-Match` / `If-Modified-Since` -> `304 Not Modified`
 * - `If-Match` / `If-Unmodified-Since` -> `412 Precondition Failed`
 */
export function createSetCacheHeadersMiddleware(policy: CachePolicy, options: SetCacheHeadersOptions = {}): BunMiddlewareHandler {
  validateCachePolicy(policy)

  return async (req: EnhancedRequest, next: NextFunction): Promise<Response | null> => {
    const method = req.method.toUpperCase()
    const isSafeRead = method === 'GET' || method === 'HEAD'

    if (options.resolvePreconditionState) {
      const ifMatch = req.headers.get('if-match')
      const ifUnmodifiedSince = req.headers.get('if-unmodified-since')
      const ifNoneMatch = !isSafeRead ? req.headers.get('if-none-match') : null

      if (ifMatch || ifUnmodifiedSince || ifNoneMatch) {
        const state = await options.resolvePreconditionState(req)
        const currentEtag = state?.etag ?? null
        const currentLm = state?.lastModified instanceof Date
          ? state.lastModified.toUTCString()
          : (state?.lastModified ?? null)
        if (ifMatch && !ifMatchMatches(ifMatch, currentEtag))
          return new Response(null, { status: 412 })

        if (ifUnmodifiedSince && !ifMatch && currentLm) {
          const iusMs = Date.parse(ifUnmodifiedSince)
          const lmMs = Date.parse(currentLm)
          if (Number.isFinite(iusMs) && Number.isFinite(lmMs) && lmMs > iusMs)
            return new Response(null, { status: 412 })
        }

        if (ifNoneMatch && currentEtag && ifNoneMatchMatches(ifNoneMatch, currentEtag))
          return new Response(null, { status: 412 })
      }
    }

    const rawResponse = await next()
    if (!rawResponse)
      return rawResponse

    const response = await applyCachePolicy(req as unknown as Request, rawResponse, policy)

    // Evaluate `If-Modified-Since` -> 304 when `If-None-Match` was not present
    const lastModified = response.headers.get('last-modified')

    if (
      response.status === 200
      && isSafeRead
      && !req.headers.get('if-none-match')
      && lastModified
    ) {
      const ims = req.headers.get('if-modified-since')

      if (ims) {
        const imsMs = Date.parse(ims)
        const lmMs = Date.parse(lastModified)

        if (Number.isFinite(imsMs) && Number.isFinite(lmMs) && lmMs <= imsMs) {
          response.body?.cancel().catch(() => {})
          const headers = new Headers(response.headers)
          headers.delete('content-length')
          headers.delete('content-type')
          headers.delete('content-encoding')
          headers.delete('set-cookie')
          return new Response(null, { status: 304, headers })
        }
      }
    }

    // Evaluate post-handler preconditions only when not already checked pre-handler.
    if (!options.resolvePreconditionState) {
      const ifMatch = req.headers.get('if-match')

      if (ifMatch && isSafeRead) {
        const etag = response.headers.get('etag')

        if (!ifMatchMatches(ifMatch, etag)) {
          response.body?.cancel().catch(() => {})
          return new Response(null, { status: 412 })
        }
      }

      const ifUnmodifiedSince = req.headers.get('if-unmodified-since')

      if (ifUnmodifiedSince && !ifMatch && isSafeRead && lastModified) {
        const iusMs = Date.parse(ifUnmodifiedSince)
        const lmMs = Date.parse(lastModified)

        if (Number.isFinite(iusMs) && Number.isFinite(lmMs) && lmMs > iusMs) {
          response.body?.cancel().catch(() => {})
          return new Response(null, { status: 412 })
        }
      }

      // Preserve existing non-GET `If-None-Match` handling when no pre-handler resolver was supplied.
      const ifNoneMatch = req.headers.get('if-none-match')

      if (ifNoneMatch && !isSafeRead) {
        const etag = response.headers.get('etag')
        if (etag && ifNoneMatchMatches(ifNoneMatch, etag)) {
          return new Response(null, { status: 412 })
        }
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
  /**
   * Optional atomic claim (`SET NX EX`): stores `record` and returns `true` only if `key`
   * does not exist or is expired; returns `false` if another request already claimed it.
   */
  setIfAbsent?: (key: string, record: IdempotencyRecord, ttlSeconds: number) => boolean | Promise<boolean>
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

  setIfAbsent(key: string, record: IdempotencyRecord): boolean {
    if (this.get(key) !== undefined)
      return false

    this.set(key, record)
    return true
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
  /**
   * Maximum response body bytes to cache for replay (default: 1 MiB).
   * Larger responses are returned directly without caching to prevent OOM.
   */
  maxBodyBytes?: number
  /**
   * Custom caller-identity scoping function so keys are isolated per user/tenant.
   * Defaults to authenticated user ID, else hashed Authorization/Cookie credential, else `'anon'`.
   */
  scopeKey?: (req: EnhancedRequest) => string | undefined | Promise<string | undefined>
}

const DEFAULT_IDEMPOTENCY_MAX_BODY_BYTES = 1024 * 1024

function defaultIdempotencyScope(req: EnhancedRequest): string {
  const user = (req as unknown as { _authenticatedUser?: { id?: string | number } })._authenticatedUser
  if (user?.id !== undefined && user.id !== null)
    return `user:${String(user.id)}`

  const auth = req.headers.get('authorization')?.trim()
  if (auth)
    return `auth:${new Bun.CryptoHasher('sha256').update(auth).digest('hex').slice(0, 24)}`

  const cookie = req.headers.get('cookie')?.trim()
  if (cookie)
    return `cookie:${new Bun.CryptoHasher('sha256').update(cookie).digest('hex').slice(0, 24)}`

  const rec = req as unknown as { _trustedClientIp?: string, ip?: string }
  const clientIp = rec._trustedClientIp ?? rec.ip ?? 'unknown'
  return `anon:${new Bun.CryptoHasher('sha256').update(String(clientIp)).digest('hex').slice(0, 16)}`
}

async function readStreamCapped(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ exceeded: false, bytes: Uint8Array } | { exceeded: true, stream: ReadableStream<Uint8Array> }> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()

      if (done) {
        reader.releaseLock()
        const merged = new Uint8Array(total)
        let offset = 0

        for (const chunk of chunks) {
          merged.set(chunk, offset)
          offset += chunk.byteLength
        }

        return { exceeded: false, bytes: merged }
      }

      if (!value || value.byteLength === 0)
        continue

      chunks.push(value)
      total += value.byteLength

      if (total > maxBytes) {
        let idx = 0
        const passthrough = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (idx < chunks.length) {
              controller.enqueue(chunks[idx++]!)
              return
            }

            const next = await reader.read()

            if (next.done) {
              reader.releaseLock()
              controller.close()
            }
            else if (next.value) {
              controller.enqueue(next.value)
            }
          },
          cancel(reason) {
            return reader.cancel(reason).finally(() => {
              try { reader.releaseLock() }
              catch {}
            })
          },
        })
        return { exceeded: true, stream: passthrough }
      }
    }
  }
  catch (err) {
    try { reader.releaseLock() }
    catch {}
    throw err
  }
}

async function computeRequestFingerprint(req: EnhancedRequest, maxBodyBytes = DEFAULT_IDEMPOTENCY_MAX_BODY_BYTES): Promise<string> {
  const url = new URL(req.url)
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(`${req.method.toUpperCase()}\n${url.pathname}${url.search}\n`)

  if (typeof req._rawBody === 'string') {
    hasher.update(req._rawBody)
  }
  else if (req.jsonBody !== undefined) {
    hasher.update(JSON.stringify(req.jsonBody))
  }
  else if (req.formBody !== undefined) {
    hasher.update(JSON.stringify(req.formBody))
  }
  else if (req.body !== null) {
    const cap = Math.max(1024, maxBodyBytes)

    try {
      const cloned = req.clone()

      if (cloned.body) {
        const reader = cloned.body.getReader()
        let readBytes = 0

        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done)
              break

            if (value) {
              readBytes += value.byteLength

              if (readBytes > cap) {
                hasher.update(`:truncated:${cap}`)
                await reader.cancel().catch(() => {})
                break
              }

              hasher.update(value)
            }
          }
        }
        finally {
          reader.releaseLock()
        }
      }
    }
    catch {
      // Unreadable body fallback
    }
  }

  return hasher.digest('hex')
}

function replayOrRejectExisting(req: EnhancedRequest, existing: IdempotencyRecord, fingerprint: string, headerName: string): Response {
  if (existing.fingerprint !== fingerprint) {
    return negotiatedMiddlewareError(
      req,
      422,
      'Unprocessable Entity',
      `${headerName} was already used with a different request payload.`,
    )
  }

  if (existing.state === 'in-flight') {
    return negotiatedMiddlewareError(
      req,
      409,
      'Conflict',
      `A request with this ${headerName} is currently in progress.`,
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

/**
 * RFC draft `Idempotency-Key` middleware:
 * - Scopes keys by caller identity (user/auth/cookie) to prevent cross-user replay or probing
 * - Atomically claims in-flight keys via `setIfAbsent` (or in-process serialization fallback)
 * - Fingerprints `method + path + body` via SHA-256
 * - Rejects mismatched fingerprint on same key with `422 Unprocessable Entity`
 * - Rejects concurrent in-flight duplicate with `409 Conflict`
 * - Bounds cached response size (`maxBodyBytes`) and replays completed responses with `Idempotency-Replayed: true`
 */
export function createIdempotencyMiddleware(options: IdempotencyOptions = {}): BunMiddlewareHandler {
  const store = options.store ?? new MemoryIdempotencyStore()
  const ttlSeconds = Math.max(1, Math.floor(options.ttlSeconds ?? 86_400))
  const methods = new Set((options.methods ?? ['POST', 'PUT', 'PATCH', 'DELETE']).map(m => m.toUpperCase()))
  const headerName = options.headerName ?? 'Idempotency-Key'
  const cacheServerErrors = options.cacheServerErrors ?? false
  const maxBodyBytes = Math.max(0, Math.floor(options.maxBodyBytes ?? DEFAULT_IDEMPOTENCY_MAX_BODY_BYTES))
  const inProcessClaims = new Set<string>()

  return async (req: EnhancedRequest, next: NextFunction): Promise<Response | null> => {
    if (!methods.has(req.method.toUpperCase()))
      return await next()

    const rawKey = req.headers.get(headerName)?.trim()
    if (!rawKey)
      return await next()

    const customScope = options.scopeKey ? await options.scopeKey(req) : undefined
    const scope = customScope && customScope.length > 0 ? customScope : defaultIdempotencyScope(req)
    const scopedKey = `${scope}:${rawKey}`

    const fingerprint = await computeRequestFingerprint(req, maxBodyBytes)
    const expiresAt = Date.now() + ttlSeconds * 1000
    const inFlightRecord: IdempotencyRecord = {
      state: 'in-flight',
      fingerprint,
      expiresAt,
    }

    let claimed = false
    let addedLocalClaim = false

    try {
      if (typeof store.setIfAbsent === 'function') {
        claimed = await store.setIfAbsent(scopedKey, inFlightRecord, ttlSeconds)

        if (!claimed) {
          const existing = await store.get(scopedKey)
          if (existing)
            return replayOrRejectExisting(req, existing, fingerprint, headerName)
          // Expired between setIfAbsent and get — retry claim once.
          claimed = await store.setIfAbsent(scopedKey, inFlightRecord, ttlSeconds)

          if (!claimed) {
            const retryExisting = await store.get(scopedKey)
            if (retryExisting)
              return replayOrRejectExisting(req, retryExisting, fingerprint, headerName)

            return negotiatedMiddlewareError(
              req,
              409,
              'Conflict',
              `A request with this ${headerName} is currently in progress.`,
            )
          }
        }
      }
      else {
        if (inProcessClaims.has(scopedKey)) {
          const existing = await store.get(scopedKey)
          if (existing)
            return replayOrRejectExisting(req, existing, fingerprint, headerName)

          return negotiatedMiddlewareError(
            req,
            409,
            'Conflict',
            `A request with this ${headerName} is currently in progress.`,
          )
        }

        inProcessClaims.add(scopedKey)
        addedLocalClaim = true
        const existing = await store.get(scopedKey)
        if (existing)
          return replayOrRejectExisting(req, existing, fingerprint, headerName)

        await store.set(scopedKey, inFlightRecord, ttlSeconds)
        claimed = true
      }

      const response = await next()

      if (!response) {
        await store.delete(scopedKey)
        return response
      }

      if ((!cacheServerErrors && response.status >= 500) || response.status === 429) {
        await store.delete(scopedKey)
        return response
      }

      const contentLength = Number(response.headers.get('content-length') ?? Number.NaN)

      if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
        await store.delete(scopedKey)
        return response
      }

      const noBody = response.status === 204 || response.status === 205 || response.status === 304
      let rawBytes: Uint8Array = new Uint8Array(0)

      if (!noBody && response.body) {
        const bounded = await readStreamCapped(response.body, maxBodyBytes)

        if (bounded.exceeded) {
          await store.delete(scopedKey)
          return new Response(bounded.stream, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          })
        }

        rawBytes = bounded.bytes
      }

      const storedHeaders: Array<[string, string]> = []
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() !== 'set-cookie')
          storedHeaders.push([key, value])
      })

      await store.set(scopedKey, {
        state: 'completed',
        fingerprint,
        expiresAt: Date.now() + ttlSeconds * 1000,
        status: response.status,
        headers: storedHeaders,
        bodyBase64: rawBytes.byteLength > 0 ? Buffer.from(rawBytes).toString('base64') : '',
      }, ttlSeconds)

      return new Response(
        noBody ? null : (rawBytes as BodyInit),
        {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        },
      )
    }
    catch (err) {
      if (claimed) {
        try { await store.delete(scopedKey) }
        catch { /* ignore cleanup failure so original error surfaces */ }
      }

      throw err
    }
    finally {
      if (addedLocalClaim)
        inProcessClaims.delete(scopedKey)
    }
  }
}
