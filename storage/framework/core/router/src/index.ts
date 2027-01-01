/**
 * @stacksjs/router - Stacks Router
 *
 * A thin wrapper around bun-router that adds Stacks-specific
 * action/controller resolution for string-based route handlers.
 *
 * All routing functionality comes directly from bun-router.
 */

// Side-import the EnhancedRequest module augmentation so every consumer
// of @stacksjs/router gets the typed Stacks markers (_corsConfig,
// _requestId, _authenticatedUser, …) and Laravel-style macros (input,
// all, has, file, user, …) without `as any` casts. See
// `./request-augmentation.ts` and stacksjs/stacks#1863 T-3.
import './request-augmentation'
import { response as bunRouterResponse } from '@stacksjs/bun-router'
import type { CachePolicy } from './cache-control'
import { validateCachePolicy, withCachePolicy } from './cache-control'
import type { EarlyHint } from './early-hints'
import { createEarlyHintsResponse, withPreloadHints } from './early-hints'
import type { FileResponseOptions, SseSource, StreamHelperOptions, StreamSource } from './response-helpers'
import { back, downloadResponse, fileResponse, redirect, RedirectResponse, sse, streamDownload, streamJson, streamResponse } from './response-helpers'

export type { UploadOptions, UploadRequest } from './body'
export { readJsonBody, readTextBody, readUploadBytes, RequestBodyError } from './body'
export { createCsrfCookie, CSRF_COOKIE_NAME, csrfCookieToken, generateCsrfToken, isSecureCsrfOrigin } from './csrf'
export { parseBoundedJson, parseJsonText, quotedJsonStringBytes } from './json'
export type { JsonParseOptions } from './json'

// Re-export everything from bun-router (includes response factory)
export * from '@stacksjs/bun-router'

/**
 * bun-router's response factory, plus `response.cache(policy, value)`: answer
 * with `value` (a Response, or anything `response.json` takes) under a cache
 * policy the router applies on the way out, for a policy that depends on the
 * request. See ./cache-control (stacksjs/stacks#3566).
 *
 * @example
 * ```ts
 * return response.cache({ sMaxAge: query.length > 3 ? 300 : 60, tags: ['suggest'] }, results)
 * ```
 */
export const response: Omit<typeof bunRouterResponse, 'redirect' | 'back' | 'file' | 'download' | 'streamDownload'> & {
  cache: (policy: CachePolicy, value?: unknown) => Response
  stream: (source: StreamSource, options?: StreamHelperOptions) => Response
  streamJson: (data: Record<string, unknown> | AsyncIterable<unknown> | Iterable<unknown> | (() => AsyncIterable<unknown> | Iterable<unknown>), options?: { status?: number, headers?: HeadersInit }) => Response
  sse: (source: SseSource, options?: { status?: number, headers?: HeadersInit }) => Response
  streamDownload: (source: StreamSource, filename: string, headers?: HeadersInit) => Response
  file: (filePath: string, options?: FileResponseOptions) => Promise<Response>
  download: (filePath: string, filename?: string, options?: Omit<FileResponseOptions, 'disposition' | 'filename'>) => Promise<Response>
  redirect: (url?: string, status?: number, headers?: HeadersInit) => RedirectResponse
  back: (fallback?: string, request?: Request) => RedirectResponse
  earlyHints: (hints: EarlyHint | readonly EarlyHint[], target?: Response) => Response
} = Object.assign(Object.create(bunRouterResponse) as Omit<typeof bunRouterResponse, 'redirect' | 'back' | 'file' | 'download' | 'streamDownload'>, {
  cache(policy: CachePolicy, value?: unknown): Response {
    validateCachePolicy(policy)
    const answer = value instanceof Response ? value : (bunRouterResponse.json as (data: unknown) => Response)(value ?? null)
    return withCachePolicy(answer, policy)
  },
  stream(source: StreamSource, options?: StreamHelperOptions): Response {
    return streamResponse(source, options)
  },
  streamJson(
    data: Record<string, unknown> | AsyncIterable<unknown> | Iterable<unknown> | (() => AsyncIterable<unknown> | Iterable<unknown>),
    options?: { status?: number, headers?: HeadersInit },
  ): Response {
    return streamJson(data, options)
  },
  sse(source: SseSource, options?: { status?: number, headers?: HeadersInit }): Response {
    return sse(source, options)
  },
  streamDownload(source: StreamSource, filename: string, headers?: HeadersInit): Response {
    return streamDownload(source, filename, headers)
  },
  file(filePath: string, options?: FileResponseOptions): Promise<Response> {
    return fileResponse(filePath, options)
  },
  download(filePath: string, filename?: string, options?: Omit<FileResponseOptions, 'disposition' | 'filename'>): Promise<Response> {
    return downloadResponse(filePath, filename, options)
  },
  redirect(url = '/', status = 302, headers?: HeadersInit): RedirectResponse {
    return redirect(url, status, headers)
  },
  back(fallback = '/', req?: Request): RedirectResponse {
    return back(fallback, req)
  },
  earlyHints(hints: EarlyHint | readonly EarlyHint[], target?: Response): Response {
    if (target)
      return withPreloadHints(target, hints)

    return createEarlyHintsResponse(hints)
  },
})

