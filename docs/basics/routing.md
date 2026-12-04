---
title: Application Routing
description: Learn how routes map to Actions and Controllers in Stacks applications
---

# Application Routing

Routes live in `routes/` (for example `routes/api.ts`) and are registered in `app/Routes.ts`. Each route maps an HTTP method and path to an Action string path under `app/Actions/`, a Controller method, or an inline handler.

## Basic Routes

```typescript
// routes/api.ts
import { route } from '@stacksjs/router'

route.get('/health', () => ({ status: 'ok' }))
route.post('/auth/login', 'Actions/Auth/LoginAction')
route.get('/posts', 'Actions/Posts/IndexAction')
route.post('/posts', 'Actions/Posts/StoreAction').middleware('auth')
```

## Route Groups & Prefixes

Group related routes to share a URL prefix or middleware stack:

```typescript
route.group({ prefix: '/v1', middleware: ['auth'] }, () => {
  route.get('/projects', 'Actions/Project/IndexAction')
  route.post('/projects', 'Actions/Project/StoreAction')
  route.get('/projects/:id', 'Actions/Project/ShowAction')
})
```

## Controller Routes

While Actions are the recommended default, you can also point routes at methods on a controller class under `app/Controllers/`:

```typescript
// Points to app/Controllers/ComingSoonController.ts, index method
route.get('/coming-soon', 'Controllers/ComingSoonController@index')

// Points to app/Controllers/QueryController.ts with various methods
route.get('/queries/stats', 'Controllers/QueryController@getStats')
route.get('/queries/recent', 'Controllers/QueryController@getRecentQueries')
route.get('/queries/slow', 'Controllers/QueryController@getSlowQueries')
route.get('/queries/:id', 'Controllers/QueryController@getQuery')
route.post('/queries/prune', 'Controllers/QueryController@pruneQueryLogs')

```

### Action File Structure

When you reference `'Actions/Auth/LoginAction'`, Stacks looks for this file:

```typescript

// app/Actions/Auth/LoginAction.ts
import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions'
import { Auth } from '@stacksjs/auth'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation'

export default new Action({
  name: 'LoginAction',
  description: 'Login to the application',
  method: 'POST',

  validations: {
    email: {
      rule: schema.string().email(),
      message: 'Email must be a valid email address.',
    },
    password: {
      rule: schema.string().min(6).max(255),
      message: 'Password must be between 6 and 255 characters.',
    },
  },

  async handle(request: RequestInstance) {
    const email = request.get('email')
    const password = request.get('password')

    const result = await Auth.login({ email, password })

    if (result) {
      return response.json({
        token: result.token,
        user: {
          id: result.user?.id,
          email: result.user?.email,
          name: result.user?.name,
        },
      })
    }

    return response.unauthorized('Incorrect email or password')
  },
})

```

## Route Groups

Group related routes with shared configuration:

### Prefix Groups

```typescript

// All routes in this group will be prefixed with /auth
route.group({ prefix: '/auth' }, () => {
  route.post('/refresh', 'Actions/Auth/RefreshTokenAction')
  route.get('/tokens', 'Actions/Auth/ListTokensAction')
  route.post('/token', 'Actions/Auth/CreateTokenAction')
  route.delete('/tokens/{id}', 'Actions/Auth/RevokeTokenAction')
})

// Nested prefix groups. Prefixes concatenate, including the one the route
// file itself is mounted under: in `routes/api.ts` (already `/api`) this
// lands at /api/v1/users. Writing `/api/v1` here would give /api/api/v1.
route.group({ prefix: '/v1' }, () => {
  route.group({ prefix: '/users' }, () => {
    route.get('/', 'Actions/User/IndexAction')
    route.get('/{id}', 'Actions/User/ShowAction')
    route.post('/', 'Actions/User/StoreAction')
  })
})

```

### Middleware Groups

```typescript

// Apply middleware to all routes in the group
route.group({ middleware: 'auth' }, () => {
  route.get('/me', 'Actions/Auth/AuthUserAction')
  route.post('/logout', 'Actions/Auth/LogoutAction')
})

// Multiple middleware
route.group({ middleware: ['auth', 'throttle:60,1'] }, () => {
  route.get('/dashboard', 'Actions/DashboardAction')
  route.get('/settings', 'Actions/SettingsAction')
})

```

### Combined Group Options

```typescript

route.group({ prefix: '/payments', middleware: 'auth' }, () => {
  route.get('/fetch-customer/{id}', 'Actions/Payment/FetchPaymentCustomerAction')
  route.get('/transaction-history/{id}', 'Actions/Payment/FetchTransactionHistoryAction')
  route.post('/create-subscription/{id}', 'Actions/Payment/CreateSubscriptionAction')
  route.post('/cancel-subscription/{id}', 'Actions/Payment/CancelSubscriptionAction')
})

```

