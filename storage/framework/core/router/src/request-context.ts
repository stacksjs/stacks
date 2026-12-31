/**
 * Request Context
 *
 * Provides a way to access the current request from anywhere in the application.
 * Uses AsyncLocalStorage for proper request isolation in async contexts.
 */

import type { EnhancedRequest } from '@stacksjs/bun-router'
import type { StacksRequestMarkers } from './request-augmentation'
import type { RequestInstance } from '@stacksjs/types'
import process from 'node:process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { log } from '@stacksjs/logging/runtime'

// AsyncLocalStorage for request context.
//
// Keyed on a process-global Symbol so that if two physically distinct
// @stacksjs/router modules load in one process (the dist-only-app split of
// stacksjs/stacks#1975 / #1982), request context set by one copy is visible to
// the other — a server serving from one copy while user handlers import
// `getCurrentRequest` from another must still see the same request. In the
// normal single-copy case `??=` allocates exactly once, so this is identical
// to a plain module-local `new AsyncLocalStorage()`.
const REQUEST_STORAGE_KEY = Symbol.for('stacks.router.requestStorage')
const requestStorage = ((globalThis as Record<symbol, unknown>)[REQUEST_STORAGE_KEY] ??= new AsyncLocalStorage<EnhancedRequest>()) as AsyncLocalStorage<EnhancedRequest>

/**
 * Trace-ID propagation. A separate ALS slot from the request itself
 * because:
 *
 *   1. Background work (queued jobs, cron triggers) wants a trace ID
 *      but doesn't have a `Request` to attach one to.
 *   2. Tests can set a trace ID without instantiating a fake request.
 *   3. The trace ID outlives the request: log lines emitted *after* the
 *      response has been sent (e.g. fire-and-forget analytics calls)
 *      should still carry the same id.
 */
const TRACE_STORAGE_KEY = Symbol.for('stacks.router.traceStorage')
const traceStorage = ((globalThis as Record<symbol, unknown>)[TRACE_STORAGE_KEY] ??= new AsyncLocalStorage<string>()) as AsyncLocalStorage<string>

/**
 * Read the active trace id, or `undefined` outside any traced scope.
 *
 * Falls back to the request's `_requestId` if no explicit trace was
 * set so the helper is always useful from an HTTP handler — the router
 * sets `_requestId` per request, and that value is the implicit trace
 * for downstream calls until something more specific is configured.
 */
export function getTraceId(): string | undefined {
  const explicit = traceStorage.getStore()
  if (explicit) return explicit

  const req = requestStorage.getStore() as (EnhancedRequest & { _requestId?: string }) | undefined
  return req?._requestId
}

/**
 * Run `fn` under a fresh trace scope. Used by queue workers and cron
 * triggers to associate background work with the originating request
 * (or a synthetic id when there's no parent).
 *
 * @example
 * ```ts
 * await withTraceId(genId(), async () => {
 *   await job.handle()
 * })
 * ```
 */
export function withTraceId<T>(id: string, fn: () => T): T {
  return traceStorage.run(id, fn)
}

/**
 * Per-request query cache. The store is the same `EnhancedRequest`
 * object the rest of the framework already shares, so the cache is
 * naturally bound to a single request lifetime — no manual cleanup,
 * no leaking across requests.
 *
 * Use `cacheRequestQuery` from inside any code that has a request in
 * scope (i.e. anywhere downstream of `runWithRequest`) to dedupe
 * identical queries within the same request. The first caller fires
 * the underlying call; concurrent and subsequent callers await the
 * same Promise.
 *
 * Outside of a request — e.g. CLI scripts, queued jobs — `fetcher`
 * runs as-is, with no caching.
 */
const REQUEST_QUERY_CACHE_KEY = Symbol.for('stacks.requestQueryCache')

interface RequestQueryCache {
  map: Map<string, Promise<unknown>>
}

function getRequestCache(): RequestQueryCache | undefined {
  const req = requestStorage.getStore() as EnhancedRequest & { [k: symbol]: unknown } | undefined
  if (!req) return undefined

  let cache = req[REQUEST_QUERY_CACHE_KEY] as RequestQueryCache | undefined

  if (!cache) {
    cache = { map: new Map<string, Promise<unknown>>() }
    ;(req as Record<symbol, unknown>)[REQUEST_QUERY_CACHE_KEY] = cache
  }

  return cache
}

/**
 * Run `fetcher()` once per `key` per request. Subsequent callers within
 * the same request lifecycle await the cached Promise.
 *
 * @example
 * ```ts
 * const user = await cacheRequestQuery(`User.find:${id}`, () => User.find(id))
 * ```
 */