// Re-export the augmentation types so userland can refer to the marker
// surface explicitly when needed.
export type { AuthenticatedUser, StacksRequestExtensions, StacksRequestMacros, StacksRequestMarkers } from './request-augmentation'

/**
 * Augmentation target: the types an application gives the request.
 *
 * `user` is the type of the signed-in user the Auth middleware stamps on
 * `request._authenticatedUser`. `@stacksjs/auth` registers the User row
 * `User.find` returns, so an app's own User model comes through. With
 * nothing registered, the user is anything with an `id`.
 *
 * Declared here, in the entry, rather than beside the markers: an
 * augmentation merges into the module it names, and an interface that is only
 * re-exported from here would get a second, unrelated declaration that the
 * markers never see (the same trap bun-router's `RouterTypeRegistry` notes).
 *
 * @example
 * ```ts
 * declare module '@stacksjs/router' {
 *   interface RequestTypeRegistry {
 *     user: UserModel
 *   }
 * }
 * ```
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface RequestTypeRegistry {}

/**
 * Augmentation target: the middleware classes under `app/Middleware/` and the
 * framework defaults behind it, by filename without extension (`'Auth'`,
 * `'EnsureEmailIsVerified'`, ...).
 *
 * Declared here, in the package entry, so `declare module '@stacksjs/router'`
 * merges directly into this interface rather than creating a disconnected
 * copy beside a named re-export.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface MiddlewareClasses {}

// Export Stacks-specific action resolver and URL helper
export { assertRouteMiddlewareResolvable,
  clearUrlDefaults, configureViewDirectories, clearCsrfModuleCache, clearMiddlewareCache, createStacksRouter, disableViewRouting, enhanceRequest, findUnresolvableRouteMiddleware, getUrlDefaults, installMiddlewareHotReload, loadMiddlewareHandlers, resetBootHooks, resetRouterIdempotencyStore, resetShutdownHooks, route, runBootHooks, runShutdownHooks, serve, serverResponse, setUrlDefaults, url, bundleRouteUrl, warnOnMultipleRouterInstances } from './stacks-router'
export type { BootHook, ControllerClass, ControllerMethodName, ControllerReference, ImageTransformRouteOptions, OhDearHealthRouteOptions, ShutdownHook, SingletonAction, SingletonRouteOptions, StacksRouterConfig, TusCompletedUpload, TusRouteOptions, UrlParamValue, UrlRouteKeyObject } from './stacks-router'

// Export request context helpers
export { cacheRequestQuery, clearCurrentRequest, getCurrentRequest, getTraceId, request, runWithRequest, setCurrentRequest, withTraceId } from './request-context'

// The claim an `Idempotency-Key` holds while its request runs
export { claimIdempotencyKey, IdempotencyClaim } from './idempotency-claim'
export type { IdempotencyClaimOptions, IdempotencyEntry, IdempotencyEntryStore } from './idempotency-claim'

// Export Middleware class for defining route middleware
export { defineMiddleware, Middleware } from './middleware'
export type { MiddlewareAliases, MiddlewareClassName, MiddlewareConfig, Request, StacksRequest } from './middleware'

// Export route loader
export type { RootMountedAppRoute } from './route-loader'
export type { DefaultRouteBundleSelection } from './route-loader'
export { appRouteRegistry, bundleMounts, DEFAULT_ROUTE_BUNDLE_FEATURES, DEFAULT_ROUTE_REGISTRY, listRootMountedAppRoutes, loadRoutes, mountedDefaultRouteBundles } from './route-loader'

// Export route registry types — owned here rather than in app/Routes.ts
// so the path doesn't depend on a 5-level relative reach across the
// framework defaults tree (stacksjs/stacks#1863, T-10).
export type { RouteDefinition, RouteRegistry } from './route-types'

// Export error handler utilities
export {
  clearTrackedQueries,
  configureN1Detection,
  createErrorResponse,
  createMiddlewareErrorResponse,
  renderRouterRefusalResponse,
  createNotFoundResponse,
  createValidationErrorResponse,
  getN1DetectionConfig,
  getQueryShapeCounts,
  NPlusOneQueryError,
  resetN1DetectionConfig,
  runWithQueryTracking,
  trackQuery,
} from './error-handler'
export type { N1DetectionConfig, N1DetectionMode, N1Violation, ResolvedN1DetectionConfig } from './error-handler'

// Export route introspection helpers
export { isUnmatchedRouteResponse, listNamedRoutes, listRedirectRoutes, listRegisteredRoutes, routeParams } from './stacks-router'
export { DASHBOARD_ADMIN_ROLES, DASHBOARD_ROUTE_GROUPS, dashboardGroupMiddleware, describeUnknownDashboardGroups, resolveDashboardAccess } from './dashboard-access'
export type { DashboardAccess, DashboardGroupMiddlewareOptions, DashboardRouteGroupPrefix } from './dashboard-access'
export type { UrlParams } from './stacks-router'

// Registering an action by import rather than by name: the seam that lets a
// route hand over the action object it already has, instead of a string that
// only a runtime `import()` can make sense of. `listRegisteredRoutes()` reports
// it, which is how the OpenAPI generator reads such a route's schema without a
// file path to import.
export { isRouterAction, provideActions, provideMiddleware, provideMiddlewareAliases, provideValidatorAliases, provideValidators, resolveActionHandler, resolveActionValidations, validateActionPayload, wrapAction } from './stacks-router'
export type { ActionPayloadValidationOptions, ActionPayloadValidationResult } from './action-validation'
export { withRouteAdmission } from './stacks-router'
export { setValidationResponse } from './stacks-router'
export { applyCachePolicy, cacheControlValue, cachePolicyOf, canonicalQueryRedirect, cdnCacheControlValue, ifNoneMatchMatches, isSharedCachePolicy, normalizeCacheQuery, validateCachePolicy, withCachePolicy } from './cache-control'
export type { CachePolicy, CacheQueryOptions } from './cache-control'
export type { ValidationResponder } from './stacks-router'
export type { RouteAdmission, WithheldRoute } from './stacks-router'
export type { ChainableRoute, RedirectRoute, RedirectStatus, RouteMonitorOption, RouterAction, RouterActionRequest, ScopedStacksRouter, StacksHandler, StacksInlineRequest, StacksMiddlewareFn, StacksRouterInstance, TypedInlineRouteHandler } from './stacks-router'

/*
 * Typed routes, bound to this application's router.
 *
 * The builder, the route-map contract and the client itself all come from
 * `@stacksjs/bun-router` (re-exported above by the star export at the top of
 * this file) - `createTypedClient`, `TypedRouter`, `RoutesOf`, `defineEndpoint`
 * and the rest are available from here without being named again. Only the
 * binding to the `route` singleton is specific to Stacks, and that is what
 * `./typed-router` adds; it deliberately shadows the star-exported name.
 */
