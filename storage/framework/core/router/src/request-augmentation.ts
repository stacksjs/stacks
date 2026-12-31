/**
 * Module augmentation: extend `@stacksjs/bun-router`'s `EnhancedRequest`
 * with the marker fields and macro methods Stacks attaches at runtime.
 *
 * Without this file, every read or write of one of these properties
 * required an `as any` cast (~70 sites in `stacks-router.ts` alone)
 * because the bun-router `EnhancedRequest` type didn't know about them.
 * Casting silenced the type system but also masked real bugs: a renamed
 * marker (`_authenticatedUser` → `_authUser`) would compile clean and
 * fail silently at runtime.
 *
 * This file declares each Stacks marker once and merges them into the
 * underlying interface via TypeScript's declaration merging. After
 * importing this file (anywhere — once per process is enough), reads
 * like `req._corsConfig` and writes like `req._requestId = id`
 * type-check without casts.
 *
 * The augmentation is purely additive — bun-router's existing surface
 * (`params`, `query`, `jsonBody`, `formBody`, `RequestMacroMethods`,
 * etc.) stays as-is, just intersected with Stacks's overlay.
 *
 * stacksjs/stacks#1863 (T-3).
 */

import type { FileInfo, KnownRouteName } from '@stacksjs/bun-router'
import type { AccessToken, AuthenticatedUser as StacksAuthenticatedUser, BoundModelRegistry, Collection, RequestGateRegistry, RequestValidationRules } from '@stacksjs/types'
import type { RequestTypeRegistry } from './index'

type InferInlineRuleValue<R> =
  R extends { test: (value: infer T) => boolean } ? T
    : R extends { validate: (value: infer T) => unknown } ? T
      : unknown

type IsInlineRuleRequired<R> = R extends { readonly __isRequired: true } ? true : false

type InferInlineValidationRules<TRules extends Record<string, { rule: { validate: (value: never) => unknown } }>> = {
  -readonly [K in keyof TRules as IsInlineRuleRequired<TRules[K]['rule']> extends true ? K : never]: InferInlineRuleValue<TRules[K]['rule']>
} & {
  -readonly [K in keyof TRules as IsInlineRuleRequired<TRules[K]['rule']> extends true ? never : K]?: InferInlineRuleValue<TRules[K]['rule']>
}

/**
 * The signed-in user on a request: the type registered as
 * `RequestTypeRegistry['user']` (see `./index`), or `@stacksjs/types`'s
 * `AuthenticatedUser` (which `authenticated-user.d.ts` augments with the
 * application's own `User` model columns and traits).
 */
export type AuthenticatedUser = RequestTypeRegistry extends { user: infer TUser extends { readonly id: number | string } }
  ? TUser
  : StacksAuthenticatedUser

/**
 * Stacks-specific marker fields attached to the request by the
 * router itself and the framework's default middleware.
 *
 * Markers are deliberately prefixed with `_` so they can't collide
 * with userland keys on the request, and their lifetimes are bounded
 * by the request's lifetime — they're never persisted.
 */
export interface StacksRequestMarkers {
  /**
   * CORS configuration attached by the Cors middleware. Read by the
   * post-response wrapper in `stacks-router.ts` to apply the headers
   * to the final response. Carries the resolved policy (origin
   * allowlist, methods, etc.) so error responses don't need to re-
   * resolve config.
   */
  _corsConfig?: unknown

  /**
   * Set when the action exported `apiResponse: true` (or when the
   * route group declared it). Signals `formatResult` to skip
   * Accept-header negotiation and always emit JSON. The action-level
   * flag wins over the group-level flag.
   */
  _forceJson?: boolean

  /**
   * The enclosing `route.group({ validationResponse })` renderer, stamped by
   * the route's middleware handler. An action's own renderer wins over it.
   */
  _validationResponse?: (errors: Record<string, string[]>, request: import('./middleware').StacksRequest) => Response

  /**
   * Set when the action exported `skipCsrf: true` / `csrf: false`,
   * the route called `.skipCsrf()`, or the route's bearer-token
   * bypass applied. Read by the CSRF middleware to short-circuit
   * (the middleware is only injected when the flag is false, but
   * defensive bail keeps the contract symmetrical).
   */
  _skipCsrf?: boolean

  /**
   * Set when the action exported `compress: true` (or matching
   * route flag). The post-response Compress middleware reads this to
   * decide whether to gzip/brotli the body.
   */
  _compress?: boolean

