// This file is a script entry — `bun --watch dev/api.ts`. Top-level await is
// intentional throughout: we need the user's config to land before reading
// the port, and the global auto-imports must be injected before
// `route.importRoutes()` runs. Disabling the lint at the file level keeps
// the rule active everywhere else in the codebase.
/* eslint-disable ts/no-top-level-await */
import { existsSync } from 'node:fs'
import process from 'node:process'
import { parseOptions } from '@stacksjs/cli'
import { config, overridesReady } from '@stacksjs/config'
import { path } from '@stacksjs/path'
import type { Middleware } from '@stacksjs/router'
import { disableViewRouting, registerPeerSource, route } from '@stacksjs/router'
import { autoImportsAreStale, generateAutoImportFiles, generateServerAutoImportTypes, injectGlobalAutoImports, warnShadowedSecurityDefaults } from '@stacksjs/server'
import { serverRequestBodyOptions } from '@stacksjs/server/request-body'
import { reportApiReady, resolveApiHost, resolveApiPort } from '../helpers/api-host'
import { beginDevWorkerReadiness } from './app-session-readiness'
import { exitWithParent } from './exit-with-parent'
import { devRelayWorker } from '../helpers/serve-relay-worker'

const _options = parseOptions()

// Do not outlive `./buddy dev`. Orphaned copies of this process keep the
// API port, and the next dev run then dies on EADDRINUSE with no clue that
// the culprit is a server from a session that ended hours ago.
exitWithParent()
const readiness = await beginDevWorkerReadiness()

// Keep TypeScript's global declarations aligned with the runtime primitives
// and current models without registering a catch-all bundler plugin in this
// watched process.
await generateServerAutoImportTypes()

// Wait for the user's config/*.ts files to land before reading the port.
// Without this, `config.ports?.api` returns the framework default (3008)
// because the user config loader runs in the background and hasn't
// resolved yet. Env var wins so users can override via .env / shell.
await overridesReady
const port = readiness?.bindEphemeral ? 0 : resolveApiPort(process.env.PORT_API, config.ports?.api)
const hostname = devRelayWorker ? '127.0.0.1' : resolveApiHost()

// Regenerate the model + function auto-import manifest when it is missing
// OR when a source has changed under it. Regenerating on every boot (and
// thus every hot-reload cycle) would loop against a watcher on the
// auto-imports directory, which is why this is conditional; keying it on
// "missing" alone was the other extreme, and left projects running a
// manifest that still described files renamed or deleted months earlier.
// initiateImports() handles live updates under the bundler plugin.
//
// Discovery runs FIRST. The barrel now includes the models an installed
// package ships, so building it from a manifest written before the package
// was installed produces a barrel missing them - and the staleness check
// below is what decides whether to rebuild, so it has to be looking at a
// current manifest when it does. Ordered the other way round, `bun add loghq`
// needs two boots before its models resolve.
try {
  const { discoverPackages } = await import('../discover-packages')
  await discoverPackages()
}
catch {
  // A project without the actions package, or an unreadable pantry: the
  // application's own models are unaffected and boot continues.
}

const modelsIndex = path.storagePath('framework/auto-imports/models.ts')
if (!existsSync(modelsIndex) || autoImportsAreStale())
  await generateAutoImportFiles()

// Inject models + framework primitives (Action, response, schema, Auth) onto
// globalThis so user actions can use them without explicit imports, matching
// the "no imports needed" ergonomics of framework default actions.
await injectGlobalAutoImports()

// Say once if app/ shadows a framework security default (a copied Csrf.ts or
// LoginAction.ts no longer receives fixes). Cheap and never throws.
warnShadowedSecurityDefaults()

