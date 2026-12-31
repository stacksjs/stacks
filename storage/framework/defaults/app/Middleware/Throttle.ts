import type { Request as StacksRequest, StacksRequestMarkers } from '@stacksjs/router'
import { config } from '@stacksjs/config'
import { HttpError } from '@stacksjs/error-handling/http-error'
import { applySecurityHeaders, clientAddress, createRateLimitMiddleware, isApiRequest, Middleware, parseBearerToken, parseThrottleString, scaledLimit, sharedRateLimitStorage } from '@stacksjs/router'
import { wantsProblemJson } from '@stacksjs/router/error-body'

// Cache for rate limiters to avoid creating new instances for each request
const limiterCache = new Map<string, ReturnType<typeof createRateLimitMiddleware>>()
const invalidPatterns = new Set<string>()
/**
 * Part of every in-process limiter's name. The router keeps limiters, and
 * their counts, in a registry keyed by name that cannot be emptied, so
 * `resetThrottle` moves on to new names instead.
 */
let generation = 0

const RATE_LIMIT_HEADERS = ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'] as const

/**
 * Whose budget a request spends.
 *
 * A signed-in request spends its user's: the Auth middleware stamps
 * `_authenticatedUser`, and Throttle runs after it (priority 2 to Auth's 1),
 * so people sharing an address - an office, a phone carrier's NAT, every test
 * user on 127.0.0.1 - do not exhaust each other. bun-router's own default
 * reads `request.user.id`, which on a Stacks request is the async `user()`
 * accessor, so it never saw a user and every request fell through to an
 * address.
 *
 * Anything else spends its client address's, as `clientAddress()` resolves
 * it: the socket peer, or - only when that peer is a trusted proxy - the
 * forwarding headers it vouches for (`CF-Connecting-IP` only when the hop
 * that delivered the request is Cloudflare). A client-written
 * `X-Forwarded-For` no longer buys a fresh budget.
 *
 * Typed on what it reads rather than on either request type, because both
 * hand it one: the middleware a Stacks request, and bun-router's limiter (as
 * its `keyGenerator`) its own `EnhancedRequest`. The two differ in `user`,
 * which bun-router declares as a user object and Stacks replaces with the
 * async `user()` accessor, so neither is assignable to the other.
 */
function throttleKey(request: ThrottleKeySource): string {
  // A named limiter's own key resolver, when it ran (see `resolveNamed`).
  const resolved = (request as unknown as Record<symbol, unknown>)[RESOLVED_KEY]
  if (typeof resolved === 'string')
    return resolved
  // An API key spends its own budget, so two keys behind one address are
  // limited independently (stacksjs/stacks#3556). The api middleware stamps it.
  const keyId = request._apiKey?.id
  if (keyId !== undefined && keyId !== null)
    return `key:${keyId}`

  const id = request._authenticatedUser?.id ?? (request as unknown as Record<symbol, unknown>)[BEARER_USER_KEY]
  if ((typeof id === 'number' && Number.isFinite(id)) || (typeof id === 'string' && id !== ''))
    return `user:${id}`

  return `ip:${clientAddress(request) ?? 'unknown'}`
}

/** What `throttleKey` reads: the markers Auth and the api middleware stamp, and the client address. */
type ThrottleKeySource = Request & Pick<StacksRequestMarkers, '_apiKey' | '_authenticatedUser'>

const RESOLVED_KEY = Symbol.for('stacks.throttle.resolvedKey')
/**
 * Whose bearer token a request without the auth middleware carries. Kept apart
 * from `_authenticatedUser`: that marker says the request passed `auth`, with
 * its two-factor and password-change gates, and a rate limit grants no such thing.
 */
const BEARER_USER_KEY = Symbol.for('stacks.throttle.bearerUser')
const FORM_REFUSAL_KEY = Symbol.for('stacks.formRefusal')

/** A limit as a named limiter answers it. `per` is a unit or a number of seconds. */
export interface ThrottleLimit {
  max: number
  per: 'second' | 'minute' | 'hour' | 'day' | number
}

/**
 * A named limiter from `config.security.rateLimiters`, referenced as
 * `throttle:<name>`. `key` decides whose budget a request spends (default: the
 * API key, then the user, then the address); `limit` decides how big it is,
 * and may be async to read the caller's plan. A limit is cached per key for
 * `cacheSeconds` (60).
 */
