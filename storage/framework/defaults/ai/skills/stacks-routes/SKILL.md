---
name: stacks-routes
description: Use for organizing route files in routes/, registering them in app/Routes.ts, prefixes, and default API route layout. See stacks-router for router API.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Route Definitions

How to define and organize routes in a Stacks application.

## Key Paths
- Route files: `routes/` (api.ts, v1.ts, buddy.ts, users.ts)
- Route registry: `app/Routes.ts`

## Route Registry (app/Routes.ts)

Maps route files to URL prefixes:
```typescript
export default {
  'api': 'api',                                    // routes/api.ts → /api/* (auto-prefixed; see #1835)
  'v1': { path: 'v1', prefix: 'v1' },            // routes/v1.ts → /v1/*
  'admin': { path: 'admin', prefix: 'admin', middleware: ['auth'] }
} satisfies Record<string, string | RouteDefinition>
```

`app/Routes.ts` is optional. Without a usable registry, `appRouteRegistry()`
falls back to `{ api: 'api' }`. Keys supply the default prefix; `web` is
root-mounted, and an explicit empty prefix mounts a route file at the root.
Route files define paths relative to that prefix, so `/api` should not be
repeated inside `routes/api.ts`.

App route files load before framework bundles. Duplicate method/path
registrations keep the first one, allowing an app route to override a default.
Discovered packages can contribute route files and other resource roots;
their registration does not automatically make components globally available.
See `stacks-config` for package discovery.

## Route File Convention (1 Route Per Line, Action-Backed)

Route files in `routes/` are **declarative route tables**, not controllers:
- **1 route per line**, pointing at a named Action string (`'Actions/Domain/VerbResourceAction'`) or a thin action factory.
- **No multi-line inline business logic** in `routes/*.ts`. Put request handling, auth/access checks, validation, and responses in `app/Actions/<Domain>/*Action.ts` and domain services in `app/<Domain>/`.
- **Split large route surfaces by domain** (`routes/projects.ts`, `routes/errors.ts`, `routes/hq.ts`, ...) and register them in `app/Routes.ts`. Keep each file scannable at a glance.
- **Use `route.group({ prefix, middleware }, ...)`** instead of repeating the same prefix or middleware on every line.
- **Do not repeat dozens of manual `route.options(...)` handlers** — use CORS middleware or a single preflight Action where per-resource origin checks are needed.
- **Remove unused scaffold route files** (`routes/users.ts`, `routes/v1.ts`) if the app does not expose them.
- **Import framework defaults via `@stacksjs/defaults/*`**, never relative `../storage/framework/defaults/*` paths.
- `buddy doctor` checks route hygiene and flags multi-line inline handlers and relative default imports.

## Creating a Route File

```typescript
// routes/api.ts
import { route } from '@stacksjs/router'

route.get('/users', 'Actions/Users/ListUsersAction')
route.post('/users', 'Actions/Users/CreateUserAction')
route.get('/users/{id}', 'Actions/Users/ShowUserAction')
route.put('/users/{id}', 'Actions/Users/UpdateUserAction')
route.delete('/users/{id}', 'Actions/Users/DeleteUserAction')

// Groups for shared prefix and middleware
route.group({ prefix: '/admin', middleware: ['auth'] }, () => {
  route.get('/dashboard', 'Actions/Admin/DashboardAction')
  route.get('/settings', 'Actions/Admin/SettingsAction')
})

// Health check (also registered in core routes; pass options to customize)
route.health({ app: 'my-app', aliasPaths: ['/health'] })
```

## Default route bundles

Default bundles are selected by `STACKS_DEFAULT_ROUTES`, the route loader,
and the relevant feature gates. The following endpoint families are discovery
examples, not a guarantee they are mounted in every app. In particular,
enabling auth models is separate from exposing the default authentication
routes. Use `buddy route:list` to inspect this application's actual surface.

### Authentication
- `POST /login` → LoginAction
- `POST /register` → RegisterAction
- `POST /auth/refresh` → RefreshTokenAction
- `GET /me` → GetMeAction (auth)
- `POST /logout` → LogoutAction (auth)

### Email
- `POST /api/email/subscribe`
- `GET /api/email/unsubscribe`

### AI
- `POST /ai/ask`, `POST /ai/summary`

### CMS & Commerce
- `/cms/posts/*`, `/cms/authors/*`, `/cms/categories/*`, `/cms/tags/*`
- `/commerce/products/*`, `/commerce/orders/*`, `/commerce/customers/*`

### Health
- `GET /api/health`: `{ status: 'healthy' | 'degraded', checks: { database, cache }, timestamp }`, 503 when a check fails

## Versioned Routes (routes/v1.ts)

```typescript
// routes/v1.ts - prefixed with /v1
route.get('/users', 'Actions/V1/ListUsers')
```

## Handler Types

```typescript
// 1. Action string (preferred: 1 route per line, auto-loaded from app/Actions/)
route.get('/users', 'Actions/Users/ListUsersAction')

// 2. Imported Action or thin action factory (for typed routers or domain dispatch)
route.get('/tickets', ticketAction('list', 'GET')).middleware('auth')

// 3. Controller method
route.get('/users', 'Controllers/UserController@index')
```

Reserve inline functions for one-line trivial probes only; extract any multi-line handler into `app/Actions/`.

## CLI Commands
- `buddy route:list` - list all registered routes

## Gotchas
- Additional route files need registration; the optional manifest's fallback
  already mounts `routes/api.ts` at `/api`.
- String handlers (Actions/X) are dynamically imported at request time
- Route order matters - first match wins
- Use groups for shared middleware instead of repeating on each route
- The `health()` helper registers `GET /api/health`, `/api/health/live`, `/api/health/ready`, and `/up` (and optional `aliasPaths: ['/health']`, `app`, and `extra`), never clobbering user routes registered earlier; core routes mount it unconditionally even when `config/dashboard.ts` disables the dashboard
- Use `Actions/Auth/CsrfTokenAction` for SPA CSRF token bootstrapping (`route.get('/csrf-token', 'Actions/Auth/CsrfTokenAction')`) instead of hand-rolling cookie responses
- Use `Actions/Password/SendPasswordResetEmailAction` instead of hand-rolling inline `/password/forgot` handlers (it dispatches asynchronously and returns an anti-enumeration neutral response)
- For the router API (request helpers, middleware, responses), see the `stacks-router` skill

Source: `core/router/src/route-loader.ts`, `appRouteRegistry`, and
`app-route-registry`, `route-bundles-mounted`, `default-route-bundles`,
`duplicate-route-registration`, and package-discovery tests.