## Middleware Attachment

### Single Route Middleware

```typescript

// Chain middleware to individual routes
route.get('/admin', 'Actions/AdminAction').middleware('auth')

// Multiple middleware on a single route
route.get('/admin/settings', 'Actions/AdminSettingsAction')
  .middleware('auth')
  .middleware('abilities:admin')

// Middleware with parameters
route.post('/api/data', 'Actions/DataAction')
  .middleware('throttle:100,1')
  .middleware('auth')

```

### Available Middleware

Stacks comes with several built-in middleware defined in `app/Middleware.ts`:

```typescript

export default {
  'maintenance': 'Maintenance',
  'auth': 'Auth',
  'guest': 'Guest',
  'api': 'Api',
  'team': 'Team',
  'logger': 'Logger',
  'abilities': 'Abilities',
  'can': 'Can',
  'throttle': 'Throttle',
  'env': 'Env',
  'env:local': 'EnvLocal',
  'env:development': 'EnvDevelopment',
  'env:staging': 'EnvStaging',
  'env:production': 'EnvProduction',
} satisfies Middleware

```

For more details, see the [Middleware documentation](/basics/middleware).

## Rate Limits

`throttle:60,1` allows 60 requests a minute. A request spends the budget of its API key (when the `api` middleware verified one), else its signed-in user, else its client address, so callers sharing an address do not exhaust each other.

For limits that depend on the caller, name a limiter in `config/security.ts` and reference it as `throttle:<name>`:

```ts
rateLimiters: {
  api: {
    // Whose budget: here the team that owns the key.
    key: request => `team:${request._apiKeyOwner?.id ?? 'anonymous'}`,
    // How big: may be async, e.g. read from the team's plan. Cached per key for `cacheSeconds` (60).
    limit: async request => ({ max: await requestsPerMinuteFor(request), per: 'minute' }),
  },
},
```

```ts
route.group({ prefix: '/v1', middleware: ['api', 'throttle:api'] }, () => { /* ... */ })
```

Responses carry `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` (and the `X-RateLimit-*` forms); a `429` adds `Retry-After`. Limits are kept in Redis when `config/cache.ts` uses Redis and in process memory otherwise, so a deployment with more than one process needs Redis for the limits to be shared.

## CDN Caching

Declare how a CDN and browsers may keep a route's responses with `.cache()`:

```ts
route.get('/v1/suggest', 'Actions/SuggestAction').cache({
  sMaxAge: 300,              // shared caches (the CDN) keep it 5 minutes
  maxAge: 0,                 // browsers revalidate
  staleWhileRevalidate: 60,
  vary: ['Accept-Language'],
  tags: ['suggest'],         // Cache-Tag, for purging by tag
  cloudflare: true,          // also Cloudflare-CDN-Cache-Control
})
```

The router emits `Cache-Control`, `CDN-Cache-Control`, `Vary`, `Cache-Tag` and a weak `ETag` computed from the body, and answers a matching `If-None-Match` with a `304` and no body. Only `GET`/`HEAD` responses with a 200, 203 or 204 are touched.

When the policy depends on the request, return `response.cache(policy, value)` from the action instead:

```ts
return response.cache({ sMaxAge: query.length > 3 ? 300 : 30, tags: ['suggest'] }, results)
```

**Never shared by accident.** A response that sets a cookie, or answers a request carrying an `Authorization` header, is sent as `private` (no `s-maxage`, no CDN headers, no tags) unless the policy sets `allowCookies: true` or `allowAuthorization: true`, which says the body is the same for everyone. The framework's own CSRF cookie is not added to a shared-cacheable response.

**One entry per equivalent URL.** `canonicalQuery: { params: ['q', 'lang'], lowercaseNames: true }` redirects (308) a request whose query is not in canonical form (unknown parameters dropped, names lower-cased, sorted), so `?Lang=de&q=ber&utm_source=x` and `?lang=de&q=ber` share one CDN entry. `normalizeCacheQuery(url, options)` gives the same canonical form for a CDN cache-key rule.

Behind the Cloudflare proxy ts-cloud configures, `cloudflare: true` lets Cloudflare cache for `sMaxAge` (or `cdnMaxAge`) while downstream caches follow `Cache-Control`; Cloudflare's "Cache Everything" rule is not needed for routes that send these headers, and tags can be purged with Cloudflare's purge-by-tag.

### Purging the CDN

When the data behind cached responses changes, purge them from the CDN with `purgeCdn` from `@stacksjs/cloud`:

```ts
import { purgeCdn } from '@stacksjs/cloud'

const { ok, results } = await purgeCdn({ tags: ['suggest'] })   // what `.cache({ tags })` tagged
await purgeCdn({ urls: ['https://example.com/v1/suggest?q=ber'] })
await purgeCdn({ everything: true })
```