export interface NamedRateLimiter {
  key?: (request: StacksRequest) => string | Promise<string>
  limit: ThrottleLimit | ((request: StacksRequest) => ThrottleLimit | Promise<ThrottleLimit>)
  cacheSeconds?: number
  /**
   * Render the refusal yourself: an API with its own error format (problem
   * details, a `code` field) answers a 429 in that shape. It receives the
   * seconds until the budget refills and the rate-limit headers, which are
   * added to whatever it returns. Default: the framework's JSON refusal.
   */
  refusal?: (info: ThrottleRefusal, request: StacksRequest) => Response | Promise<Response>
}

/** What a named limiter's `refusal` is told about a request over its budget. */
export interface ThrottleRefusal {
  retryAfter: number
  limit: number
  /** The `X-RateLimit-*`, IETF `RateLimit-*` and `Retry-After` headers of the refusal. */
  headers: Record<string, string>
}

const UNIT_SECONDS = { second: 1, minute: 60, hour: 3600, day: 86400 } as const

function windowMs(per: ThrottleLimit['per']): number {
  const seconds = typeof per === 'number' ? per : UNIT_SECONDS[per]
  if (!Number.isFinite(seconds) || seconds <= 0)
    throw new Error(`[Throttle] A limit's window must be a unit or a positive number of seconds, got ${String(per)}`)

  return seconds * 1000
}

function namedLimiters(): Record<string, NamedRateLimiter> {
  return ((config.security as { rateLimiters?: Record<string, NamedRateLimiter> } | undefined)?.rateLimiters) ?? {}
}

const limitCache = new Map<string, { limit: ThrottleLimit, until: number }>()

/** Forget cached named-limiter limits (tests, or after a plan change). */
export function clearThrottleLimitCache(): void {
  limitCache.clear()
}

/**
 * Forget everything the throttle holds in this process: cached limits and
 * the in-process counters behind every budget (tests). `resetRateLimiters()`
 * from `@stacksjs/router` resets the router's own limiters and shared
 * storage; these counters live here, so a test that reuses key or user ids
 * after a database reset must clear them too, or it inherits the previous
 * owner's count for the current window.
 */
export function resetThrottle(): void {
  limitCache.clear()
  limiterCache.clear()
  invalidPatterns.clear()
  generation++
}

/** The key and limit a named limiter gives this request, the limit cached per key. */
async function resolveNamed(name: string, limiter: NamedRateLimiter, request: StacksRequest): Promise<{ key: string, limit: ThrottleLimit }> {
  const key = limiter.key ? await limiter.key(request) : throttleKey(request)
  if (typeof limiter.limit !== 'function')
    return { key, limit: limiter.limit }

  const cacheKey = `${name}\0${key}`
  const cached = limitCache.get(cacheKey)
  if (cached && cached.until > Date.now())
    return { key, limit: cached.limit }

  const limit = await limiter.limit(request)
  limitCache.set(cacheKey, { limit, until: Date.now() + (limiter.cacheSeconds ?? 60) * 1000 })
  if (limitCache.size > 10_000)
    limitCache.delete(limitCache.keys().next().value!)
  return { key, limit }
}

/**
 * The IETF `RateLimit-*` headers (draft-ietf-httpapi-ratelimit-headers) from
 * the limiter's `X-RateLimit-*` ones: the same numbers, with the reset as
 * seconds from now rather than a timestamp.
 */
function standardHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  const limit = headers.get('X-RateLimit-Limit')
  const remaining = headers.get('X-RateLimit-Remaining')
  const reset = Number(headers.get('X-RateLimit-Reset'))
  if (limit !== null)
    out['RateLimit-Limit'] = limit
  if (remaining !== null)
    out['RateLimit-Remaining'] = remaining

  if (Number.isFinite(reset) && reset > 0) {
    const resetSeconds = reset > 1e12 ? reset / 1000 : reset
    out['RateLimit-Reset'] = String(Math.max(0, Math.ceil(resetSeconds - Date.now() / 1000)))
  }

  return out
}

type SharedStorage = NonNullable<Awaited<ReturnType<typeof sharedRateLimitStorage>>>

/**
 * Count one request in the shared store and answer as the in-process limiter
 * does: a 204 carrying the `X-RateLimit-*` headers, or a 429 adding
 * `Retry-After`. `key` names the limiter, its budget and the caller, so two
 * limiters, or one limiter at two budgets, never share a counter.
 *
 * The store is `sharedRateLimitStorage()`: the configured Redis cache, with
 * this process's memory standing in while Redis is unreachable. bun-router's
 * limiter counts in this process alone, so behind several processes each one
 * granted the whole budget again.
 */
