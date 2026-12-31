/**
 * Route Loader
 *
 * Loads routes from the route registry with automatic prefixing.
 * The key name becomes the URL prefix; `'web'` is the only key that
 * loads at root (`/`) without a prefix.
 *
 * The `'api'` key auto-prefixes with `/api` so user routes in
 * `routes/api.ts` line up with the rpx proxy forward path
 * (`/api/*` → API server with `stripPrefix: false`). Previously this
 * key was also treated as prefix-free, which produced silent 404s when
 * `routes/api.ts` registered `route.get('/cart/add', ...)` but the
 * proxied request arrived as `/api/cart/add` — see
 * stacksjs/stacks#1835 root cause 4.
 *
 * User routes are loaded FIRST so they always take priority over
 * framework defaults. When bun-router encounters a duplicate route
 * (same method + path), the first registration wins — so user-defined
 * routes naturally override framework routes.
 */

import type { MiddlewareReference } from '@stacksjs/bun-router'
import type { RouteDefinition, RouteRegistry } from './route-types'
import { existsSync } from 'node:fs'
import { log } from '@stacksjs/logging/runtime'
import { route, withFallbackRouteNames } from './stacks-router'

export interface RootMountedAppRoute {
  method: string
  path: string
  /** The registry entry's route file, for the message that names the fix. */
  file: string
}

/**
 * Routes this app registered from its own route files at the document root.
 *
 * Recorded because they are the ones that can silently not exist. The views
 * server forwards `/api/**` and mutating verbs to the API process and answers
 * everything else itself, so a root-mounted `GET` is rendered as a page,
 * found to be no page, and 404s - while the handler that would have answered
 * it sits registered in another process (stacksjs/stacks#2326).
 *
 * Scoped to the app's own files on purpose. The framework registers around a
 * hundred non-`/api` GET routes, and most are reached in a topology of their
 * own: `/dashboard/**` through the dashboard server, `/__routes` on the API
 * process itself. Reporting those would bury the one route the developer just
 * wrote in a list of ninety-nine that are fine.
 */
let rootMountedAppRoutes: RootMountedAppRoute[] | undefined

export function listRootMountedAppRoutes(): readonly RootMountedAppRoute[] {
  return rootMountedAppRoutes ??= []
}

/**
 * Load all routes from the registry
 */
/**
 * What an app's routes are when it has not said otherwise: `routes/api.ts`
 * mounted at `/api`.
 */
export const DEFAULT_ROUTE_REGISTRY: RouteRegistry = { api: 'api' }

/**
 * The app's route registry, from `app/Routes.ts` when the project has one.
 *
 * That file is a manifest of which route files to load and under which
 * prefix. It is not where routes are written — `routes/` is — so an app that
 * only has `routes/api.ts` is described completely by the default above, and
 * should not have to carry a file that says so. Without this, a project with
 * no `app/Routes.ts` did not fall back: the import threw "Cannot find module"
 * and the dashboard never came up, which reads as the app being broken rather
 * than as a file being optional.
 *
 * A file that exists but exports nothing usable falls back too, rather than
 * iterating undefined and failing further from the cause.
 */
export async function appRouteRegistry(): Promise<RouteRegistry> {
  const { projectPath } = await import('@stacksjs/path')
  const file = projectPath('app/Routes.ts')
  if (!existsSync(file))
    return DEFAULT_ROUTE_REGISTRY

  const registry = (await import(file)).default as RouteRegistry | undefined

  if (!registry || typeof registry !== 'object' || Array.isArray(registry) || Object.keys(registry).length === 0) {
    log.debug('[route-loader] app/Routes.ts exports no registry; using the default')
    return DEFAULT_ROUTE_REGISTRY
  }

  return registry
}