// Optional app hook: start Typesense (or other search infra) before the API
// serves traffic. Projects using SEARCH_ENGINE_DRIVER=typesense can ship
// `app/Lib/typesense-dev.ts` with `ensureTypesenseRunning()`.
try {
  const typesenseDev = path.appPath('Lib/typesense-dev.ts')
  if (existsSync(typesenseDev)) {
    const mod = await import(typesenseDev)
    if (typeof mod.ensureTypesenseRunning === 'function')
      await mod.ensureTypesenseRunning()
  }
}
catch (err) {
  const { log } = await import('@stacksjs/cli')
  log.warn(`[api:dev] search engine bootstrap skipped: ${(err as Error).message}`)
}

// Boot the user's event listener registry, so a dispatch() inside an action
// (booking:created, payment:succeeded, car:updated, etc.) reaches something.
// `injectGlobalAutoImports()` above already registers what `app/Events.ts` and
// `app/Listeners/` declare; this is the hook an app has overridden if it
// registers listeners of its own, and the registry behind it makes the second
// pass a no-op rather than a second copy of every listener. Wrap in try/catch
// so a missing/broken app/Listener.ts can't crash the API boot.
try {
  const listenerPath = path.appPath('Listener.ts')
  if (existsSync(listenerPath)) {
    const listener = await import(listenerPath)
    if (typeof listener.handleEvents === 'function') {
      await listener.handleEvents()
    }
  }
}
catch (err) {
  const { log } = await import('@stacksjs/cli')
  log.warn(`[api:dev] failed to bootstrap event listeners - dispatched events will be ignored: ${(err as Error).message}`)
}

// Auto-migrate on model edits: keep the dev database in sync with the models
// without a manual `buddy migrate`. Non-destructive changes apply silently;
// destructive ones are logged and left for `buddy migrate`. Opt out with
// STACKS_DEV_AUTO_MIGRATE=0. Wrapped so a watch failure can't crash the API.
try {
  const { startModelMigrationWatcher } = await import('./migrate-watcher')
  startModelMigrationWatcher()
}
catch (err) {
  const { log } = await import('@stacksjs/cli')
  log.debug(`[api:dev] auto-migrate watcher not started: ${(err as Error).message}`)
}

// Enable CORS middleware.
//
// Uses the **Stacks** Cors middleware (defaults/app/Middleware/Cors.ts)
// rather than `bun-router`'s `cors()` default. The bun-router default
// shipped with `Access-Control-Allow-Origin: *` AND
// `Access-Control-Allow-Credentials: true` hardcoded together —
// the canonical "credentials + wildcard" anti-pattern that browsers
// block, and worse, leaked rate-limit / error bodies cross-origin
// regardless of the configured CORS policy. The Stacks middleware
// reads `config.cors` (when defined) or falls back to safe defaults:
// no credentials, no wildcard-with-credentials. See
// stacksjs/stacks#1859 R-1.
// Vendored checkout wins; a node_modules app falls back to @stacksjs/defaults
// (which ships the `app/` scaffold) — see resolveDefaultsCorsPath below.
function resolveDefaultsCorsPath(): string {
  // A published `app/Middleware/Cors.ts` wins — that is what publishing it is
  // for, and dev silently running the stock policy while production runs the
  // published one is a difference nobody finds until it matters.
  const published = path.appPath('Middleware/Cors.ts')
  if (existsSync(published))
    return published

  const vendored = path.frameworkPath('defaults/app/Middleware/Cors.ts')
  if (existsSync(vendored))
    return vendored
  try {
    const pkgJson = Bun.resolveSync('@stacksjs/defaults/package.json', process.cwd())
    return `${pkgJson.replace(/package\.json$/, '')}app/Middleware/Cors.ts`
  }
  catch {
    return vendored
  }
}
// The request inspector, outermost so it times the whole pipeline and can
// expose its header alongside CORS's. Registers nothing unless the debugbar
// is enabled, which it never is in production.
const { installApiDebugbar } = await import('@stacksjs/debugbar')
installApiDebugbar(route)