  /**
   * Map of middleware-name → params parsed from a route's middleware
   * string. `route.middleware('abilities:read,write')` lands as
   * `{ abilities: 'read,write' }` so the resolved Middleware instance
   * can consult it via `request._middlewareParams.abilities`.
   */
  _middlewareParams?: Record<string, string>

  /**
   * AsyncLocalStorage / context wrappers registered by route-level middleware
   * (e.g. `ResolveTenant` pushing `(fn) => Tenancy.run(tenantId, fn)`) so the
   * route handler executes inside an isolated async context without mutating
   * process-global fallback state.
   */
  _contextWrappers?: Array<(<T>(fn: () => T) => T)>

  /**
   * Per-request unique ID stamped by the X-Request-ID middleware (or
   * generated server-side). Echoed back in response headers + every
   * log line for cross-system request correlation.
   */
  _requestId?: string

  /**
   * `process.hrtime.bigint()` taken at request entry. Used by the
   * post-handler `Server-Timing` builder to compute `total;dur=...`.
   */
  _startNs?: bigint

  /**
   * `performance.now()` when the router received the request. Times the
   * after-response callbacks when nothing stamped `_startNs`.
   */
  _receivedMs?: number

  /**
   * Validation rules attached by `request.validate()`, read back by the
   * error handler to shape a 422 body.
   */
  _requestValidationRules?: unknown

  /** Memoised `all()` payload, so repeated reads do not re-parse the body. */
  _allInputCache?: unknown

  /** Previous request's input, for `old()` after a redirect-back. */
  _oldInput?: unknown

  /**
   * The input `validate()` accepted, cached so a handler reading it twice does
   * not revalidate. Stamped and read by the router itself.
   */
  _validatedInput?: unknown

  /**
   * Authenticated user resolved by the Auth middleware. Stamped so
   * downstream code can read the user without re-running the
   * middleware. Its type is the application's (`AuthenticatedUser`).
   */
  _authenticatedUser?: AuthenticatedUser

  /**
   * The API key the `api` middleware verified (an `@stacksjs/auth`
   * `ApiKeyRecord`), and what it belongs to (stacksjs/stacks#3555).
   */
  _apiKey?: {
    id: number
    ownerType: string
    ownerId: string
    name: string
    kind: 'publishable' | 'secret'
    scopes: string[]
  }
  _apiKeyOwner?: { type: string, id: string }

  /**
   * The access token row matched against the bearer token by the
   * Auth middleware. Used by `request.userToken()` / `tokenCan()`.
   *
   * An `AccessToken` from `@stacksjs/types`. The Auth middleware stamps the
   * `PersonalAccessToken` that extends it, and `currentAccessToken()` in
   * `@stacksjs/auth` the plain row, so read what both carry: its `scopes`.
   */
  _currentAccessToken?: AccessToken

  /**
   * Set true once `parseRequestBody` has run on this request so the
   * middleware chain doesn't re-parse JSON / multipart bodies twice.
   */
  _bodyParsed?: boolean

  /** Content type captured with `_rawBody` for replayed `blob()` reads. */
  _rawBodyContentType?: string

  /**
   * Headers a middleware wants on the outgoing response.
   *
   * The middleware pipeline runs before the action and cannot see what it
   * returned, so a middleware with something to say *about the answer* - a rate
   * limit's remaining count, a cache verdict, a deprecation notice - had
   * nowhere to put it. Compression got a hard-coded post-action wrapper;
   * everything else had to wrap every action in the app.
   *
   * Written by a middleware, applied by the router. The router's own headers
   * (`X-Request-ID`, `Server-Timing`) win a collision, because correlation is
   * this layer's to state.
   */
  _responseHeaders?: Record<string, string | string[]>

  /**
   * Callbacks to run once the response is known.
   *
   * The other half of what a pre-action middleware pipeline cannot do: the
   * header seam covers "put this on the response", this covers "record that
   * this happened". Metrics are the obvious case - a middleware can time the
   * start of a request and has no way to learn its status or duration.
   *
   * A callback that throws is swallowed: an observation is worth less than the
   * request it observes.
   */
  _afterResponse?: Array<(outcome: { status: number, durationMs: number }) => void>

  /**
   * Models resolved by Route Model Binding for the current route's parameters
   * (e.g. `{ post: PostModel }` for `/posts/{post:slug}`).
   */
  boundModels?: Partial<BoundModelRegistry> & Record<string, unknown>

  /** Matched route name stamped at dispatch time for `request.routeIs(...)`. */
  _routeName?: string

  /** Matched route key (`METHOD /path/pattern`) stamped at dispatch time for per-route middleware scoping (e.g. Throttle). */
  _routePattern?: string