export { createTypedRouter } from './typed-router'

// Route-model binding (stacksjs/stacks#2231): what lets `can:view,site`
// reach `SitePolicy.view(user, site)` instead of handing the policy layer a
// raw path string it can never match a policy against.
export {
  clearRouteModelBindings,
  createModelClassResolver,
  defineRouteModelBinding,
  getRouteModelColumn,
  hasRouteModelBindings,
  isSoftDeletedModel,
  parseRouteParamBindings,
  registerRouteModelColumn,
  resolveRouteModel,
  routeModelBindings,
  setRouteModelFallback,
  verifyScopedBinding,
  type BindableModelLike,
  type ParsedRouteParamBindings,
  type ResolveRouteModelOptions,
  type RouteModelContext,
  type RouteModelResolution,
  type RouteModelResolver,
} from './route-model-binding'

// Post-response deferred execution (Laravel 11/12 `defer()` parity).
export {
  DEFER_ACTIVE_PROMISES_KEY,
  DEFER_FALLBACK_KEY,
  DEFER_STORAGE_KEY,
  defer,
  DeferredCallback,
  drainDeferredCallbacks,
  flushDeferred,
  getDeferredCallbacks,
  getPendingDeferredCount,
  runDeferredCallbacks,
  runWithDeferredScope,
  trackDeferredPromise,
  withoutDefer,
  type DeferredFn,
  type DeferredScope,
} from './defer'

