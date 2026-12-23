# Dev Servers, SSL/Proxy, Preloader, Production Server, and IDE Reference

## Contents
- [Source layout and port config (`config/ports.ts`)](#source-layout-and-port-config-configportsts)
- [Full CLI commands (dev, build, setup, maintenance)](#full-cli-commands-dev-build-setup-maintenance)
- [Dev server internals (frontend, API, dashboard, docs, HMR)](#dev-server-internals-frontend-api-dashboard-docs-hmr)
- [Reverse proxy (`rpx`) and local SSL (`setup:ssl`)](#reverse-proxy-rpx-and-local-ssl-setupssl)
- [Preloader (`preloader.ts`) and `bunfig.toml`](#preloader-preloaderts-and-bunfigtoml)
- [Production server (`server/src/index.ts`) and Docker build](#production-server-serversrcindexts-and-docker-build)
- [IDE defaults (`storage/framework/defaults/ide/`)](#ide-defaults-storageframeworkdefaultside)

## Source layout and port config (`config/ports.ts`)

- `storage/framework/core/actions/src/dev/`: `index.ts`, `api.ts`, `views.ts`, `dashboard.ts`, `dashboard-utils.ts`, `dashboard-projects.ts`, `docs.ts`, `components.ts`, `desktop.ts`, `system-tray.ts`.
- `storage/framework/server/`: `src/index.ts`, `src/utils.ts` (`cleanCopy`, `useCustomOrDefaultServerConfig`, `buildDockerImage`), `build.ts`, `dev`, `Dockerfile` (`oven/bun:1.3.10`, non-root `bun`, port 3000), `package.json`, `tsconfig.json`, `tsconfig.docker.json`.
- `storage/framework/core/buddy/src/commands/`: `dev.ts`, `build.ts`, `setup.ts`, `doctor.ts`, `maintenance.ts`.
- `config/ports.ts`: `frontend` (`PORT` 3000), `backend` (`PORT_BACKEND` 3001), `admin` (`PORT_ADMIN` 3002), `library` (`PORT_LIBRARY` 3003), `desktop` (`PORT_DESKTOP` 3004), `email` (`PORT_EMAIL` 3005), `docs` (`PORT_DOCS` 3006), `inspect` (`PORT_INSPECT` 3007), `api` (`PORT_API` 3008), `systemTray` (`PORT_SYSTEM_TRAY` 3009), `database` (3010).
- `config/stx.ts` (`config/ui.ts`): `{ componentsDir: 'components', layoutsDir: 'views/layouts', partialsDir: 'partials' }` (dashboard mode overrides these via its own `serve()` options).

## Full CLI commands (dev, build, setup, maintenance)

- **Dev:** `buddy dev` (all servers + proxy if custom domain), `buddy dev [frontend|api|components|dashboard|desktop|system-tray|docs]`, `buddy dev -i`/`--interactive`, `--browser`, `--site`, `--verbose`, `dev:frontend` (`dev:pages`, `dev:views`), `dev:api`, `dev:admin` (`dev:dashboard`), `dev:docs`, `dev:components`, `dev:desktop`, `dev:native`, `dev:system-tray` (`dev:tray`).
- **Build:** `buddy build` (interactive picker in TTY; frontend views in non-TTY/CI), `buddy build components`, `buddy build docs`, `buddy build server` (`build:docker`), `buddy build:core`, `buddy build:stacks` (`--stacks`), `buddy build:cli`.
- **Setup & maintenance:** `buddy setup` (`ensure`), `buddy setup:ssl` (`ssl:setup`), `buddy doctor` (Bun >= 1.3.0, Node v18+, `package.json`, `.env`, `APP_KEY`), `buddy fresh` (clean + reinstall), `buddy clean` (`cleanProject()`), `buddy down` (`--message`, `--secret`, `--retry`, `--allow`), `buddy up`, `buddy status`.

## Dev server internals (frontend, API, dashboard, docs, HMR)

- **Unified `buddy dev` (`startDevelopmentServer()`):** reads `config/app.ts` `devLaunch` (`native` opens `appPath` in Craft; `browser` keeps browser), detects custom domain from `APP_URL`, sets `STACKS_PROXY_MANAGED=1`, starts `runFrontendDevServer()`, `runApiDevServer()`, `runDocsDevServer()`, `runDashboardDevServer()`, and `startReverseProxy()` in parallel, and registers SIGINT/SIGTERM handlers that `SIGKILL` the process group.
- **Worker supervision (`startAppDevSession()` / `runAction`):** stages updated frontend/API workers on private ports and switches traffic only once ready (failed replacement leaves live workers serving); combined sessions switch both together for shared edits; `NODE_PATH` includes `pantry/` so pantry packages resolve `@stacksjs/*`; subprocess logs are quiet unless `--verbose`.
- **Frontend (`views.ts`):** `bun-plugin-stx/serve` (fallback `pantry/bun-plugin-stx/dist/serve.js`) resolves `resources/views` -> `storage/framework/defaults/resources/views`, `resources/layouts` -> defaults, and `Dashboard` components; handles template/CSS HMR in place.
- **API (`api.ts`):** `@stacksjs/router` + CORS, `route.importRoutes()`, listens on `127.0.0.1:config.ports.api`.
- **Dashboard (`dashboard.ts`):** uses published STX/ts-css (`STX_SRC` is an explicit framework-dev opt-in). Mounts the config API on the same dashboard origin under `/api/config/*` and atomically modifies top-level scalar literals in `config/*.ts` while preserving comments and environment-backed expressions. Discovers models into `.discovered-models.json`, preloads ORM globals while framework server helpers use explicit imports. Leaves `resources/functions` to the STX client auto-import pipeline. Optionally opens a Craft `createApp()` 1400x900 window on `http://localhost:<port>`, records `storage/framework/runtime/services/dashboard.json` (read via `readProjectService(root, 'dashboard')` from `@stacksjs/path`), exposes `/__buddy/` switcher routes (`dev/dashboard-projects.ts`), and honors `STACKS_DASHBOARD_IDLE_EXIT_MS`.
- **Docs (`docs.ts`):** `@stacksjs/bunpress` with `{ watch: true, quiet: true }` on port 3006.
- **Verify entrypoints:** inspect `core/actions/src/dev.ts`, `dev/views.ts`, `dev/components.ts`, and `core/buddy/src/production-server.ts` rather than hand-rolling a `Bun.serve`.

## Reverse proxy (`rpx`) and local SSL (`setup:ssl`)

- When `APP_URL` is a custom domain (not `localhost`), `startReverseProxy()` (`@stacksjs/rpx`) maps `localhost:3000 -> domain`, `3008 -> api.domain`, `3006 -> docs.domain`, `3002 -> dashboard.domain` over HTTPS port 443.
- `core/actions/src/setup/ssl.ts`: `setupSSL(options)`, `generateCertificates(domain)` (`@stacksjs/tlsx`, 825-day certs), `addDomainToHosts(domain)` (`/etc/hosts`, supports non-interactive `SUDO_PASSWORD`), `trustCertificate(domain)` (macOS Keychain / Linux ca-certificates). Certs live in `~/.stacks/ssl/<domain>.{crt,key,ca.crt}`.

## Preloader (`preloader.ts`) and `bunfig.toml`

Configured via `preload = ["./storage/framework/defaults/resources/plugins/preloader.ts"]` in `bunfig.toml` (with `[test] preload = ["./tests/setup.ts"]`, `coverage = true`, `[run] bun = true`, `[serve.static] plugins = ["bun-plugin-stx"]`, `[install] linker = "hoisted"`):
1. Skips fast commands (`dev`, `build`, `test`, `lint`, `--version`, `--help`) for startup speed (server entrypoints run their own runtime boot).
2. Sets `APP_ENV` / `NODE_ENV` for deploy commands before loading `.env` via `autoLoadEnv({ quiet: true })`.
3. Injects 21 `@stacksjs/*` packages, `resources/functions/**/*.ts`, ORM model instances (user > framework > defaults), `app/Jobs/`, and controllers into `globalThis`, plus `discoverPackages()`, protecting 80+ built-in globals (`process`, `console`, `Buffer`, `fetch`, `Bun`, etc.).

## Production server (`server/src/index.ts`) and Docker build

- **Runtime (`server/src/index.ts`):** when `QUEUE_WORKER` is set, runs `app/Jobs/<JOB>.ts` with retries (`JOB_RETRIES`, `JOB_BACKOFF_FACTOR`, `JOB_INITIAL_DELAY`, `JOB_JITTER`) and exits; otherwise serves HTTP via `Bun.serve()` + `serverResponse()` from `@stacksjs/router` (WebSockets live on the separate realtime broadcast server; dev mode auto-enables when `APP_ENV` is not `production`/`prod`).
- **Build (`server/build.ts`):** stops `stacks-server` container, cleans previous outputs, bundles `src/index.ts` -> `dist/` and `app/**/*.{ts,js}` -> `server/app/` (`external: '@swc/wasm'`), rewrites imports, strips `ENV_KEY`/`ENV_SECRET`/`fromEnv` exports, copies custom project-root `server/` overrides (`useCustomOrDefaultServerConfig()`), and optionally builds Docker image (stripping `src/`, tests, sourcemaps, `node_modules`).

## IDE defaults (`storage/framework/defaults/ide/`)

- **Cursor:** `cursor/rules/` (11 rule files).
- **VS Code:** `vscode/.vscode/{extensions,settings}.json`, `stacks.code-snippets`, and self-contained `Stacks.vscode-stacks` extension (bundles `@stacksjs/stx-vscode` - run `bun run sync:stx` after updating; `Stacks.vscode-stx` stands down beside it; never associate `*.stx` with `html` in `files.associations`).
- **JetBrains / Zed / Dictionary:** `.idea/`, `.fleet/settings.json`, `zed/.zed/settings.json`, `dictionary.txt`.