  /** Staged flash input from `request.flashInput*()` serialized onto outgoing `Set-Cookie`. */
  _pendingFlashInput?: Record<string, unknown>

  /** Trust-proxies middleware normalized peer / forwarded metadata. */
  _trustedProxy?: boolean
  _trustedClientIp?: string
  _forwardedProto?: string
  _forwardedHost?: string
  _forwardedPort?: number

  /** Resolved API version stamped by `createApiVersionMiddleware()` or `route.version()`. */
  apiVersion?: string

  /** Options stamped by `encrypt.cookies` middleware for post-response `Set-Cookie` encryption. */
  _encryptCookiesOptions?: {
    except?: string[]
    mode?: 'encrypt' | 'sign'
    key?: string
    previousKeys?: string[]
  }

  /** Options stamped by `cache.headers` middleware for post-response `Cache-Control`/`ETag`/`Last-Modified`. */
  _cacheHeadersOptions?: {
    public?: boolean
    private?: boolean
    noCache?: boolean
    noStore?: boolean
    mustRevalidate?: boolean
    immutable?: boolean
    maxAge?: number
    sMaxAge?: number
    staleWhileRevalidate?: number
    staleIfError?: number
    etag?: boolean
    strongEtag?: boolean
    lastModified?: string | Date
  }

  /** Context stamped by `idempotent` middleware for post-response caching and replay. */
  _idempotencyContext?: {
    key: string
    storageKey: string
    fingerprint: string
    ttlSeconds: number
    cacheServerErrors?: boolean
    store?: {
      get: (key: string) => unknown
      set: (key: string, record: unknown, ttlSeconds: number) => unknown
      delete: (key: string) => unknown
    }
    /** This request's hold on the key, once the router took it. */
    claim?: import('./idempotency-claim').IdempotencyClaim
  }
}

/**
 * Laravel-style request-input macros that Stacks attaches in
 * `enhanceRequest` (router/src/stacks-router.ts). These shadow some
 * of bun-router's `RequestMacroMethods` with Stacks-specific
 * implementations (more permissive `T = any` generics so action
 * callers don't have to specify the return type for every read).
 *
 * Listed here as part of the augmentation so call sites like
 * `request.input(key)` type-check without `as any`.
 */
export interface StacksRequestMacros {
  /** Read a single input value across query / body / form / params. */
  input?: <T = unknown>(key: string, defaultValue?: T) => T
  /** Alias of `input` for Laravel parity. */
  get?: <T = unknown>(key: string, defaultValue?: T) => T
  /** Read all input merged from query / body / form / params. */
  all?: () => Record<string, unknown>
  /** Read parsed JSON body fields only (never merged with route path params or query strings). */
  getJsonBody?: <T = Record<string, unknown>>() => T
  /** Read only the listed keys. */
  only?: {
    <const K extends string>(keys: readonly K[]): Partial<Record<K, unknown>>
    <T extends Record<string, unknown>>(keys: readonly string[]): T
  }
  /** Read everything except the listed keys. */
  except?: <T extends Record<string, unknown> = Record<string, unknown>>(keys: readonly string[]) => T
  /** Whether all of the given key(s) are present. */
  has?: (key: string | string[]) => boolean
  /** Whether any of the given keys are present. */
  hasAny?: (keys: string[]) => boolean
  /** Inverse of `has`. */
  missing?: (key: string | string[]) => boolean
  /** Whether the key is present AND its value is non-empty. */
  filled?: (key: string | string[]) => boolean
  /** Merge additional values into the request input. */
  merge?: (data: Record<string, unknown>) => void
  /** Merge additional values only for keys that are currently missing. */
  mergeIfMissing?: (data: Record<string, unknown>) => void
  /** Get every merged input key. */
  keys?: () => string[]
  /** Whether the key(s) are empty / not filled (inverse of `filled`). */
  isNotFilled?: (key: string | string[]) => boolean
  /** Whether at least one of the listed keys is filled. */
  anyFilled?: (keys: string[]) => boolean
  /** Run a callback when an input key is missing. */
  whenMissing?: (key: string, callback: () => void, defaultCallback?: (value: unknown) => void) => void
  /** Whether the client expects a JSON response (`(ajax && !pjax) || wantsJson`). */
  expectsJson?: () => boolean
  /** Whether the client explicitly prefers JSON in its `Accept` header. */
  wantsJson?: () => boolean
  /** Whether the request's `Accept` header accepts any of the supplied content types. */
  accepts?: (contentTypes: string | string[]) => boolean
  /** Whether the request was issued via XMLHttpRequest (`X-Requested-With: XMLHttpRequest`). */
  ajax?: () => boolean
  /** Match the request pathname against one or more wildcard patterns (e.g. `'admin/*'`). */
  is?: (...patterns: string[]) => boolean
  /** Match the current route's name against one or more registered route names or wildcard patterns (e.g. `'posts.*'`). */
  routeIs?: (...patterns: Array<KnownRouteName | `${string}*`>) => boolean
  /** Current full URL with additional/updated query parameters merged in. */
  fullUrlWithQuery?: (query: Record<string, unknown>) => string
  /** Current full URL with the specified query parameter(s) removed. */
  fullUrlWithoutQuery?: (keys: string | string[]) => string
  /** Verify whether this request carries a valid HMAC URL signature. */
  hasValidSignature?: (options?: { absolute?: boolean }) => boolean

