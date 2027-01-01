/**
 * Production API Server Entry Point
 *
 * This is the entry point for deploying the Stacks API.
 * Similar to Laravel's public/index.php
 *
 * Deploy with:
 *   - Direct: bun run storage/framework/core/actions/src/serve/api.ts
 *   - Compiled: bun build --compile --minify storage/framework/core/actions/src/serve/api.ts --outfile api-server
 *
 * Environment variables:
 *   - PORT: Server port (default: 3008)
 *   - API_HOST / HOST: Server hostname (default: 0.0.0.0 for production)
 *   - APP_ENV: Environment (production, staging, development)
 */

import type { Middleware } from '@stacksjs/router'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { config, overridesReady } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { appPath, frameworkPath, packagedDefaultsRoot } from '@stacksjs/path'
import { disableViewRouting, readyBeforeListening, registerPeerSource, route } from '@stacksjs/router'
import { serverRequestBodyOptions } from '@stacksjs/server/request-body'
import { ensureDiscoveredPackages } from '../discover-packages'
import { reportApiReady, resolveApiHost } from '../helpers/api-host'
import { installServeRelayWorker, serveRelayPort } from '../helpers/serve-relay-worker'

/**
 * Resolve a file from the scaffold defaults tree.
 *
 * A published userland copy wins first: `buddy publish:middleware Cors` exists
 * so an app can own its CORS policy, and an override that the production API
 * server ignores is the worst of both worlds — the file reads as authoritative
 * and changes nothing. Then a vendored checkout's `storage/framework/defaults`;
 * then the published `@stacksjs/defaults` package (which ships `app/` +
 * `resources/`), which is all a node_modules app has.
 */
function resolveDefaultsFile(rel: string): string {
  if (rel.startsWith('app/')) {
    const published = appPath(rel.slice('app/'.length))
    if (existsSync(published))
      return published
  }

  const vendored = frameworkPath(`defaults/${rel}`)
  if (existsSync(vendored))
    return vendored

  const packaged = packagedDefaultsRoot()
  return packaged ? join(packaged, rel) : vendored
}

// Installed projects load config/*.ts asynchronously. Wait before reading any
// section so production uses the same project config as dev and migrations.
await overridesReady

// Production defaults
const relayPort = serveRelayPort()
const port = relayPort ?? (Number(process.env.PORT) || config.ports?.api || 3008)
const hostname = relayPort ? '127.0.0.1' : resolveApiHost()

log.info(`[Stacks API] Starting server...`)
log.info(`[Stacks API] Environment: ${process.env.APP_ENV || 'development'}`)

// Enable CORS middleware.
//
// We mount the **Stacks** Cors middleware (`defaults/app/Middleware/Cors.ts`)
// rather than `bun-router`'s default `cors()`. The bun-router default
// shipped with `Access-Control-Allow-Origin: *` AND
// `Access-Control-Allow-Credentials: true` hardcoded together — the
// canonical "credentials + wildcard" anti-pattern that browsers
// block, and worse, leaked the rate-limit body cross-origin even
// when the configured CORS policy was restrictive. The Stacks
// middleware reads `config.cors` (when defined) or falls back to
// safe defaults: no credentials, no wildcard with credentials.
// See stacksjs/stacks#1859 R-1.
const corsMod = await import(resolveDefaultsFile('app/Middleware/Cors.ts'))
const corsMiddleware: Middleware = corsMod.default
route.use(corsMiddleware.toRouterHandler())

// Refresh the discovered-package manifest before any of it is read.
//
// `loadDiscoveredRoutes()` reads this manifest during `importRoutes()`, and
// `assertRouteMiddlewareResolvable()` throws for a middleware alias that no
// longer resolves. Discovery used to run only in `buddy dev` and the
// `package:discover` command, and the manifest is gitignored - so this process
// ran whatever a developer's machine happened to leave in the tarball. A
// package installed since that manifest was written contributed nothing here,
// and one uninstalled since could abort the boot.
await ensureDiscoveredPackages()