// Compiled route manifest caching (for `buddy route:cache` / `route:clear`).
export {
  clearRouteCache,
  defaultRouteCachePath,
  hasRouteCache,
  readRouteCache,
  ROUTE_CACHE_VERSION,
  serializeRouteManifest,
  writeRouteCache,
  type CachedRedirectEntry,
  type CachedRouteEntry,
  type RouteCacheManifest,
  type RouteCacheSerializeOptions,
} from './route-cache'

// Export JSON-vs-HTML negotiation predicate so userland can short-circuit
// the same decision the framework makes in formatResult / error-handler.
export { isApiRequest, JSON_CONTENT_TYPE } from './api-shape'

// Export action-level rate limiting helpers
export { rateLimit, rateLimitStatus, clearRateLimit, resetRateLimiters, getLimiterCacheSize, MAX_LIMITER_CACHE } from './rate-limit'
// `clientAddress` here shadows bun-router's (re-exported above) with one that
// reads `config.security.trustedProxies`.
export { CacheRateLimitStorage, cacheRedisConnection, clientAddress, fallbackStorage, rateLimitScale, resetSharedRateLimitStorage, scaledLimit, sharedRateLimitStorage, trustedProxies, useRateLimitStorage } from './security-settings'
// The password in front of a whole environment (`buddy protect`)
export { ACCESS_COOKIE, ACCESS_HEADER, ACCESS_QUERY, ACCESS_RETURN_QUERY, accessHeaders, createAccessToken, matchesAccessPath, passwordProtection, requiresPasswordProtection, resetPasswordProtection, withPasswordProtection } from './password-protection'
export type { PasswordProtection } from './password-protection'
// `registerPeerSource` here shadows bun-router's with one that also records
// the socket's port, for `peerSocket` (the web application firewall's REMOTE_PORT).
export { peerSocket, registerPeerSource } from './peer-socket'
export { onRouteMatched, ROUTE_MATCHED_CHANNEL } from './route-observer'
export type { RouteMatch } from './route-observer'