  /** Coerce input to integer. */
  integer?: (key: string, defaultValue?: number) => number
  /** Coerce input to float. */
  float?: (key: string, defaultValue?: number) => number
  /** Coerce input to boolean. */
  boolean?: (key: string, defaultValue?: boolean) => boolean
  /** Coerce input to string. */
  string?: (key: string, defaultValue?: string) => string
  /** Coerce input to array. */
  array?: <T = unknown>(key: string) => T[]
  /** Parse a date input, returning null when it is absent or invalid. */
  date?: (key: string, format?: string) => Date | null
  /** Match input to a value or key from an enum-like object. */
  enum?: <T extends Record<string, string | number>>(key: string, enumType: T) => T[keyof T] | null
  /** Wrap scalar or array input in the native Stacks collection. */
  collect?: <T = unknown>(key: string) => Collection<T>
  /** Run a callback when an input key exists. */
  whenHas?: <T>(key: string, callback: (value: T) => void, defaultCallback?: () => void) => void
  /** Run a callback when an input value is not empty. */
  whenFilled?: <T>(key: string, callback: (value: T) => void, defaultCallback?: () => void) => void
  /** Compare an input value without coercion. */
  isValue?: (key: string, value: unknown) => boolean
  /**
   * Validate the request against `rules`, or against the rules the route
   * attached if none are given.
   *
   * The macro has always existed on the request - `stacks-router.ts` defines
   * it beside `isValue` above - but was never declared here, so every caller
   * had to reach it through a cast. `Controller.validate` did, which is how it
   * came to call it with the wrong arity and a local `type Request = any`
   * standing in for the request.
   */
  validate?: {
    <const TRules extends Record<string, { rule: { validate: (value: never) => unknown } }>>(
      _rules: TRules,
      _messages?: Record<string, string>,
    ): Promise<InferInlineValidationRules<TRules>>
    (_rules?: RequestValidationRules | Record<string, unknown>, _messages?: Record<string, string>): Promise<unknown>
  }

  /** Get a single uploaded file by field name. */
  file?: (key: string) => FileInfo | null
  /** Get all uploaded files for a field name. */
  getFiles?: (key: string) => FileInfo[]
  /** Whether the field has at least one uploaded file. */
  hasFile?: (key: string) => boolean
  /** Snapshot of all uploaded files keyed by field name. */
  allFiles?: () => Record<string, FileInfo | FileInfo[]>

  /**
   * The authenticated user (resolved lazily — falls back to the
   * cached `_authenticatedUser` marker when available).
   */
  user?: () => Promise<AuthenticatedUser | undefined>
  /** The active access-token row matching the bearer. */
  userToken?: () => Promise<AccessToken | undefined>
  /** Whether the active token grants `ability`. */
  tokenCan?: (ability: string) => Promise<boolean>
  /** Inverse of `tokenCan`. */
  tokenCant?: (ability: string) => Promise<boolean>

