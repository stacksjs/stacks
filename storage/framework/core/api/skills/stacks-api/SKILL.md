---
name: stacks-api
description: Use for API endpoints, HTTP fetcher client, API resources, middleware, and OpenAPI generation. Covers stacks-api.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks API

`@stacksjs/api` provides the `Fetcher` HTTP client, Laravel-style `JsonResource` / `ResourceCollection` serializers, OpenAPI 3.0 generation, and cross-transport `defineApiOperation`. The `stacks-api` runtime (`storage/framework/api/dev.ts`) runs Bun's hot-reload HTTP server on port 3008 (`config/ports.ts`).

For routing, `EnhancedRequest`, `response.*`, and middleware, read `stacks-router` and `stacks-middleware`. For writing server actions and HTML form flows, read `stacks-actions`.

## Disclosed References

Load only when your task touches that area:

- [API Clients, Resources, OpenAPI, and Error Handling](references/clients-and-resources.md) - `createTypedClient` (zero generation), `Fetcher` client, `JsonResource` / `ResourceCollection` / `PaginatedResourceCollection`, `generateOpenApi()`, and error handling.

## Key Paths

- Core utilities: `storage/framework/core/api/src/{fetcher,generate-openapi,resource,operation,types}.ts`
- API runtime & generated OpenAPI artifacts: `storage/framework/api/{dev.ts,build.ts,openapi.json,api-types.ts}`
- Routes & registry: `routes/api.ts`, `app/Routes.ts` (`'web'` mounts at `/`; `'api'` and all other keys auto-prefix with `/<key>`)

## Choosing the Right API Client

| Caller | Client | Why |
|---|---|---|
| TypeScript in this repo or workspace | **Typed client** (`createTypedRouter` + `createTypedClient`) | Full input/output inference with zero generation step |
| Native iOS/Android, third-party consumers, Swagger UI | **OpenAPI REST client** (`buddy generate:openapi-spec`) | Needs a real OpenAPI 3.0 spec |
| One-off requests to any URL | **`Fetcher`** (`@stacksjs/api`) | Fluent fetch wrapper with no route coupling |

## ORM-Generated `useApi` CRUD Exposure

Models with `traits.useApi` automatically mount REST CRUD routes (`/api/{model}` GET/POST, `/api/{model}/{id}` GET/PUT/PATCH/DELETE).

- Exposure is gated by `security.api.models` in `config/security.ts` (default `'own'`, or `'all'` | `'none'` | `['own', 'Product']`, overridden by `STACKS_MODEL_APIS`). Built-in framework models publish nothing unless opted in; OpenAPI follows the same filter.
- Generated store/update handlers accept both `camelCase` and `snake_case` spellings of `fillable` attributes and `belongsTo` foreign keys.
- Generated store/update/destroy handlers run the model's hooks, observers, and `<model>:*` listeners once, after authorization, filtering, and validation. A `false` from a before-listener answers `409`; an `HttpError` thrown from a before-hook answers with its status.

## Sharing Authorized Operations Across Transports

Use `defineApiOperation({ authorize, handle })` from `@stacksjs/api/operation` so HTTP actions, MCP tools, and background jobs share one authorized business-logic boundary (`await op.execute(context)`) without an HTTP loopback. Every execution awaits `authorize` before `handle`.

## Hot-Reload Server and CLI Commands

```bash
buddy dev                       # starts API server (port 3008) with hot reload on routes/, app/Actions/, app/Models/
buddy generate:types            # regenerate server declarations & auto-import maps (no generate:api-types)
buddy generate:openapi-spec     # regenerate storage/framework/api/openapi.json
```

## Gotchas

- **`fetcher` is a singleton:** state resets after each executed request (`resetState()`), so chaining headers/query without calling `.get()`/`.post()` leaks state into the next request. `fetcher` always calls `response.json()` and throws on non-JSON responses.
- **`JsonResource.toResponse()` wraps in `{ data: ... }` by default:** call `MyResource.withoutWrapping()` to disable. Recursion caps at depth 20.
- **Only `'web'` mounts at `/`:** `'api'` and every other key in `app/Routes.ts` auto-prefix with `/<key>` so routes match the dev rpx proxy.
- **No `generate:model-files` or `generate:api-types` command:** use `buddy generate:types` and `buddy generate:openapi-spec`.
- **`openapi.json` stays `{}` until `generateOpenApi()` / `buddy generate:openapi-spec` runs**, and `api-types.ts` keys operations by action path (`'Actions/...'`), not route name.
- **String handlers resolve lazily on first hit:** import errors surface at request time unless registered directly with `createTypedRouter`.
- **Body parsing runs once per request** (`_bodyParsed`); use `.parseBody(false)` on routes with protocol-owned bodies (see `stacks-router`).