// Export path-param sanitization helper (stacksjs/stacks#1870 R-12).
// Defense-in-depth for actions that interpolate route params into
// filesystem paths; the helper enforces no-traversal / no-absolute /
// no-null-byte / length ceiling at a single chokepoint.
export { normalizeRequestPath, PathParamError, safePathParam, sanitizePathParam } from './path-sanitize'
export type { PathParamRejection, SanitizePathParamOptions } from './path-sanitize'
export { parseStrictIntegerParam, parseStrictQuery, StrictQueryError } from './query'
export type { StrictIntegerParamOptions, StrictQueryErrorCode } from './query'

// Shared dependency probes used by the public load-balancer endpoint and
// authenticated operational dashboards.
export { applyHealthConfig, cacheHealthComponent, cacheHealthProbe, checkApplicationComponents, checkApplicationHealth, checkReadiness, configuredHealthComponents, configureHealth, databaseHealthComponent, databaseHealthProbe, fileExistsHealthProbe, HealthProbeFailure, healthReport, healthReportStatusCode, livenessReport, loadHealthConfig, objectStorageHealthProbe, readyBeforeListening, queueHealthComponent, queueHealthProbe, registeredHealthProbes, registerHealthProbe, resetHealthProbes, runHealthProbes, unregisterHealthProbe } from './health'
export type { ApplicationHealthCheck, ApplicationHealthReport, ApplicationHealthResult, HealthComponent, HealthComponentReport, HealthConfig, HealthProbe, HealthProbeOptions, HealthProbeRegistrationOptions, RegisteredHealthProbe } from './health'

// Export the streaming-response helper for SSE / NDJSON / chunked
// binary returns (stacksjs/stacks#1870 R-4). Actions can return
// `stream(asyncGen, { type: 'sse' })` and the router pipes it back
// with the right Content-Type + no-cache headers.
export { stream } from './stacks-router'
export type { HealthRouteOptions, StreamOptions } from './stacks-router'

// Refuse a browser form from inside `handle()`: `{ error }` for a caller that
// asked for data, its page with the message for a browser (stacksjs/stacks#3311).
export { FORM_REFUSAL, formRefusalOf, refuse } from './refuse'
export type { FormRefusal, RefuseOptions } from './refuse'

// Signed-URL helpers — HMAC over the URL + optional expiry so single-
// use links (email verify, password reset, unsubscribe) can be handed
// out without long-lived bearer tokens. Pair `signedUrl(...)` with the
// `signed` middleware (or call `verifySignedUrl(req.url)` directly).
// See stacksjs/stacks#1870 R-7.
export { signedUrl, signUrl, temporarySignedRoute, URL, UrlHelpers, verifySignedUrl, verifySignedUrlMiddleware } from './signed-url'
export type { SignedUrlOptions, SignedUrlVerifyResult, VerifySignedUrlOptions } from './signed-url'

// Wayfinder-style strongly-typed TypeScript route helper codegen
export { generateWayfinderRoutes } from './wayfinder'
export type { WayfinderGenerationResult, WayfinderOptions, WayfinderRouteDescriptor } from './wayfinder'

// HTTP 103 Early Hints and RFC 8288 Link preload headers
export {
  createEarlyHintsResponse,
  EarlyHintsResponse,
  formatEarlyHintsLinks,
  withPreloadHints,
} from './early-hints'
export type {
  EarlyHint,
  EarlyHintAs,
  EarlyHintRel,
} from './early-hints'

// Streaming, file/download (Range + ETag + RFC 5987), fluent RedirectResponse, and safe back()
export {
  back,
  buildContentDisposition,
  downloadResponse,
  encodeRfc5987Value,
  fileResponse,
  FLASH_DATA_COOKIE,
  FLASH_ERRORS_COOKIE,
  FLASH_INPUT_COOKIE,
  INTENDED_URL_COOKIE,
  isSameOriginUrl,
  redirect,
  RedirectResponse,
  sse,
  streamDownload,
  streamJson,
  streamResponse,
} from './response-helpers'
export type {
  FileResponseOptions,
  SseEvent,
  SseSource,
  StreamChunk,
  StreamHelperOptions,
  StreamSource,
} from './response-helpers'

