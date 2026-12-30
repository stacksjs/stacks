# Typed Routes, Enhanced Request, Default Bundles, and Server Hooks

Deep reference for `stacks-router`. Load when using `createTypedRouter()`/`createTypedClient()`, `EnhancedRequest` input/file helpers, default API route families/health probes, `route.booting`/`route.stopping` hooks, or `parseBody(false)` protocol-owned request bodies.

## Table of Contents

- [Typed routes (zero generation)](#typed-routes-zero-generation)
- [Enhanced Request (Laravel-style)](#enhanced-request-laravel-style)
- [Response helpers and error responses](#response-helpers-and-error-responses)
- [Default API route families and health probes](#default-api-route-families-and-health-probes)
- [Server integration, boot/shutdown hooks, and protocol-owned bodies](#server-integration-bootshutdown-hooks-and-protocol-owned-bodies)

## Typed routes (zero generation)

`createTypedRouter()` registers on the same router while preserving full request/response inference with no CLI generation step:

```typescript
import IndexAction from '../app/Actions/Project/IndexAction'
import StoreAction from '../app/Actions/Project/StoreAction'
import { createTypedClient, createTypedRouter } from '@stacksjs/router'

export const api = createTypedRouter()
  .get('/v1/projects', IndexAction)
  .post('/v1/projects', StoreAction, { middleware: 'auth', rateLimit: { max: 10 } })

export type AppRoutes = typeof api
const client = createTypedClient<AppRoutes>({ baseUrl })
const projects = await client.get('/v1/projects')
```

- Uses the same `wrapAction` runtime pipeline (`validations`, `authorize`, `before`, `formatResult`, OpenAPI via `listRegisteredRoutes()`).
- Options pass as the 3rd argument (chaining would drop the accumulated type); `.group()` is not used. Actions returning a raw `Response` infer `unknown`. See `stacks-api`.

## Enhanced Request (Laravel-style)

- **Input:** `req.get(key, def?)`, `req.input(key, def?)`, `req.all()`, `req.only(keys)`, `req.except(keys)`, `req.has(k)`, `req.hasAny(keys)`, `req.filled(k)`, `req.missing(k)`, `req.query`.
- **Typed getters:** `req.string(k, '')`, `req.integer(k, 1)`, `req.float(k, 0)`, `req.boolean(k, false)`, `req.array(k)`.
- **Bounded uploads** use `readUploadBytes(request, { maxBytes, fileFields: ['avatar', 'file'] })` from `@stacksjs/router/body`. Leave multipart parsing on. A missing upload returns null. The first matching file is checked before copying and returned with the last text value per field. Raw binary bodies stream under the same limit unless `allowRaw: false`. Overflows raise `RequestBodyError` with status 413.
- **Private CSP logs** can use `summarizeCspReports(parsed)` from `@stacksjs/router` for just the directive and blocked origin. For a custom endpoint, pair `.parseBody(false)` with `readTextBody` to limit the bytes before parsing legacy or Reporting API JSON.
- **Files:** `req.file('avatar')` (`UploadedFile | null`), `req.getFiles('images')`, `req.hasFile('avatar')`, `req.allFiles()`.
- **Auth:** `await req.user()`, `await req.userToken()`, `await req.tokenCan('ability')`, `await req.tokenCant('ability')`.
- **Context & query tracking:** `getCurrentRequest()`, `setCurrentRequest()`, `runWithRequest(req, fn)`, `request` proxy, `trackQuery()`, `clearTrackedQueries()`, `clearMiddlewareCache()`.

## Response helpers and error responses

```typescript
import { response } from '@stacksjs/router'

response.json(data, { status: 200 })
response.success(data, 'Saved')         // 200 { success: true, data, message }
response.created(data, location?)       // 201 { success: true, data }
response.noContent()                    // 204
response.badRequest(msg?, errors?)      // 400
response.unauthorized(msg?)             // 401
response.forbidden(msg?)                // 403
response.notFound(msg?)                 // 404
response.validationError(errors)        // 422
response.error(msg, status?)            // defaults to 400 (not 500)
response.serverError(msg?)              // 500
response.redirect(url, 302)
response.text('hello', 200)
response.view('<h1>Hi</h1>')            // HTML (there is no response.html())
```

Error factories: `createErrorResponse`, `createMiddlewareErrorResponse`, `createValidationErrorResponse`, `createNotFoundResponse` (shape: `{ error, message, status, timestamp, details? }`).

- **HTML or JSON:** `wantsHtml(req)` from `@stacksjs/router` reads `Accept` weights, for an action that redirects a form post but answers an API client with JSON.
- **CSRF outside the router:** the router seeds and checks the double-submit cookie itself. For a handler it does not own, use `generateCsrfToken()`, `createCsrfCookie()` and `csrfCookieToken(req)` from `@stacksjs/router`.
- **Rate limits in tests:** `resetRateLimiters()` after changing limits or storage, or a limiter from an earlier test keeps counting. `useRateLimitStorage(storage | null)` swaps the store.
- **Named routes:** `listNamedRoutes()` and `routeParams('orders.show')` list names and placeholders.

## Default API route families and health probes

Inspect mounted routes with `buddy route:list`. Available bundles (selected by `app/Routes.ts`, `STACKS_DEFAULT_ROUTES`, and feature gates):

- **Auth:** `POST /login`, `POST /register`, `POST /auth/refresh`, `POST /auth/token`, `GET /auth/tokens`, `DELETE /auth/tokens/{id}`, `GET /me`, `POST /logout`, social `GET /auth/{provider}`, `GET|POST /auth/{provider}/callback` (POST skips CSRF and checks browser-bound OAuth state), `POST /auth/handoff`.
- **Email / AI / CMS / Commerce / Monitoring:** `/api/email/{subscribe,unsubscribe}`, `/ai/{ask,summary}`, `/cms/{posts,authors,categories,tags,comments}/*`, `/commerce/{products,orders,customers}/*`, `/shipping/*`, `/monitoring/errors/*`.
- **Health (`route.health()`):**
  - `GET /api/health/live` (liveness, no dependency checks - point restart policies here).
  - `GET /api/health/ready` (alias `GET /api/health`): runs DB, cache, queue, and custom `registerHealthProbe(name, fn, { required, timeoutMs, readinessOnly })` / `config/health.ts` probes (cached 2s, returns 503 when a required probe fails - point deploy health checks and rpx gateway here). Built-in probes: `databaseHealthProbe`, `cacheHealthProbe`, `queueHealthProbe`, `searchEngineHealthProbe`, `objectStorageHealthProbe`, `fileExistsHealthProbe`.

## Server integration, boot/shutdown hooks, and protocol-owned bodies

- `serve({ port })`, `serverResponse(request)`, `url('route.name', { id: 42 })`.
- **Lifecycle hooks:** `route.booting(name, fn)` runs once in order before first request; `route.stopping(name, fn)` runs concurrently on `SIGTERM` in production API servers bounded by `SHUTDOWN_GRACE_MS` (default 15s). Stored on `globalThis`. (`buddy dev:api` ends via Ctrl-C without shutdown hooks.)
- **Protocol-owned request bodies (MCP / JSON-RPC / custom wire protocols):** chain `.parseBody(false)` on the route (does not disable middleware or CSRF), then read with `readJsonBody(request, maxBytes)` or `readTextBody(request, maxBytes)` from `@stacksjs/router/body` (streamed byte limit, strict UTF-8, `RequestBodyError.status` 400/413/415).
- **Custom middleware:** `route.use(new Middleware({ name, priority: 5, handle }))` (lower priority runs first, default 10).
- **Available middleware aliases (`app/Middleware.ts`):** `maintenance`, `cors`, `auth`, `guest`, `api`, `team`, `site`, `logger`, `abilities`, `can`, `throttle`, `signed`, `env`, `env:local|development|dev|staging|production|prod`, `role`, `permission`, `verified`, `csrf`, `compress`.