// The other API entry point does this too (`@stacksjs/server`'s start.ts).
// Both, because an app served by `buddy serve:api` has the same optional-peer
// hole and neither entry reaches the other (stacksjs/stacks#2911).
const { reportStripeAvailability } = await import('@stacksjs/payments')
reportStripeAvailability()

// Put models, jobs and framework primitives on `globalThis` before any route
// file is imported.
//
// Every other entry did this and the production API did not, so an app that
// followed the documented pattern - `await User.find(1)` with no import, which
// `server-auto-imports.d.ts` declares and so typechecks clean - worked under
// `buddy dev` and threw `ReferenceError: User is not defined` once its action
// was served here (stacksjs/stacks#2442). Framework default actions were
// unaffected throughout, because they import their models explicitly.
//
// Before `importRoutes()` for the same reason discovery is: route files pull in
// the actions that read these names at module-evaluation time.
//
// Safe to call unconditionally. It is idempotent, it collects failures and
// warns rather than throwing, and it puts a per-package timeout on every import
// so one slow module cannot hold up a boot.
const { autoImportsAreStale, ensureUpLivenessRoute, generateAutoImportFiles, injectGlobalAutoImports, installProcessLifecycle, isDeployedEnvironment, registerServerPulseQueryBridge, resolveServerTimeouts, warnShadowedSecurityDefaults } = await import('@stacksjs/server')

// Rebuild the barrels when the installed package set moved since they were
// written (stacksjs/stacks#2445).
//
// `storage/framework/auto-imports/*.ts` is COMMITTED and nothing regenerates
// it on the box, so a package added since the last `buddy generate` reached
// production with its routes and migrations working and its models and jobs
// missing from `globalThis` - silent until the first request touching one.
//
// `autoImportsAreStale()` compares the discovery manifest's mtime against the
// barrel's. `deploy` is not a preloader fast command, so the manifest is
// rewritten before the tarball is packed and tar preserves mtimes; on the box
// the comparison is therefore true exactly when the package set moved. It also
// covers restarts, rollbacks and a `bun add` performed on the server, none of
// which a build-time step would catch.
//
// Declarations are deliberately not rewritten: `storage/framework/types declarations`
// describes the tree for editors and `tsc`, nothing at runtime reads it, and a
// release should not diverge from the commit it was built from.
try {
  if (autoImportsAreStale()) {
    log.info('[Stacks API] Installed packages moved since the auto-import barrel was written; rebuilding it.')
    await generateAutoImportFiles({ declarations: false })
  }
}
catch (error) {
  // Warn, never refuse to boot. A server that starts without one package's
  // globals is better than one that does not start at all.
  log.warn(`[Stacks API] Could not refresh the auto-import barrel: ${error instanceof Error ? error.message : String(error)}`)
}

await injectGlobalAutoImports()

// Say once if app/ shadows a framework security default (a copied Csrf.ts or
// LoginAction.ts no longer receives fixes). Cheap and never throws.
warnShadowedSecurityDefaults()

// The request inspector, for `buddy serve` run on a development machine. In
// production this registers nothing: the package answers false before it
// reads its config. A release that predates the package simply has none.
try {
  const { installApiDebugbar } = await import('@stacksjs/debugbar')
  installApiDebugbar(route)
}
catch { /* no debugbar in this install */ }

// Import routes
await route.importRoutes()