export function cacheRequestQuery<T>(key: string, fetcher: () => T | Promise<T>): Promise<T> {
  try {
    const cache = getRequestCache()
    const existing = cache?.map.get(key)
    // Forward the settled value to this caller without an async adoption
    // step. Keep a separate promise so each caller owns its rejection.
    if (existing) return (existing as Promise<T>).then()

    return startQuery(cache, key, fetcher)
  }
  catch (error) {
    return Promise.reject(error)
  }
}

function startQuery<T>(cache: RequestQueryCache | undefined, key: string, fetcher: () => T | Promise<T>): Promise<T> {
  if (!cache) return uncachedQuery(fetcher)

  const promise = Promise.resolve().then(() => fetcher())
  cache.map.set(key, promise)
  // Drop failures so a transient DB error doesn't poison the slot for
  // the rest of the request.
  promise.catch(() => cache.map.delete(key))
  // Like cache hits, give the caller its own rejection without the async
  // return's extra promise adoption. The eviction handler owns only the cache.
  return promise.then()
}

async function uncachedQuery<T>(fetcher: () => T | Promise<T>): Promise<T> {
  return fetcher()
}

/**
 * Set the current request context
 * Called by middleware/router when handling a request
 */
export function setCurrentRequest(req: EnhancedRequest): void {
  log.debug(`[request] ${req.method} ${new URL(req.url).pathname}`)
  // Use enterWith to set the request context for the current async scope.
  // This is useful for testing and middleware that operate outside of runWithRequest.
  requestStorage.enterWith(req)
}

/**
 * Clear the current request context.
 *
 * `setCurrentRequest` uses `AsyncLocalStorage.enterWith`, which mutates the
 * caller's async scope and never restores it. Call this in test teardown
 * (`afterEach`) whenever a test body calls `setCurrentRequest`.
 *
 * `enterWith(undefined)`, not `disable()`. The two look interchangeable and
 * are not: `enterWith` clears the value for this async scope, while `disable`
 * turns the whole storage instance off — and `requestStorage` is process-wide,
 * keyed on a `Symbol.for` so every copy of this module shares it. So one call
 * to `disable()` clears the request context for the entire process, including
 * requests already in flight and every other module holding the same storage.
 *
 * That is not theoretical. This function used to call `disable()`, and it cost
 * the router suite about seven minutes a run: `bun test` puts every file in one
 * process, so the first `afterEach` here disabled the storage for all thirty-
 * three files, and sixty-one tests in eleven unrelated files then died on the
 * hook timeout. The suite passed in any subset that excluded this one file,
 * which is what made it look like accumulation rather than a single bad call.
 */
export function clearCurrentRequest(): void {
  // `EnhancedRequest | undefined` is the honest type of the slot — the store is
  // absent outside a request — but AsyncLocalStorage<T> types it as T.
  requestStorage.enterWith(undefined as unknown as EnhancedRequest)
}

/**
 * Whether handlers run inside an ambient request scope.
 *
 * Process-wide, like `requestStorage` itself, and set from
 * `createStacksRouter({ requestContext })`. A process serving two routers with
 * different settings gets the last one, which is the same caveat
 * `warnOnMultipleRouterInstances` already exists for.
 *
 * This used to record that the three nested entries per request - this one,
 * bun-router's, and the database routing scope - measure at 0.36us on Bun
 * 1.4.1, "most of what the framework costs over a hand-written route". Bun
 * 1.4.2 does not reproduce that. Three nested `run()` calls cost 42ns over an
 * unwrapped synchronous call and 55ns across one await, and end to end the
 * `stacks-no-context` benchmark target came out on both sides of the profile
 * it ablates, every difference inside the run's spread. Do not restate the old
 * figure without re-measuring: `enterWith` is not a cheaper substitute either,
 * it is markedly slower than `run`.
 *
 * So it stays an option for the API it implies, not for the throughput. What it
 * buys is `request()` working anywhere below the handler, including across
 * awaits and inside code that was never handed the request - which is exactly
 * why the mechanism is an async context and not a variable.
 */
let ambientContextEnabled = true

/**
 * Turn the ambient request scope on or off for this process.
 *
 * Called by `createStacksRouter`. Exported because the router is not the only
 * entry point - a test harness or an embedding host that dispatches requests
 * itself needs the same switch.
 */
export function setAmbientRequestContext(enabled: boolean): void {
  ambientContextEnabled = enabled
}

/** Whether `request()` and `getCurrentRequest()` can see anything. */
export function ambientRequestContextEnabled(): boolean {
  return ambientContextEnabled
}

/**
 * Run a function with a request context
 * All code executed within the callback will have access to the request
 */
export function runWithRequest<T>(req: EnhancedRequest, fn: () => T): T {
  return ambientContextEnabled ? requestStorage.run(req, fn) : fn()
}

/** Run a synchronous dispatcher without allocating a callback closure. */
export function runWithRequestArgument<T, A>(req: EnhancedRequest, fn: (arg: A) => T, arg: A): T {
  return ambientContextEnabled ? requestStorage.run(req, fn, arg) : fn(arg)
}

