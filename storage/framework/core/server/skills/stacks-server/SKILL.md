---
name: stacks-server
description: Use for dev/prod HTTP server lifecycle, worker readiness, maintenance, Docker. Covers @stacksjs/server.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Server

`@stacksjs/server` (`storage/framework/core/server/src/`) owns server configuration, auto-import bootstrapping, base controllers, and maintenance mode; `storage/framework/server/` owns the standalone Bun HTTP/worker entry and Docker image build.

## Disclosed References

Load only when your task touches that area:

- [Maintenance Mode, SEO Sitemap/Robots, Base Controller, and Docker Builds](references/maintenance-seo-docker.md) - `down`/`up`/bypass cookies, automatic `/sitemap.xml` & `/robots.txt` (`config/app.ts` `seo`), `Controller` helpers, and `buddy build:server` / Dockerfile.

## Key Paths

- Core package: `storage/framework/core/server/src/` (`config.ts`, `config-production.ts`, `start.ts`, `imports.ts`, `maintenance.ts`, `controllers/base.ts`)
- Runtime HTTP & Docker unit: `storage/framework/server/src/index.ts`, `build.ts`, `Dockerfile`
- Relay & production views/API server: `storage/framework/core/cli/src/serve-relay.ts`, `storage/framework/core/buddy/src/production-server.ts`

## Runtime Entry Points and Lifecycle

- **HTTP server (`server/src/index.ts`):** delegates all requests to `serverResponse` from `@stacksjs/router/runtime` (no WebSocket upgrade handler; realtime runs on its own server - see `stacks-realtime`). Binds `PORT` (default 3000; `0.0.0.0` in prod, `localhost` in dev), enables `reusePort` in prod, and drains in-flight requests on `SIGTERM` within `SHUTDOWN_GRACE_MS` (default 15s).
- **One-shot worker mode:** setting `QUEUE_WORKER=1` + `JOB=<name>` skips HTTP startup, runs the sanitized job (`JOB_RETRIES`, `JOB_BACKOFF_FACTOR`, `JOB_INITIAL_DELAY`, `JOB_JITTER`), and exits (distinct from `buddy queue:work`).
- **Compiled binary entry (`core/server/src/start.ts`):** sets `__STACKS_BINARY_MODE__ = true` and `SKIP_CONFIG_LOADING=true` (reads env-only `config-production.ts`), loads manual routes before `@stacksjs/orm/routes`, and aborts startup if any registered route middleware is unresolved.
- **Production relay (`buddy serve`):** opens the public port immediately behind `serve-relay.ts` (failing fast if the port is taken) and queues early requests until the first worker is ready, keeping zero-downtime readiness across worker restarts.

## Server Config and Request Body Size

- `config/server.ts`: set `maxRequestBodySize` (positive safe integer in bytes, including multipart framing); forwarded to API and views listeners (including proxied API requests).
- `config({ type, host, port })` maps `ServerOptions.type` (`frontend`, `backend`, `api`, `admin`, `library`, `desktop`, `docs`, `email`, `inspect`, `system-tray`, `database`) to `@stacksjs/config` `ports.*` on `localhost` (unnamed fallback: `stacks.localhost:3000`).

## Render Cache (`config/server.ts` `cache`)

Off by default, because a page that depends on who asks must not reach the next visitor. Turn it on with `renders: true` and pick what a kept render is keyed by:

| `renderVary` | One render per | Use for |
|---|---|---|
| `request` (default) | whole request, cookies and client address included | effectively per visitor |
| `url` | view, host, path, query and locale | public pages rendered from data that changes with a deploy: marketing, a blog |
| `source` | view file | data-free shells only: `trail/[id].stx` serves its first record's markup for every id |

With `url`, a request carrying a sign-in, session, or any cookie but the CSRF one is rendered fresh and never kept, and a page opts out with `definePageMeta({ cache: false })`. `prewarm` (on for `url` and `source`) requests up to 512 sitemap pages as soon as the server listens, so the first visitor after a deploy does not wait; `prewarm: false` turns it off.

## Auto-Imports Boot (`core/server/src/imports.ts`)

- `initiateImports()`: registers `bun-plugin-auto-imports` scanning user dirs before defaults (`app/Models`, `app/Jobs`, `app/Controllers`, `resources/functions`).
- `generateAutoImportFiles()`: writes runtime barrels under `storage/framework/auto-imports/{functions,models,jobs,controllers,index,globals}.ts` (using `@stacksjs/defaults` in package apps) and `storage/framework/types/server-auto-imports.d.ts`.
- `injectGlobalAutoImports()`: dynamically imports `storage/framework/auto-imports/index.ts` and injects models/jobs/controllers/functions/primitive helpers onto `globalThis` (also registers listeners and authorization gates).

## CLI Commands and Env Vars

- Commands: `buddy dev`, `buddy serve`, `buddy build:server`, `buddy down`, `buddy up`.
- Key env vars: `PORT`, `APP_ENV`, `APP_NAME`, `APP_URL`, `APP_DEBUG`, `LOG_LEVEL`, `SKIP_CONFIG_LOADING`, `SHUTDOWN_GRACE_MS`, `QUEUE_WORKER`, `JOB`.

## Gotchas

- **Deployed apps run from a bundle (`storage/framework/runtime/production/serve.js`):** in production, `import.meta.dir` is 4 levels deep inside the runtime dir, NOT the source module's path. Never derive project/defaults paths by counting `..` from `import.meta.dir` - walk up looking for the target directory or use `@stacksjs/path` helpers.
- **Duplicate `buddy dev` port holders:** if restarting `buddy dev` appears to ignore edits to `.ts` modules or routes, check `lsof -nP -iTCP:3000 -sTCP:LISTEN` (or `:3008` for API) to confirm an older background server is not still holding the port. Avoid bare `pkill -f "buddy dev"` on multi-project machines (it kills other checkouts' dev servers).
- **Two server locations:** `storage/framework/core/server/` is the published `@stacksjs/server` package; `storage/framework/server/` is the standalone HTTP runtime and Docker build unit.
- **Routing lives in `serverResponse()`:** the server entry itself has no routing logic; ORM auto-routes load after manual routes so explicit app routes win.
- **Package-based apps vs core:** see `stacks-auto-imports` before relying on global boot order.
