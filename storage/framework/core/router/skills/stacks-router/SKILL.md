---
name: stacks-router
description: Use for routing, routes/, app/Routes.ts, groups, middleware, model binding, redirects, rate limits. Covers @stacksjs/router.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Router

Built on `@stacksjs/bun-router` with `ts-rate-limiter`. Pair with `stacks-routes` for route file organization and `STACKS_DEFAULT_ROUTES`.

## Disclosed References

Load only when your task touches that area:

- [Typed Routes, Enhanced Request, Default Bundles, and Server Hooks](references/typed-routes-and-request.md) - `createTypedRouter`/`createTypedClient`, `EnhancedRequest` input/file/auth helpers, `response.*` helpers, default API route families & `registerHealthProbe`, `route.booting`/`route.stopping`, `parseBody(false)` + `@stacksjs/router/body`, and middleware aliases.

## Key Paths

- Core source: `storage/framework/core/router/src/`
- App route files & registry: `routes/`, `app/Routes.ts`
- Derived name maps (source of compile-time route/action/middleware types): `storage/framework/auto-imports/{actions,listeners,policies,middleware,emails,routes}.ts`, `storage/framework/types/registries.d.ts`

## Route Definition, Groups, Redirects, and Static Responses

```typescript
// In routes/*.ts, `route` is auto-imported after server boot
route.get('/users', 'Actions/Users/ListUsersAction')
route.post('/users', 'Actions/Users/CreateUserAction').middleware('auth').name('users.store')
route.resource('posts', 'Post')              // maps to Actions/Post{Index,Store,Show,Update,Destroy}Action
route.health()                               // GET /api/health/live and /api/health/ready (/api/health)

route.group({ prefix: '/api/v1', middleware: ['auth', 'throttle'] }, () => {
  route.get('/projects/{slug}', req => ({ slug: req.params.slug })) // req.params is path-typed
})

// Page and API redirects (preserves incoming query string)
route.redirect('/here', '/there')            // 302 (or pass 301/302/303/307/308)
route.permanentRedirect('/old', '/new')      // 301

// Zero-allocation static response (direct Bun route table, bypasses middleware/CSRF)
route.staticResponse('GET', '/ready', new Response('{"ready":true}', {
  headers: { 'content-type': 'application/json' },
}))
```

- **Handler types:** Action string (`'Actions/CreateUser'`, lazy dynamic import), direct Action object (for `createTypedRouter`), Controller string (`'Controllers/UserController@index'`), or inline function `(req) => ...` (objects -> JSON, strings -> text, `null` -> 204, `ReadableStream` -> stream).
- **Page redirects live in `routes/web.ts` (root-mounted `'web': 'web'` in `app/Routes.ts`), NOT `config/server.ts`:** run `./buddy generate:types` after adding a redirect so `storage/framework/auto-imports/routes.ts` (`routeRedirects`) updates for the views server (exact paths only; subtree wildcards like `/u/*` still go in `config/server.ts`).
- **Compile-time typed strings:** action paths, middleware aliases (including `'!auth'` and `'throttle:60,1'`), and `url('route.name', params)` type-check directly against the resolver maps in `storage/framework/auto-imports/`. Refresh with `./buddy generate:types` after adding new actions or named routes.

## Route Registry (`app/Routes.ts`)

```typescript
export default {
  api: 'api',                                           // routes/api.ts -> /api/*
  v1: { path: 'v1', prefix: 'v1' },                     // routes/v1.ts -> /v1/*
  admin: { path: 'admin', prefix: 'admin', middleware: ['auth'] },
} satisfies Record<string, string | RouteDefinition>
```

App routes register before default bundles and first duplicate method/path wins.

## Rate Limits, Client IP, Model Binding, and Signed URLs

- **Rate limiting:** `.rateLimit(max, 'minute' | seconds)` or `await rateLimit(key, max, { identity? }).per('hour')`. Uses Redis when `config/cache.ts` selects Redis, otherwise in-memory. All limits multiply by `config.security.rateLimit.scale` (`STACKS_RATE_LIMIT_SCALE`, raise in tests instead of disabling).
- **Client IP:** use `clientAddress(req)` from `@stacksjs/router` (honors forwarding headers only from `config.security.trustedProxies`; default loopback/private/link-local).
- **Model binding & signed URLs:** `defineRouteModelBinding(param, resolver)` resolves path params for policy middleware; `signedUrl`, `signUrl`, `verifySignedUrl`, `verifySignedUrlMiddleware` enforce signed temporary URLs using `APP_KEY`. Use `safePathParam` / `sanitizePathParam` before touching filesystems.

## Gotchas

- **Path params arrive decoded once:** `/users/{name}` decodes `%C3%A9` -> `é` and `%2F` -> `/` inside `bun-router`. Never decode again (double-decoding lets `%2520` / `..%2F` bypass filters), and still sanitize before joining into filesystem paths.
- **No `response.html()`:** use `response.view('<h1>Hi</h1>')` for HTML responses; `response.error(msg)` defaults to HTTP 400 (not 500).
- **Run `./buddy generate:types` after adding actions, named routes, or page redirects** so `storage/framework/auto-imports/` maps do not reject valid references or fail CI's barrel check.
- **`staticResponse()` returns the router, not a chainable route** (cannot attach `.middleware()`, `.rateLimit()`, or `.skipCsrf()`; throws inside middleware groups).
- **`request` proxy requires `runWithRequest()`** (`AsyncLocalStorage` context).
- **Generated route manifest `storage/framework/stx/routes.ts`** is a build artifact; never hand-edit it.