// Say which of the app's own root-mounted routes the views server will never
// forward, before this process starts answering. The route is registered here
// and the request is answered there, so a root `GET` that no proxy rule
// matches renders as a page, finds no page, and 404s - with the handler that
// would have answered it sitting in this process, unreached and unmentioned
// (stacksjs/stacks#2326). Best-effort: a diagnostic must never stop a boot.
try {
  const { describeUnforwardableRoutes, resolveApiProxyRules, unforwardableRoutes } = await import('@stacksjs/server')
  const { listRedirectRoutes, listRootMountedAppRoutes } = await import('@stacksjs/router')
  // A root `route.redirect()` is answered by the views server itself, from
  // the map `generate:types` writes, so it needs no proxy rule.
  const redirected = new Set(listRedirectRoutes().map(entry => entry.path))
  const unreachable = unforwardableRoutes(
    listRootMountedAppRoutes().filter(entry => (entry.method === 'GET' || entry.method === 'HEAD') && !redirected.has(entry.path)),
    resolveApiProxyRules((config as { server?: { proxy?: Parameters<typeof resolveApiProxyRules>[0] } }).server?.proxy),
  )
  if (unreachable.length > 0)
    log.warn(describeUnforwardableRoutes(unreachable))
}
catch (error) {
  log.debug(`[Stacks API] Route reachability check skipped: ${error instanceof Error ? error.message : String(error)}`)
}

// This process answers JSON. Without this it also mounts a GET route for every
// `.stx` under `resources/views` — bun-router finds the directory on its own —
// and serves the whole site with no stylesheet and with every image 404ing,
// because there is no static handling here. `buddy serve` renders pages and
// reverse-proxies `/api/**` to this process; it is the proxy target, not a
// second page server. Runs after the route files so an app that asked for file
// routing itself keeps it (#2314).
disableViewRouting(route.bunRouter)

// Ensure `/up` liveness probe is mounted without clobbering any user-defined `/up`.
ensureUpLivenessRoute(route)

// Bridge database queries into Pulse query recording when Pulse is enabled.
await registerServerPulseQueryBridge()

// Start server. `reusePort` (SO_REUSEPORT, Linux) lets a new release's
// instance bind the same port while the old one still serves — the
// overlap ts-cloud's zero-downtime cutover relies on. Enabled for every
// *deployed* environment, whatever its name, each of which cuts over via the
// same templated systemd unit. Buddy-owned workers also
// opt in for Software Update restarts.
const isDeployed = isDeployedEnvironment()
const isManaged = process.env.STACKS_SERVE_WORKER === '1' && typeof process.send === 'function'
const timeouts = resolveServerTimeouts(config.server)

// From the moment this process listens it shares the port with the release it
// replaces. An app whose first answers are slow sets `readyBeforeListenMs` in
// config/health.ts, and the old release answers alone until this one is ready.
if (isDeployed && !relayPort) {
  const waited = await readyBeforeListening()
  if (waited.checks > 0)
    log[waited.ready ? 'info' : 'warn'](`[Stacks API] ${waited.ready ? 'Ready' : 'Not ready, listening all the same'} after ${waited.checks} check${waited.checks === 1 ? '' : 's'} in ${waited.ms} ms`)
}

const server = await route.serve({
  ...serverRequestBodyOptions(config.server?.maxRequestBodySize),
  idleTimeout: timeouts.idleTimeout,
  port,
  hostname,
  reusePort: !relayPort && (isDeployed || isManaged),
} as Parameters<typeof route.serve>[0])

// Graceful drain for the zero-downtime cutover: when systemd stops the
// old release's instance (SIGTERM), stop accepting new connections, let
// in-flight requests finish, drain deferred callbacks, run shutdown hooks,
// close push connection pools, and flush logs within the grace window.
const lifecycle = installProcessLifecycle({
  server: server as { stop?: (closeActiveConnections?: boolean) => unknown },
  name: 'api',
  shutdownTimeoutMs: Number(process.env.SHUTDOWN_GRACE_MS) || 15_000,
})
if (relayPort)
  registerPeerSource(installServeRelayWorker(() => { void lifecycle.shutdown('SIGTERM') }).wrap(server))

reportApiReady(server, false)
log.info(`[Stacks API] Server running at http://${hostname}:${port}`)