  /**
   * Gate / Policy macros (stacksjs/stacks#1874 F-9). Resolve the
   * authenticated user from the request, then delegate to
   * `@stacksjs/auth`'s Gate / Policy resolver. Mirrors Laravel's
   * `$request->user()->can(...)` / `$this->authorize(...)` shape but
   * skips the extra `user()` hop.
   *
   * @example
   * ```ts
   * // Boolean check — handler stays in control of the response.
   * if (await req.cannot('update', post)) {
   *   return Response.json({ error: 'forbidden' }, { status: 403 })
   * }
   *
   * // Throw-on-deny — bubbles a 403 via AuthorizationException.
   * await req.authorize('update', post)
   * post.title = body.title
   * ```
   */
  can?: {
    <K extends keyof RequestGateRegistry & string>(ability: K, ...args: RequestGateRegistry[K]): Promise<boolean>
    // eslint-disable-next-line ts/ban-types -- policy abilities remain open while declared gates are checked strictly
    (ability: string & {}, ...args: unknown[]): Promise<boolean>
  }
  /** Inverse of `can`. */
  cannot?: {
    <K extends keyof RequestGateRegistry & string>(ability: K, ...args: RequestGateRegistry[K]): Promise<boolean>
    // eslint-disable-next-line ts/ban-types -- policy abilities remain open while declared gates are checked strictly
    (ability: string & {}, ...args: unknown[]): Promise<boolean>
  }
  /**
   * Throws `AuthorizationException` (status 403) if the user cannot
   * perform the ability. Equivalent to Laravel's `$this->authorize(...)`.
   */
  authorize?: {
    <K extends keyof RequestGateRegistry & string>(ability: K, ...args: RequestGateRegistry[K]): Promise<void>
    // eslint-disable-next-line ts/ban-types -- policy abilities remain open while declared gates are checked strictly
    (ability: string & {}, ...args: unknown[]): Promise<void>
  }

  /**
   * Retrieve a route-model-bound instance by parameter name. Automatically
   * resolves registered model names from `BoundModelRegistry` (e.g.
   * `req.getModel('post')` -> `PostRecord | undefined`) while still allowing
   * an explicit type override (`req.getModel<CustomPost>('post')`).
   */
  getModel?: {
    <K extends keyof BoundModelRegistry & string>(name: K): BoundModelRegistry[K] | undefined
    <T = unknown>(name: string): T | undefined
  }
}

/**
 * Union of Stacks markers + macros — useful as a single type alias for
 * places that previously cast to `any`.
 */
export type StacksRequestExtensions = StacksRequestMarkers & StacksRequestMacros

/**
 * The complete set of Stacks runtime request macros that `enhanceRequest()`
 * unconditionally attaches onto every dispatched request via
 * `stacksRequestPrototype`. Intersected onto inline route handlers so callers
 * can write `route.get('/search', async (request) => { ... })` with zero type
 * annotations and zero `?.` guards.
 */
export type RequiredStacksRequestMacros = {
  [K in keyof StacksRequestMacros]-?: NonNullable<StacksRequestMacros[K]>
}

declare module '@stacksjs/bun-router' {
  // eslint-disable-next-line ts/no-empty-object-type
  interface EnhancedRequest extends StacksRequestMarkers {
    get?: StacksRequestMacros['get']
    getJsonBody?: StacksRequestMacros['getJsonBody']
    merge?: StacksRequestMacros['merge']
    keys?: StacksRequestMacros['keys']
    string?: StacksRequestMacros['string']
    integer?: StacksRequestMacros['integer']
    float?: StacksRequestMacros['float']
    boolean?: StacksRequestMacros['boolean']
    array?: StacksRequestMacros['array']
    date?: StacksRequestMacros['date']
    enum?: StacksRequestMacros['enum']
    collect?: StacksRequestMacros['collect']
    whenHas?: StacksRequestMacros['whenHas']
    whenFilled?: StacksRequestMacros['whenFilled']
    isValue?: StacksRequestMacros['isValue']
    getFiles?: StacksRequestMacros['getFiles']
    allFiles?: StacksRequestMacros['allFiles']
    userToken?: StacksRequestMacros['userToken']
    tokenCan?: StacksRequestMacros['tokenCan']
    tokenCant?: StacksRequestMacros['tokenCant']
    can?: StacksRequestMacros['can']
    cannot?: StacksRequestMacros['cannot']
    authorize?: StacksRequestMacros['authorize']
    validate?: StacksRequestMacros['validate']
    getModel?: StacksRequestMacros['getModel']
    mergeIfMissing?: StacksRequestMacros['mergeIfMissing']
    whenMissing?: StacksRequestMacros['whenMissing']
    isNotFilled?: StacksRequestMacros['isNotFilled']
    anyFilled?: StacksRequestMacros['anyFilled']
    expectsJson?: StacksRequestMacros['expectsJson']
    wantsJson?: StacksRequestMacros['wantsJson']
    accepts?: StacksRequestMacros['accepts']
    ajax?: StacksRequestMacros['ajax']
    is?: StacksRequestMacros['is']
    routeIs?: StacksRequestMacros['routeIs']
    fullUrlWithQuery?: StacksRequestMacros['fullUrlWithQuery']
    fullUrlWithoutQuery?: StacksRequestMacros['fullUrlWithoutQuery']
    hasValidSignature?: StacksRequestMacros['hasValidSignature']
  }
}