The provider is the Cloudflare proxy CDN in `config/cloud.ts` (with the zone and token the deploy uses; the token needs Zone > Cache Purge), or a CloudFront distribution named by `CLOUDFRONT_DISTRIBUTION_ID` (the credentials need `cloudfront:CreateInvalidation`). Calls are batched (30 items per Cloudflare call, 1000 paths per CloudFront invalidation) and spaced to stay under each provider's rate limit, and `results` reports every batch's outcome, with the provider's error on a failed one. Cloudflare purges by URL, tag or everything; CloudFront by URL path, `prefixes`, or everything.

From a model event or a job, queue the purge instead of waiting on the provider. The framework's `PurgeCdn` job retries a refused batch with backoff (purges are idempotent) and fails at once when no CDN is configured:

```ts
import { job } from '@stacksjs/queue'

await job('PurgeCdn', { tags: ['suggest'] }).dispatch()
```

And from a terminal, the same purge:

```bash
buddy cdn:purge --tag suggest
buddy cdn:purge --url https://example.com/v1/suggest?q=ber --url https://example.com/v1/suggest?q=berl
buddy cdn:purge --prefix /v1/suggest     # CloudFront
buddy cdn:purge --all
```

It exits non-zero when any batch fails, printing the provider's reason.

## Route File Registry

Stacks uses `app/Routes.ts` to register which route files to load and how to prefix them:

```typescript

// app/Routes.ts
export default {
  // Default API routes - loads routes/api.ts at /api/*
  // (The 'api' key auto-prefixes with /api so user routes line up
  //  with the rpx proxy forward path. See stacksjs/stacks#1835.)
  'api': 'api',

  // Versioned routes with explicit prefix - loads routes/v1.ts at /v1/*
  'v1': { path: 'v1', prefix: 'v1' },

  // Admin routes with middleware - loads routes/admin.ts at /admin/*
  'admin': { path: 'admin', middleware: ['auth'] },

  // No prefix override - loads routes/internal.ts at /* (no prefix)
  // 'web' is the only key in the route-loader's NO_PREFIX_KEYS list;
  // for other no-prefix routes, pass an explicit empty string.
  'internal': { path: 'internal', prefix: '' },
} satisfies RouteRegistry

```

### Route Definition Types

```typescript

export interface RouteDefinition {
  /** Route file path (relative to routes/) */
  path: string
  /** Optional URL prefix (overrides the key-based prefix) */
  prefix?: string
  /** Optional middleware for all routes in file */
  middleware?: string | string[]
}

// Simple string format (key becomes prefix)
'v1': 'api/v1',  // Loads routes/api/v1.ts at /v1/*

// Object format with explicit config
'legacy': { path: 'api/v1', prefix: '/api/v1' },

```

## Special Routes

### Health Check Route

Stacks provides a built-in health check route:

```typescript

// GET /api/health/live: the process answers (no dependency checks)
// GET /api/health/ready: every required probe passes, else 503
// GET /api/health: alias of ready
route.health()

```

Readiness probes the database, the cache, the queue when it has a real driver, and any probe the
app registers with `registerHealthProbe` or in `config/health.ts`. See
[the router package](/packages/router#health-check-route) for probes, timeouts and caching.

### Email Route

```typescript

// Adds email preview route (development only)
route.email('/welcome')

```

## Edge Cases and Advanced Patterns

### Optional Parameters

Currently, Stacks handles optional parameters through separate route definitions:

```typescript

// Two routes for optional parameter
route.get('/posts', 'Actions/Post/IndexAction')
route.get('/posts/{category}', 'Actions/Post/IndexAction')

```

### Catch-All Routes

```typescript

// Match any path under /docs
route.get('/docs/{path}', 'Actions/DocsAction').where('path', '.*')

```

### Route Priority

Routes are matched in the order they are defined. More specific routes should come before catch-all routes:

```typescript

// Specific route first
route.get('/users/me', 'Actions/User/CurrentUserAction')

// Parameterized route after
route.get('/users/{id}', 'Actions/User/ShowAction')

// Catch-all route last
route.get('/users/{path}', 'Actions/User/FallbackAction').where('path', '.*')

```

### Route Naming

```typescript

// Assign a name to a route
route.get('/users/{id}', 'Actions/User/ShowAction').name('users.show')

// Generate URL from route name
const url = route.url('users.show', { id: 123 })

```

## Related Documentation

- [Middleware](/basics/middleware) - Learn about request middleware
- [Actions](/basics/actions) - Creating action handlers
- [Controllers](/basics/actions) - Using controllers
- [Validation](/packages/validation) - Request validation