export async function loadRoutes(registry: RouteRegistry): Promise<void> {
  // Load user-defined routes FIRST — they take priority over framework defaults.
  // bun-router silently ignores duplicate registrations (same method + path),
  // so whichever registers first wins. This ensures users can override any
  // framework route simply by defining the same path in routes/api.ts.
  for (const [key, definition] of Object.entries(registry)) {
    const config = normalizeDefinition(definition)
    const prefix = config.prefix !== undefined
      ? (config.prefix ? (config.prefix.startsWith('/') ? config.prefix : `/${config.prefix}`) : undefined)
      : (key === 'web' ? undefined : `/${key}`)
    const middleware = normalizeMiddleware(config.middleware)
    log.debug(`[route-loader] Loading: ${config.path} prefix=${prefix || '/'} middleware=[${middleware.join(', ')}]`)

    try {
      // Middleware-only groups still mount at the root. Diff their registrations
      // too, so the views server can report GET routes it would otherwise mask.
      const before = prefix ? undefined : registeredRouteKeys()

      if (prefix || middleware.length > 0) {
        await route.group({
          prefix,
          middleware: middleware.length > 0 ? middleware : undefined,
        }, async () => {
          await importRouteFile(config.path)
        })
      }
      else {
        await importRouteFile(config.path)
      }

      if (before) {
        const file = `routes/${assertSafeRouteName(config.path)}.ts`

        for (const entry of currentRouteTable()) {
          const method = String(entry.method ?? '').toUpperCase()
          const path = String(entry.path ?? '')
          if (!method || !path || before.has(`${method} ${path}`))
            continue
          // The registry names a file relative to routes/, so print the
          // path a reader can actually open.
          const routes = rootMountedAppRoutes ??= []
          routes.push({ method, path, file })
        }
      }
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[Routes] Failed to load route file '${config.path}': ${message}`)
      throw new Error(`Route loading failed for '${config.path}': ${message}`)
    }
  }

  // Load framework default routes AFTER user routes.
  // Any route already registered by the user will cause the framework
  // version to be silently skipped, giving users full override control.
  await loadFrameworkRoutes()
}

/**
 * Load framework default routes via `storage/framework/defaults/bootstrap.ts`.
 *
 * The bootstrap file is the single source of truth for which framework
 * packages participate in route registration. It either imports each
 * package (whose own entry calls `route.register(...)` on import — the
 * service-provider pattern competing frameworks use to let packages
 * self-wire at boot) or registers routes files directly via
 * `route.register(...)`. Adding a new framework package = add a line
 * to bootstrap.ts; the loader stays untouched.
 *
 * Resolved through @stacksjs/path so the same import works whether this
 * package runs from the workspace or from `node_modules/@stacksjs/router/`.
 */
/**
 * The framework's default route files, as selectable bundles.
 *
 * `core` is not listed because it is not optional: it carries the locale
 * cookie and the `/locale/{code}` redirect, and bootstrap registers it
 * unconditionally.
 */
export const DEFAULT_ROUTE_BUNDLES = ['auth', 'dashboard', 'delivery', 'email', 'forms', 'payments', 'storefront'] as const

/**
 * Bundles an app must ask for. Excluded from the implicit default AND from
 * `all`, because both are what an app that said nothing gets: `social` mounts
 * OAuth callback URLs, which are surface for nothing in an app that never
 * configured a provider (stacksjs/stacks#2276). Naming one in
 * `STACKS_DEFAULT_ROUTES` mounts it like any other; bootstrap additionally
 * mounts `social` on its own when a provider is actually configured, so the
 * env var is only needed to force it on or off. `licensing` is the same
 * shape: its routes answer nothing useful without a license signing key, so
 * bootstrap mounts it when `LICENSE_SIGNING_KEY` is set.
 */
export const OPT_IN_ROUTE_BUNDLES = ['social', 'licensing'] as const

export type DefaultRouteBundle = typeof DEFAULT_ROUTE_BUNDLES[number] | typeof OPT_IN_ROUTE_BUNDLES[number]

/** Where {@link loadFrameworkRoutes} leaves the selection for bootstrap.ts. */
export const DEFAULT_ROUTE_BUNDLES_KEY = '__stacksDefaultRouteBundles'

/**
 * Which framework default route bundles this app mounts.
 *
 * `STACKS_SKIP_DEFAULT_ROUTES=1` was a single boolean over a 724-line
 * `dashboard.ts` that bundled auth, password reset, 2FA, storefront
 * cart/checkout, reviews, sitemap, AI and voice together. An app wanting
 * `/login` and 2FA without shipping `Product` or `Coupon` had exactly two
 * options: mount the commerce demo surface, or turn everything off and
 * re-declare the auth routes by hand with the rate limits copied out of
 * framework source. One reporting app took the second and permanently gave up
 * 2FA, sign-out-everywhere and API token management (stacksjs/stacks#2229).
 *
 * `STACKS_DEFAULT_ROUTES=auth` now names the bundles directly.
 *
 * ## Why bundles are not gated on `feature()`
 *
 * The issue asks for `feature('auth')` to mount the auth bundle. It cannot:
 * `feature()` treats a present config object as enabled, and `config/auth.ts`
 * ships in every scaffolded app with `enabled: true`. Gating on it would mount
 * `/login`, `/register`, `/generate-two-factor-secret`, `/logout-all` and
 * `/auth/tokens` in every app that currently runs with `dashboard` off -
 * silently widening the public surface of existing apps on upgrade. An opt-in
 * that is on by default is not an opt-in. So selection is explicit, and the
 * default is exactly what the app got before.
 *
 * Precedence: `STACKS_DEFAULT_ROUTES` wins; then the legacy
 * `STACKS_SKIP_DEFAULT_ROUTES`; then everything.
 *
 * Accepted spellings, so the two variables cannot contradict each other in a
 * surprising way:
 *   - `STACKS_DEFAULT_ROUTES=auth,email` - exactly those bundles
 *   - `STACKS_DEFAULT_ROUTES=none` (or empty) - none, same as the old `=1`
 *   - `STACKS_DEFAULT_ROUTES=all` - everything, same as the old unset
 *   - `STACKS_SKIP_DEFAULT_ROUTES=1` - none. Still supported, still documented.
 *
 * An unknown name is ignored rather than fatal: a typo should cost you the
 * bundle you misspelled, not the whole boot. `unknown` reports them so the
 * caller can warn.
 *
 * ## Actions still resolve when routes do not
 *
 * Worth knowing because it is what made the original failure confusing to
 * diagnose. Turning bundles off stops the framework's ROUTES from being
 * registered; it does not stop its ACTIONS from resolving. A handler
 * referenced by string - `route.post('/login', 'Actions/Auth/LoginAction')` -
 * is still found in `@stacksjs/defaults`, so an app can re-declare a route in
 * `routes/api.ts` and point it at a framework action it never copied into
 * `app/Actions/`. The reporting app's nine hand-written auth routes work
 * exactly this way, which is why they have no files behind them.
 */
export function resolveDefaultRouteBundles(env: NodeJS.ProcessEnv = process.env): Set<DefaultRouteBundle> {
  return resolveDefaultRouteBundlesWithDiagnostics(env).bundles
}

/**
 * {@link resolveDefaultRouteBundles} plus the names it did not recognise, and
 * whether the app named bundles at all.
 *
 * `explicit` matters because it decides who wins against the feature flags. An
 * app that wrote `STACKS_DEFAULT_ROUTES=auth` has said what it wants; the
 * `feature('dashboard')` gate must not then withhold it, or the whole point -
 * mounting auth WITHOUT the dashboard surface - is lost. When nothing is
 * named, the flags gate exactly as they did before.
 */
export function resolveDefaultRouteBundlesWithDiagnostics(
  env: NodeJS.ProcessEnv = process.env,
): { bundles: Set<DefaultRouteBundle>, unknown: string[], explicit: boolean } {
  const all = (): Set<DefaultRouteBundle> => new Set(DEFAULT_ROUTE_BUNDLES)
  const raw = env.STACKS_DEFAULT_ROUTES

  if (raw !== undefined) {
    const names = raw.split(',').map(name => name.trim().toLowerCase()).filter(Boolean)

    if (names.length === 0 || names.includes('none'))
      return { bundles: new Set(), unknown: [], explicit: true }
    if (names.includes('all'))
      return { bundles: all(), unknown: [], explicit: true }

    const bundles = new Set<DefaultRouteBundle>()
    const unknown: string[] = []

    for (const name of names) {
      if ((DEFAULT_ROUTE_BUNDLES as readonly string[]).includes(name)
        || (OPT_IN_ROUTE_BUNDLES as readonly string[]).includes(name)) {
        bundles.add(name as DefaultRouteBundle)
      }
      else {
        unknown.push(name)
      }
    }

    return { bundles, unknown, explicit: true }
  }

  // Legacy wholesale switch. Only `1` ever meant anything, and it still does.
  if (env.STACKS_SKIP_DEFAULT_ROUTES === '1')
    return { bundles: new Set(), unknown: [], explicit: true }

  return { bundles: all(), unknown: [], explicit: false }
}

/**
 * The feature flag that gates each default bundle when an app has not named
 * its bundles. `auth` rides on `dashboard` rather than `auth` for the reason
 * `defaults/bootstrap.ts` gives: `config/auth.ts` ships enabled in every app,
 * so gating on it would widen existing apps' public surface on upgrade.
 */
export const DEFAULT_ROUTE_BUNDLE_FEATURES: {
  readonly auth: 'dashboard'
  readonly dashboard: 'dashboard'
  readonly delivery: 'commerce'
  readonly email: 'email'
  readonly forms: 'forms'
  readonly payments: 'commerce'
  readonly storefront: 'commerce'
} = {
  auth: 'dashboard',
  dashboard: 'dashboard',
  delivery: 'commerce',
  email: 'email',
  forms: 'forms',
  // The payment webhook applies payments and refunds to orders, so it rides
  // with the rest of the commerce surface.
  payments: 'commerce',
  // The cart, checkout and buyer reviews, and the default pages that post to
  // them. Split out of `dashboard` so they follow commerce, not the dashboard.
  storefront: 'commerce',
}

/**
 * The feature names the router asks about, and nothing wider.
 *
 * Spelled as literals rather than as `@stacksjs/config`'s `StacksFeature`, so
 * the router stays free of config. The check still happens: `feature` only
 * fits a `(name: DefaultRouteBundleFeature) => boolean` slot if it accepts
 * every name here, so a gate the router invents that `feature()` does not
 * know fails to compile at each caller. `email` was exactly that, a name only
 * the router knew (stacksjs/stacks#2867).
 */
export type DefaultRouteBundleFeature = typeof DEFAULT_ROUTE_BUNDLE_FEATURES[keyof typeof DEFAULT_ROUTE_BUNDLE_FEATURES]

/** What {@link loadFrameworkRoutes} publishes for bootstrap.ts. */
export interface DefaultRouteBundleSelection {
  bundles: ReadonlySet<DefaultRouteBundle>
  explicit: boolean
}

/**
 * Whether one default bundle mounts, given the selection and its feature flag.
 *
 * An app that NAMED its bundles has already answered the question, so the
 * feature flag does not get a second veto - otherwise `STACKS_DEFAULT_ROUTES=auth`
 * would still be withheld from an app running with `dashboard` off, which is
 * the exact case the variable exists for. When nothing was named, the flag
 * gates as it always did.
 *
 * `defaults/bootstrap.ts` decides with this, and so does the views server
 * when it works out which default pages have routes behind them. One rule in
 * two processes; a copy in each is how they come to disagree.
 */
export function bundleMounts(
  selection: DefaultRouteBundleSelection | undefined,
  bundle: DefaultRouteBundle,
  featureEnabled: boolean,
): boolean {
  if (selection && !selection.bundles.has(bundle))
    return false

  return selection?.explicit ? true : featureEnabled
}

/**
 * The default bundles this app mounts, without mounting anything.
 *
 * For a process that needs the answer but does not own the routes: the views
 * server serves `/login` only when the API process mounts `POST /login`
 * (stacksjs/stacks#2237). `featureEnabled` is `feature` from
 * `@stacksjs/config`, passed in so this stays free of config state; call it
 * after `overridesReady`, for the reason {@link loadFrameworkRoutes} awaits it.
 *
 * `social` is not included. It is opt-in, decided by configured providers,
 * and no default page depends on it alone.
 */
export function mountedDefaultRouteBundles(
  featureEnabled: (name: DefaultRouteBundleFeature) => boolean,
  env: NodeJS.ProcessEnv = process.env,
): Set<typeof DEFAULT_ROUTE_BUNDLES[number]> {
  const selection = resolveDefaultRouteBundlesWithDiagnostics(env)
  const mounted = new Set<typeof DEFAULT_ROUTE_BUNDLES[number]>()

  for (const bundle of DEFAULT_ROUTE_BUNDLES) {
    if (bundleMounts(selection, bundle, featureEnabled(DEFAULT_ROUTE_BUNDLE_FEATURES[bundle])))
      mounted.add(bundle)
  }

  return mounted
}

async function loadFrameworkRoutes(): Promise<void> {
  const { bundles, unknown, explicit } = resolveDefaultRouteBundlesWithDiagnostics()

  for (const name of unknown)
    log.warn(`[Routes] STACKS_DEFAULT_ROUTES lists unknown bundle "${name}" - known bundles are ${DEFAULT_ROUTE_BUNDLES.join(', ')}.`)

  if (bundles.size === 0)
    return

  // Publish the selection for `defaults/bootstrap.ts`, which does the actual
  // per-bundle registration. A module-scoped export would be cleaner, but
  // bootstrap.ts is reached by dynamic import from a path this package
  // resolves at runtime, so there is no import edge to hang it on.
  ;(globalThis as Record<string, unknown>)[DEFAULT_ROUTE_BUNDLES_KEY] = { bundles, explicit }

  try {
    // The gates in bootstrap.ts call `feature()`, which reads the live config
    // proxy. Before `overridesReady` resolves that proxy holds only the
    // framework defaults, so a gate evaluated too early answers with the
    // default instead of the app's own config/<feature>.ts. `serve/api.ts` and
    // `dev/api.ts` already await it before calling in; `buddy route:list` and
    // the lazy first-request load in `handleServerRequest` did not. Awaiting
    // here puts the wait next to the read instead of relying on every caller
    // to remember (stacksjs/stacks#2229).
    try {
      const { overridesReady } = await import('@stacksjs/config')
      await overridesReady
    }
    catch { /* config unavailable; gates fall back to framework defaults */ }

    const { frameworkPath } = await import('@stacksjs/path')
    const bootstrapPath = frameworkPath('defaults/bootstrap.ts')

    if (await Bun.file(bootstrapPath).exists()) {
      await withFallbackRouteNames(() => import(bootstrapPath))
    }
  }
  catch (error) {
    // Framework bootstrap is optional — don't crash if it doesn't exist
    const message = error instanceof Error ? error.message : String(error)

    if (!message.includes('Cannot find module') && !message.includes('MODULE_NOT_FOUND')) {
      console.error(`[Routes] Failed to load framework bootstrap: ${message}`)
    }
  }
}

/**
 * Validate that a route-file name can't escape the `routes/` root.
 *
 * The registry today is author-trusted, but treating it as untrusted
 * at the loader boundary costs nothing and prevents a future "let
 * users register routes" feature from turning into a path-traversal
 * vector. Mirrors `assertSafeHandlerPath` in `stacks-router.ts` so a
 * reviewer can compare the two side-by-side.
 *
 * Checks in order:
 *   1. Null bytes anywhere.
 *   2. URL-encoded characters (`%2e%2e` → `..`) — decoded BEFORE the
 *      traversal check, otherwise an attacker could hide `..` from the
 *      string-contains check by encoding it.
 *   3. Absolute paths (POSIX `/...` and Windows `C:\...`).
 *   4. `..` segments after splitting on either separator (catches
 *      `..\..\..\etc` on Windows registries).
 *
 * stacksjs/stacks#1863 (T-9).
 */
function assertSafeRouteName(routeName: string): string {
  if (typeof routeName !== 'string' || routeName.length === 0)
    throw new Error(`[route-loader] Invalid route path: empty or non-string`)
  if (routeName.includes('\0'))
    throw new Error(`[route-loader] Invalid route path: null byte`)

  let decoded: string

  try {
    decoded = decodeURIComponent(routeName)
  }
  catch {
    throw new Error(`[route-loader] Invalid route path: malformed URL encoding`)
  }

  const cleanPath = decoded.replace(/\.ts$/, '')

  if (cleanPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(cleanPath))
    throw new Error(`[route-loader] Invalid route path: absolute paths not allowed (${cleanPath})`)

  const segments = cleanPath.split(/[/\\]/)
  if (segments.some(s => s === '..'))
    throw new Error(`[route-loader] Invalid route path: '..' segment not allowed (${cleanPath})`)

  return cleanPath
}

/**
 * Import a route file from the routes directory
 */
async function importRouteFile(routeName: string): Promise<void> {
  const cleanPath = assertSafeRouteName(routeName)

  // Resolve `routes/<name>` against the project root via @stacksjs/path so
  // the import works whether this package is loaded from the workspace
  // (`storage/framework/core/router/`) or from `node_modules/@stacksjs/router/`.
  // The relative-path version `../../../../../routes/${cleanPath}` only
  // resolved correctly under the workspace layout.
  const { isCompiledBinary, projectPath } = await import('@stacksjs/path')

  // A compiled binary cannot do this at all, and says so here rather than
  // through whatever the resolver happens to complain about
  // (stacksjs/stacks#2888).
  //
  // A route file loaded off disk resolves its own `import { route } from
  // '@stacksjs/router'` from disk, and inside a `bun build --compile` bundle
  // that fails: measured against this repository, the identical code loads
  // 1178 routes as a script and 0 as a binary, with
  // `Cannot find package '@stacksjs/router' imported from <project>/routes/api.ts`
  // - which reads as a broken install rather than the real cause. It fails the
  // same way from a directory that is no project at all, so there is nothing
  // to fix by moving the binary.
  //
  // Not a guard against reading a foreign project, which was the suspicion
  // this came from: the import cannot succeed, so it cannot succeed against
  // somebody else's routes either. Routes reach a binary by being imported
  // statically, which is what puts them in the bundle.
  if (isCompiledBinary()) {
    throw new Error(
      `[route-loader] Cannot load routes/${cleanPath} from a compiled binary: route files are read from disk at runtime, and a disk file cannot resolve the framework packages it imports from inside the bundle. Import the route file statically (\`import '../routes/${cleanPath}'\`) so it is bundled, or run the app with \`bun\` instead of compiling it.`,
    )
  }

  await import(projectPath(`routes/${cleanPath}`))
}

/**
 * Normalize route definition to object form
 */
function normalizeDefinition(def: string | RouteDefinition): RouteDefinition {
  if (typeof def === 'string') {
    return { path: def }
  }

  return def
}

/**
 * Normalize middleware to array form
 */
function normalizeMiddleware(middleware: MiddlewareReference | MiddlewareReference[] | undefined): MiddlewareReference[] {
  if (!middleware) return []
  if (typeof middleware === 'string') return [middleware]

  return middleware
}

/**
 * The live route table.
 *
 * Reads `route.routes` rather than the middleware registry: the latter only
 * holds routes that registered middleware, so it answers empty for a plain
 * route file.
 */
function currentRouteTable(): Array<{ method?: string, path?: unknown }> {
  return (route as unknown as { routes?: Array<{ method?: string, path?: unknown }> }).routes ?? []
}

/** The table keyed as `METHOD /path`, for diffing one import's effect. */
function registeredRouteKeys(): Set<string> {
  const keys = new Set<string>()
  for (const entry of currentRouteTable())
    keys.add(`${String(entry.method ?? '').toUpperCase()} ${String(entry.path ?? '')}`)
  return keys
}