async function sharedLimit(storage: SharedStorage, key: string, max: number, window: number): Promise<Response> {
  const { count, resetTime } = await storage.increment(`throttle:${key}`, window)
  const headers: Record<string, string> = {
    'X-RateLimit-Limit': String(max),
    'X-RateLimit-Remaining': String(Math.max(0, max - count)),
    'X-RateLimit-Reset': String(Math.ceil(resetTime / 1000)),
  }
  if (count <= max)
    return new Response(null, { status: 204, headers })

  return new Response(null, { status: 429, headers: { ...headers, 'Retry-After': String(Math.max(1, Math.ceil((resetTime - Date.now()) / 1000))) } })
}

/**
 * Throttle Middleware
 *
 * Rate limits requests per authenticated user, or per client address for
 * anonymous requests (see `throttleKey`). Uses Laravel-style throttle patterns.
 *
 * Usage:
 *   .middleware('throttle:api')      // a named limiter from config.security.rateLimiters
 *   .middleware('throttle:60,1')     // 60 requests per 1 minute
 *   .middleware('throttle:100,5')    // 100 requests per 5 minutes
 *   .middleware('throttle:1000,1h')  // 1000 requests per hour
 *   .middleware('throttle:10,30s')   // 10 requests per 30 seconds
 *
 * Pattern formats:
 *   - 'maxAttempts' - e.g., '60' (60 per minute, default window)
 *   - 'maxAttempts,minutes' - e.g., '60,1' (60 per 1 minute)
 *   - 'maxAttempts,Ns' - e.g., '10,30s' (10 per 30 seconds)
 *   - 'maxAttempts,Nm' - e.g., '100,5m' (100 per 5 minutes)
 *   - 'maxAttempts,Nh' - e.g., '1000,1h' (1000 per 1 hour)
 *
 * Response (429 Too Many Requests):
 * {
 *   "success": false,
 *   "message": "Too many requests. Please try again in X seconds.",
 *   "retryAfter": X
 * }
 *
 * Headers added to all responses (successful ones via `_responseHeaders`):
 *   - X-RateLimit-Limit: Maximum requests allowed
 *   - X-RateLimit-Remaining: Remaining requests in current window
 *   - X-RateLimit-Reset: Unix timestamp when the limit resets
 *   - Retry-After: Seconds until limit resets (only on 429)
 */
async function readBearerUser(request: StacksRequest): Promise<void> {
  if (request._authenticatedUser?.id !== undefined || request._apiKey?.id !== undefined)
    return

  const token = parseBearerToken(request.headers?.get?.('authorization'))
  if (!token)
    return

  try {
    const authMod = await import('@stacksjs/auth') as {
      Auth?: { getUserFromToken?: (bearer: string) => Promise<{ id: number | string } | null | undefined> }
    }
    const user = await authMod.Auth?.getUserFromToken?.(token)
    if (user && ((typeof user.id === 'number' && Number.isFinite(user.id)) || (typeof user.id === 'string' && user.id !== '')))
      (request as unknown as Record<symbol, unknown>)[BEARER_USER_KEY] = user.id
  }
  catch {
    // Best-effort optional identity: invalid/unresolvable tokens fall back to client IP.
  }
}