// Built-in HTTP middleware factories
export {
  createConvertEmptyStringsToNullMiddleware,
  createIdempotencyMiddleware,
  createSetCacheHeadersMiddleware,
  createTrimStringsMiddleware,
  createTrustHostsMiddleware,
  createTrustProxiesMiddleware,
  MemoryIdempotencyStore,
  requestPathname,
} from './http-middleware'
export type {
  ConvertEmptyStringsOptions,
  ForwardedHeaderKind,
  IdempotencyOptions,
  IdempotencyRecord,
  IdempotencyStore,
  TrimStringsOptions,
  TrustHostsOptions,
  TrustProxiesOptions,
} from './http-middleware'

// Encryption-at-rest wrapper for any bun-router SessionStore
// (stacksjs/stacks#1878 Se-4). Opt-in: wrap your existing store
// instance so session payloads are AES-GCM encrypted via APP_KEY
// before being persisted.
export { EncryptedSessionStore } from './encrypted-session-store'
export type { EncryptedSessionStoreOptions } from './encrypted-session-store'

// Session driver factory (stacksjs/stacks#1889, F-2 from #1874).
// Builds a SessionStore from the Stacks config — picks the right
// driver from `config.session.driver`, optionally wraps with
// EncryptedSessionStore. Re-exports all four bun-router store
// classes so callers can assemble custom stacks manually too.
export {
  createSessionStore,
  createStacksSessionStore,
  DatabaseSessionStore,
  FileSessionStore,
  MemorySessionStore,
  RedisSessionStore,
} from './session-factory'
export type {
  RedisClient,
  SessionConfig,
  SessionData,
  SessionStore,
  StacksSessionConfig,
} from './session-factory'

// API Versioning & RFC 9745 / RFC 8594 Deprecation
export {
  applyDeprecationHeaders,
  createApiVersionMiddleware,
  extractApiVersion,
  normalizeDeprecation,
  normalizeVersionPrefix,
  withDeprecationHeaders,
} from './versioning'
export type {
  ApiVersionMiddlewareOptions,
  ApiVersionStrategy,
  ResolvedRouteDeprecation,
  RouteDeprecationOptions,
} from './versioning'

// Per-request CSP Nonce Builder, Presets & Violation Report Handler
export {
  buildCspHeader,
  createCspReportHandler,
  CSP_NONCE_STORAGE_KEY,
  CSP_PRESETS,
  cspNonce,
  cspOptionsUseNonce,
  generateCspNonce,
  getCspNonce,
  runWithCspNonce,
  stampHtmlCspNonces,
  summarizeCspReports,
} from './csp'
export type {
  CspBuilderOptions,
  CspDirectives,
  CspPresetName,
  CspReportHandlerOptions,
  CspViolationReport,
} from './csp'

// Typed Security Headers Middleware (CSP, Permissions-Policy, COOP/CORP/COEP, HSTS, Reporting-Endpoints)
export {
  applySecurityHeaders,
  applySecurityHeadersToRecord,
  createSecurityHeadersMiddleware,
} from './security-headers'
export type {
  CoepPolicy,
  CoopPolicy,
  CorpPolicy,
  HstsOptions,
  PermissionsPolicyConfig,
  SecurityHeadersMiddlewareOptions,
} from './security-headers'

// Dual HTML/JSON form response negotiation & safe locale-preserving redirects
export {
  isSafeRelativeRedirectPath,
  localePrefixFromRequest,
  localizedLocation,
  normalizedAppUrl,
  seeOther,
  wantsHtml,
} from './form-response'
export type { FormLocaleOptions } from './form-response'

// Request correlation ID & tenant scope middleware factories
export {
  createRequestCorrelationMiddleware,
  createTenantScopeMiddleware,
  resolveSafeRequestId,
} from './tenant-scope'
export type { RequestCorrelationHandler, TenantScopeMiddlewareOptions } from './tenant-scope'
