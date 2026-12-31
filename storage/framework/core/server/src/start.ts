// Mark as binary mode to prevent auto-registration in routes/api.ts
;(globalThis as { __STACKS_BINARY_MODE__?: boolean }).__STACKS_BINARY_MODE__ = true

// IMPORTANT: Import router package first to ensure it's initialized before routes
import { reportStripeAvailability } from '@stacksjs/payments'
import { appRouteRegistry, assertRouteMiddlewareResolvable, loadRoutes, route, serve } from '@stacksjs/router'
import config from './config-production'
import { injectGlobalAutoImports } from './imports'
import { ensureUpLivenessRoute, installProcessLifecycle, registerServerPulseQueryBridge, resolveServerTimeouts, type StoppableServer } from './lifecycle'
import { serverRequestBodyOptions } from './request-body'

let activeServer: StoppableServer | undefined

// Unified process-level safety net and graceful shutdown (SIGTERM, SIGINT,
// unhandledRejection, uncaughtException). Drains in-flight requests, deferred
// callbacks, router shutdown hooks, and logs before exit.
installProcessLifecycle({
  server: () => activeServer,
  name: 'server',
})

console.log('[START] Application starting...')
console.log('[START] Node version:', process.version)
console.log('[START] Working directory:', process.cwd())
console.log('[START] Environment:', process.env.APP_ENV || 'not set')

// Disable runtime config loading for compiled binary
process.env.SKIP_CONFIG_LOADING = 'true'

console.log('[START] Config loaded:', {
  port: config.server.port,
  host: config.server.host,
  appName: config.app.name,
  appUrl: config.app.url,
})

/*
 * Load routes from the registry, then ORM auto-routes, then start the server.
 *
 * The registry is read at runtime rather than imported five directories up at
 * compile time. `app/Routes.ts` is a manifest of which route files to load,
 * and it is optional — an app whose routes all live in `routes/api.ts` is
 * described completely by the default. As a static import it was mandatory
 * instead: `bun build --compile` resolved it while bundling, so an app without
 * one could not be built at all. Nothing was gained by embedding it, because
 * the route files the registry names are imported through `projectPath()` at
 * runtime regardless.
 */
console.log('[START] Injecting global auto-imports...')
injectGlobalAutoImports()
  .catch((error) => {
    console.warn('[START] Global auto-imports warning:', error instanceof Error ? error.message : String(error))
  })
  .then(() => {
    console.log('[START] Loading routes from registry...')
    return appRouteRegistry()
  })
  .then(loadRoutes)
  .then(async () => {
    console.log('[START] Routes loaded successfully')

    // Load ORM auto-generated routes (model CRUD endpoints)
    // These run after manual routes so routeExists() correctly detects conflicts
    try {
      // Package first, relative second — each resolves in exactly one
      // layout. This file ships as `@stacksjs/server/dist/start.js`, where
      // `../../orm/routes` names a file that is not beside a published package
      // (so every installed app logged "ORM routes skipped" and served no model
      // endpoints); the relative path is what works on an unbuilt checkout of
      // this repository.
      // Held in a variable so the specifier is resolved at runtime: a
      // literal one is resolved while transpiling, and an unresolvable literal
      // fails the module rather than the import.
      const ormRoutesPackage = '@stacksjs/orm/routes'

      try {
        await import(ormRoutesPackage)
      }
      catch {
        await import('../../orm/routes')
      }

      console.log('[START] ORM routes loaded successfully')
    }
    catch (ormError) {
      console.warn('[START] ORM routes skipped:', ormError instanceof Error ? ormError.message : String(ormError))
    }

    // Fail closed at boot (stacksjs/stacks#1957): the compiled binary
    // bypasses route.importRoutes() (and its validation pass), so check
    // here that every middleware alias referenced by a registered route
    // resolves. A typo'd `auth` alias must abort startup — serving the
    // route unprotected is the one unacceptable outcome.
    try {
      await assertRouteMiddlewareResolvable()
      console.log('[START] Route middleware validated')
    }
    catch (middlewareError) {
      console.error('[START] FATAL: unresolvable route middleware - refusing to serve unprotected routes:', middlewareError instanceof Error ? middlewareError.message : String(middlewareError))
      process.exit(1)
    }

    // Say it once here rather than inside the first webhook
    // (stacksjs/stacks#2911). `stripe` is an optional peer, which Bun does
    // not install, so an app can hold a good secret key and a tree with no
    // SDK in it, start clean, pass every health check, and fail on the first
    // billing request. A warning rather than an exit: unlike an unresolvable
    // middleware alias above, this cannot serve anything it should not.
    reportStripeAvailability()

    // Ensure `/up` liveness probe is mounted without clobbering any user-defined `/up`.
    ensureUpLivenessRoute(route)

    // Wire database query telemetry into Pulse when both packages are available.
    await registerServerPulseQueryBridge()

    console.log('[START] Calling serve()...')

    try {
      const serverCfg = config.server as {
        port: number
        host: string
        maxRequestBodySize?: unknown
        idleTimeout?: number
        requestTimeout?: number
        proxyTimeoutMs?: number
      }
      const timeouts = resolveServerTimeouts(serverCfg)
      activeServer = await serve({
        ...serverRequestBodyOptions(serverCfg.maxRequestBodySize),
        idleTimeout: timeouts.idleTimeout,
        port: config.server.port,
        // `hostname`, which is what Bun's serve options declare. This passed
        // `host`, a key nothing reads, so `config.server.host` was discarded
        // and the server always bound to the default interface - and the cast
        // on the options object is what kept that quiet.
        hostname: config.server.host,
      } as Parameters<typeof serve>[0]) as unknown as StoppableServer
      console.log('[START] serve() called successfully')
    }
    catch (error) {
      console.error('[START] ERROR calling serve():', error)
      process.exit(1)
    }
  })
  .catch((error) => {
    console.error('[START] ERROR loading routes:', error)
    process.exit(1)
  })