export default new Middleware({
  name: 'throttle',
  // After Auth (1), so an authenticated request is keyed on its user rather
  // than on an address it may share with strangers.
  priority: 2,

  async handle(request) {
    await readBearerUser(request)
    // Get throttle params from middleware params (e.g., '60,1' from 'throttle:60,1')
    const params = request._middlewareParams?.throttle || '60,1'

    // `throttle:<name>`: a named limiter, whose key and limit are resolved per
    // request. One limiter instance per resolved limit, so a key on a bigger
    // plan gets a bigger budget without any code change.
    const named = /^[a-z_][\w-]*$/i.test(params) ? namedLimiters()[params] : undefined
    let cacheName = params
    // `config.security.rateLimit.scale` multiplies every application limit.
    let budget: { max: number, window: number }

    if (named) {
      const { key, limit } = await resolveNamed(params, named, request)
      ;(request as unknown as Record<symbol, unknown>)[RESOLVED_KEY] = `${params}:${key}`
      budget = { max: scaledLimit(Math.floor(limit.max)), window: windowMs(limit.per) }
      cacheName = `${params}:${budget.max}:${budget.window}`
    }
    else {
      // Scope inline `throttle:N,W` buckets to the matched route pattern so
      // unrelated endpoints that happen to share the same literal limit string
      // (e.g. `throttle:30,1` or `throttle:12,1h`) do not starve each other.
      const routeScope = (request as { _routePattern?: string })._routePattern
      if (routeScope)
        cacheName = `${params}@${routeScope}`

      try {
        const parsed = parseThrottleString(params as Parameters<typeof parseThrottleString>[0])
        budget = { max: scaledLimit(parsed.maxAttempts), window: parsed.windowMs }
      }
      catch (error) {
        if (!invalidPatterns.has(params)) {
          invalidPatterns.add(params)
          console.error(`[Throttle] Invalid throttle pattern: ${params}`, error)
        }
        // Use default if pattern is invalid
        const fallback = parseThrottleString('60,1')
        budget = { max: scaledLimit(fallback.maxAttempts), window: fallback.windowMs }
      }
    }

    // With a Redis cache the budget is counted there, so it holds across
    // every process and instance; otherwise in this process.
    const shared = await sharedRateLimitStorage()
    let result: Response | null

    if (shared) {
      result = await sharedLimit(shared, `${cacheName}:${budget.max}:${budget.window}:${throttleKey(request)}`, budget.max, budget.window)
    }
    else {
      let limiter = limiterCache.get(cacheName)

      if (!limiter) {
        limiter = createRateLimitMiddleware({ maxAttempts: budget.max, windowMs: budget.window, keyGenerator: throttleKey }, generation ? `throttle:${cacheName}#${generation}` : `throttle:${cacheName}`)
        limiterCache.set(cacheName, limiter)
      }
      // The limiter stamps its X-RateLimit-* headers onto whatever `next()`
      // answers, so hand it a placeholder and read them back. Passing `null`
      // here meant a request that got through never learned its budget.
      result = await limiter(request as unknown as Parameters<typeof limiter>[0], async () => new Response(null, { status: 204 }))
    }

    // A 429 short-circuits the request
    if (result instanceof Response && result.status === 429) {
      const retryAfter = result.headers.get('Retry-After') || '60'
      const rateHeaders: Record<string, string> = {
        'X-RateLimit-Limit': result.headers.get('X-RateLimit-Limit') || '',
        'X-RateLimit-Remaining': result.headers.get('X-RateLimit-Remaining') || '0',
        'X-RateLimit-Reset': result.headers.get('X-RateLimit-Reset') || '',
        'Retry-After': retryAfter,
        'Cache-Control': 'private, no-store',
        ...standardHeaders(result.headers),
      }
      const message = `Too many requests. Please try again in ${retryAfter} seconds.`

      if (named?.refusal) {
        const own = await named.refusal({ retryAfter: Number.parseInt(retryAfter, 10), limit: Number(rateHeaders['X-RateLimit-Limit']) || 0, headers: rateHeaders }, request)

        for (const [name, value] of Object.entries(rateHeaders)) {
          if (value !== '' && !own.headers.has(name)) own.headers.set(name, value)
        }

        applySecurityHeaders(own.headers)
        throw own
      }

      // Browser HTML navigations, HTML form POSTs, and RFC 9457 Problem Details
      // callers go through the standard negotiated error/form-refusal path so
      // HTML forms redirect back with `formError` + `old` and browsers never see raw JSON.
      const rawRequest = request as unknown as Request

      if (!isApiRequest(rawRequest) || wantsProblemJson(rawRequest.headers)) {
        const refusal = Object.assign(
          new HttpError(429, message, { retryAfter: Number.parseInt(retryAfter, 10) }),
          { headers: rateHeaders },
        )
        Object.defineProperty(refusal, FORM_REFUSAL_KEY, { value: { message, status: 429 } })
        throw refusal
      }

      const headers = new Headers({
        'Content-Type': 'application/json',
        ...rateHeaders,
      })
      applySecurityHeaders(headers)

      throw new Response(JSON.stringify({
        success: false,
        message,
        retryAfter: Number.parseInt(retryAfter, 10),
      }), {
        status: 429,
        headers,
      })
    }

    // Within the limit: ask the router to put the budget on the real response.
    if (result instanceof Response) {
      const headers: Record<string, string | string[]> = { ...request._responseHeaders }

      for (const name of RATE_LIMIT_HEADERS) {
        const value = result.headers.get(name)
        if (value !== null)
          headers[name] = value
      }

      Object.assign(headers, standardHeaders(result.headers))
      request._responseHeaders = headers
    }
  },
})