/** Run a dispatcher with three arguments without allocating a callback closure. */
export function runWithRequestArguments<T, A, B, C>(
  req: EnhancedRequest,
  fn: (first: A, second: B, third: C) => T,
  first: A,
  second: B,
  third: C,
): T {
  return ambientContextEnabled ? requestStorage.run(req, fn, first, second, third) : fn(first, second, third)
}

/**
 * Get the current request from context
 */
export function getCurrentRequest(): EnhancedRequest | undefined {
  return requestStorage.getStore()
}

/**
 * Request proxy that provides access to the current request
 * (Laravel's `request()` helper, but typed).
 *
 * The proxy is statically typed as {@link RequestInstance} —
 * the canonical Stacks-side action-request surface
 * (stacksjs/stacks#1851 Phase 1). All the macros action handlers
 * reach for (`all`, `get`, `input`, `cookies`, `param`, `validate`,
 * `user`, `bearerToken`, …) resolve to their declared types instead
 * of `any`, eliminating most `(request)` casts in action code.
 *
 * Runtime is unchanged — the proxy still delegates to whichever
 * `EnhancedRequest` is in the AsyncLocalStorage slot. The type swap
 * is API-compatible: every method action code uses on `request`
 * existed on either type already, but only `RequestInstance` carries
 * the model-aware / path-aware narrowing.
 *
 * Methods worth knowing about:
 * - `bearerToken()` — Authorization header
 * - `user()` — authenticated user (async)
 * - `userToken()` — current access token (async)
 * - `tokenCan(ability)` / `tokenCant(ability)` — async ability checks
 */
/*
 * `& StacksRequestMarkers`, because that is what the proxy forwards to.
 *
 * Every real request is an `EnhancedRequest`, which extends the markers, and
 * the Auth middleware stamps `_authenticatedUser` / `_currentAccessToken` onto
 * it. This proxy hands those straight back at runtime, but it was typed as
 * `RequestInstance` alone - which declares none of them - so every reader had
 * to write `(request)._authenticatedUser` to get at a property that was
 * already there and already documented one file over.
 */
export const request: RequestInstance & StacksRequestMarkers = new Proxy(
  {} as RequestInstance & StacksRequestMarkers,
  {
    // Note: we don't annotate the trap's return type. `ProxyHandler<T>`
    // declares `get` as returning `any` and the runtime body returns
    // values bound to whichever real request is in the ALS slot —
    // letting TS infer keeps the outer proxy's `RequestInstance` typing
    // intact while staying compatible with the handler interface.
    get(_target, prop: string | symbol) {
      const currentRequest = getCurrentRequest()

      if (!currentRequest) {
        /*
         * Opted out, so there is no scope to read and never will be.
         *
         * The defaults below are for a logger or a test harness reaching in
         * early, where an empty answer is the honest one and the request will
         * arrive shortly. With the ambient scope disabled they would answer
         * every handler in the application the same way - `request.url` as
         * `''`, `request.all()` as `undefined` - which is a wrong answer
         * dressed as a working one. Fail loudly and name the switch instead.
         */
        if (!ambientContextEnabled) {
          throw new Error(
            `request.${String(prop)} needs the ambient request context, which this process disabled with `
            + `createStacksRouter({ requestContext: false }). Take the request as a handler argument, or re-enable it.`,
          )
        }

        if (process.env.NODE_ENV !== 'production') {
          console.warn(`[RequestContext] Accessing request.${String(prop)} outside of request context`)
        }
        // Safe defaults when there's no current request. Shapes
        // match RequestInstance's declared types as closely as
        // possible so type-checking callers don't get surprised when
        // a logger or test harness reaches in early.
        if (prop === 'bearerToken') {
          return (): null => null
        }

        if (prop === 'user' || prop === 'userToken') {
          return async (): Promise<undefined> => undefined
        }

        if (prop === 'tokenCan' || prop === 'tokenCant') {
          return async (): Promise<boolean> => false
        }

        if (prop === 'headers') {
          return new Headers()
        }

        if (prop === 'url') {
          return ''
        }

        if (prop === 'method') {
          return 'GET'
        }

        return undefined
      }

      // The runtime EnhancedRequest can carry arbitrary middleware-
      // injected properties beyond what RequestInstance declares
      // statically (rate-limit headers, span ids, etc.). The proxy
      // forwards those verbatim — callers that need them can widen
      // via `(request as EnhancedRequest)` for the rare cases.
      // A Proxy trap forwarding to the live request by runtime key.
      const value = (currentRequest as unknown as Record<string | symbol, unknown>)[prop]
      if (typeof value === 'function') {
        return value.bind(currentRequest)
      }

      return value
    },
  },
)