const corsMod = await import(resolveDefaultsCorsPath())
const corsMiddleware: Middleware = corsMod.default
route.use(corsMiddleware.toRouterHandler())

// Stamp X-Request-ID + start time on the request, then enrich the
// outbound response with the id, Server-Timing, and (for generic 404s) the
// requested path. Mounted at the global level (via route.use) so it
// covers auto-CRUD routes that register OUTSIDE the user route groups in
// routes/api.ts AND the bun-router-internal "no matching route" 404 path
// that bypasses our stacks-router wrappers entirely.
//
// bun-router middleware uses the (request, next) → next() shape — we MUST
// call next() and return its response so the pipeline continues.
const SAFE_REQUEST_ID = /^[a-zA-Z0-9._-]{8,128}$/
route.use(async (request, next) => {
  const inbound = request?.headers?.get?.('x-request-id') || request?.headers?.get?.('X-Request-ID') || ''
  const id = (typeof inbound === 'string' && SAFE_REQUEST_ID.test(inbound))
    ? inbound
    : crypto.randomUUID()
  const stamped = request as typeof request & { _requestId?: string, _startNs?: bigint }
  stamped._requestId = id
  stamped._startNs = process.hrtime.bigint()

  const response = await next()

  // Generic 404s come back as `{success:false, message:'Not Found'}` from
  // bun-router with no path context. Enrich them so debugging client
  // typos / stale SPA caches doesn't require server logs.
  if (
    response
    && response.status === 404
    && (response.headers.get('content-type') || '').includes('json')
  ) {
    try {
      const body = await response.clone().json()
      if (body && (body.message === 'Not Found' || body.error === 'Not Found')) {
        const url = new URL(request.url)
        const enriched = {
          ...body,
          path: url.pathname,
          method: request.method,
          request_id: id,
        }
        const headers = new Headers(response.headers)
        headers.delete('content-length')
        headers.set('X-Request-ID', id)
        return new Response(JSON.stringify(enriched), { status: 404, headers })
      }
    }
    catch { /* malformed JSON — fall through */ }
  }

  return response
})

// Import routes
await route.importRoutes()

// This process answers JSON. Without this it also mounts a GET route for every
// `.stx` under `resources/views` — bun-router finds the directory on its own —
// and serves the whole site on the port whose banner says "API server ready",
// with no stylesheet and with every image 404ing because there is no static
// handling here. The views server renders pages and proxies `/api/**` to this
// process; it is the proxy target, not a second page server. Runs after the
// route files so an app that asked for file routing itself keeps it (#2314).
disableViewRouting(route.bunRouter)

// Start server. Surface EADDRINUSE with a clear message — without this,
// the process exits with a stack trace that mentions `bun.serve` and
// `os` errno, which sends users hunting for the wrong cause when the
// actual fix is "another buddy dev is still running".
//
// `route.serve` resolves once the server is listening, so the banner
// below only prints when the URL is actually reachable. The unified
// `./buddy dev` runner prints its own combined banner; this one is for
// `./buddy dev:api` invoked standalone.
try {
  const server = await route.serve({
    ...serverRequestBodyOptions(config.server?.maxRequestBodySize),
    port,
    hostname,
  })
  // Most terminals turn `http://localhost:3008` into a click-through
  // link; the leading newline gives the previous output room to breathe.
  if (devRelayWorker)
    registerPeerSource(devRelayWorker.wrap(server))
  reportApiReady(server, !devRelayWorker)
}
catch (err: unknown) {
  const errObj = err as { code?: unknown, errno?: unknown, message?: unknown } | null | undefined
  const code = errObj?.code || errObj?.errno
  if (code === 'EADDRINUSE' || String(errObj?.message || '').includes('EADDRINUSE')) {
    console.error(`\n[dev/api] Port ${port} is already in use. Kill the other process and re-run \`./buddy dev\`, or set PORT_API to another port.\n`)
    process.exit(1)
  }
  throw err
}
