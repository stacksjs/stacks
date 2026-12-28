import { existsSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { clearShownFormFlash, enterRequestScope, feature, installRequestScope } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { siteConfigPath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import type { ServerRenderOptions } from '@stacksjs/types'
import { resolveStxSource } from '@stacksjs/actions'
import { installServeRelayWorker, serveRelayPort } from '@stacksjs/actions/helpers/serve-relay-worker'
import { serverRequestBodyOptions } from '@stacksjs/server/request-body'
import type { EnhancedRequest } from '@stacksjs/router'
import type { ServeServer } from 'bun-plugin-stx/serve'
import { beginRequestCapture, finishRequestCapture } from '@stacksjs/router/request-capture'
import { loopbackOrigin, prewarmOnListen, RENDER_CACHE_LIMIT, renderCacheHost } from './render-prewarm'
import { serveReadyHeader, serveReadyPath } from './serve-readiness'

/**
 * `requestContext` for `<script server>` blocks in `.stx` pages, the same one
 * `dev/views.ts` installs for `buddy dev` (#2232). Without it the global is
 * simply undefined in production, and every cookie-aware or query-aware page
 * (auth and team resolution on the dashboard, filters on monitors and
 * incidents) reads nothing, even for a signed-in request.
 *
 * It reads the request each script runs inside, which `onRequest` below opens
 * a scope for before its first `await`. It used to read process-wide globals
 * instead, stx's `__stxServeContext` mirror and three this file set, and so
 * answered with whichever request had assigned them last. The storefront
 * layout, which stx renders after the page, badged the header with another
 * visitor's cart on 128 of 400 requests with two in flight. See
 * `enterRequestScope` in `@stacksjs/config`.
 */
installRequestScope()

/**
 * Resolve the project's includes directory.
 *
 * A configured `config/stx.ts#partialsDir` wins outright. The convention list
 * below is only a fallback for apps that never set one, and it cannot stand in
 * for the config: the candidates are probed for existence in order, so an app
 * that keeps its includes in `resources/components` but also has an unrelated
 * `resources/partials` directory silently resolved to the wrong one and every
 * `@include` failed with ENOENT at runtime.
 *
 * The configured value is relative to the stx root (`resources`), matching how
 * stx itself reads it, but an app-root-relative path is accepted too so either
 * spelling resolves.
 */
export function resolveUserPartialsPath(cwd: string = process.cwd(), configuredDir?: string): string | undefined {
  if (configuredDir) {
    const configured = [
      join(cwd, 'resources', configuredDir),
      join(cwd, configuredDir),
    ].find(candidate => existsSync(candidate))

    if (configured)
      return configured
  }

  const candidates = [
    'resources/partials',
    'resources/views/partials',
    'partials',
    'resources/components',
  ]

  // A directory that exists but holds no templates loses to one that does.
  // The scaffold ships two sample partials in `resources/partials/`, so a
  // project keeping its own in `resources/views/partials/` had the wrong
  // directory win purely by being listed first, and every `@include('x.stx')`
  // failed with ENOENT in production while the same include worked in dev.
  const existing = candidates.filter(candidate => existsSync(join(cwd, candidate)))
  if (existing.length === 0)
    return undefined

  const populated = existing.find(candidate => containsTemplates(join(cwd, candidate)))
  return join(cwd, populated ?? existing[0]!)
}

/** True when the directory holds at least one `.stx` file, at any depth. */
function containsTemplates(dir: string): boolean {
  try {
    return [...new Bun.Glob('**/*.stx').scanSync({ cwd: dir, onlyFiles: true })].length > 0
  }
  catch {
    return false
  }
}

/**
 * Fast liveness endpoint for Docker/Fly/Railway/Kubernetes healthchecks on the
 * production web server (port 3000) without loading routes or maintenance state.
 */
export function handleProductionLiveness(req: Request): Response | null {
  const method = req.method.toUpperCase()
  if (method !== 'GET' && method !== 'HEAD')
    return null
  const pathname = new URL(req.url).pathname
  if (pathname !== '/up')
    return null
  if (method === 'HEAD')
    return new Response(null, { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
  return Response.json({ ok: true, status: 'up' }, { status: 200, headers: { 'cache-control': 'no-store' } })
}

/**
 * Read `partialsDir` off the app's stx config. Failure is non-fatal: without
 * it {@link resolveUserPartialsPath} falls back to the conventions.
 */
export async function loadStxPartialsDir(cwd: string = process.cwd()): Promise<string | undefined> {
  /*
   * Either filename, because stx itself accepts either.
   *
   * `loadStxConfig` resolves `{ name: 'stx', alias: 'ui' }`, and the Stacks
   * starter produces `config/ui.ts` - so this, looking only for `config/stx.ts`,
   * returned undefined for every scaffolded app and `partialsDir` was
   * unreadable. A probe fallback in `resolveUserPartialsPath` quietly covered
   * for it, which is why nothing ever reported the miss (stacksjs/stacks#2446).
   *
   * `stx.ts` stays first so no app that resolves today resolves differently.
   */
  for (const name of ['stx', 'ui']) {
    const configPath = join(cwd, `config/${name}.ts`)
    if (!existsSync(configPath))
      continue

    try {
      const mod = await import(configPath)
      const dir = mod.default?.partialsDir
      if (typeof dir === 'string' && dir.length > 0)
        return dir
    }
    catch {
      // A malformed config is not this function's problem to report: the
      // config loader surfaces it, and refusing to serve over it would be
      // worse than falling back to the probe.
    }
  }

  return undefined
}

/**
 * `buddy serve` — boot the production HTTP server.
 *
 * Renders the project's STX views (resources/views) via stx-serve and applies
 * the maintenance / coming-soon gate so `APP_COMING_SOON` (and `buddy down` /
 * `buddy coming-soon`) hold every request behind the holding page, with the
 * secret-URL + bypass-cookie escape hatch intact. Configure HOST to set the
 * views listener's bind address; otherwise STX keeps Bun's default.
 *
 * Same-origin `/api/**` requests (and any non-GET/HEAD verb) are
 * reverse-proxied to the API process — mirroring the dev views server — so
 * scaffolded `fetch('/api/...')` calls behave identically in production
 * (stacksjs/stacks#1950). The API runs as a separate process
 * (core/actions/src/serve/api.ts), deployed as a second systemd service via
 * the `api` site in config/cloud.ts. Override `API_URL` when the API lives
 * on another host, or `PORT_API` when only the port differs.
 *
 * This is the entry the Hetzner deploy runs as a systemd service
 * (`bun storage/framework/core/buddy/src/cli.ts serve`).
 */
/**
 * Locate the scaffold-defaults CSRF middleware, the same way the API router
 * does: a vendored checkout has it on disk and wins, a node_modules app has no
 * `storage/framework` at all and resolves the published `@stacksjs/defaults`
 * package instead. Without the fallback the page server silently stops seeding
 * CSRF cookies on exactly the deploy shape that can't be debugged by reading
 * the repo.
 */
function resolveCsrfMiddlewarePath(): string {
  const rel = 'app/Middleware/Csrf.ts'
  const vendored = join(process.cwd(), 'storage/framework/defaults', rel)
  if (existsSync(vendored))
    return vendored

  try {
    const pkgJson = Bun.resolveSync('@stacksjs/defaults/package.json', process.cwd())
    return `${pkgJson.slice(0, pkgJson.lastIndexOf('/'))}/${rel}`
  }
  catch {
    return vendored
  }
}

/**
 * Resolve the same-origin `/api/**` proxy target, or `null` when it cannot be
 * known safely.
 *
 * `API_URL` and `PORT_API` are explicit operator intent and always win. The
 * framework-wide `ports.api` default is only trusted *outside* deployed
 * environments: locally one app owns the machine, so `127.0.0.1:3008` really is
 * its own API. On a deployed box that assumption does not hold — ts-cloud runs
 * many SSR sites side by side, each on its own port, and an unconfigured
 * default resolves to whichever tenant happens to own it.
 *
 * Returning `null` makes the caller answer 502. That is the safe failure: the
 * alternative is proxying authenticated requests into another app's process.
 */

export async function startProductionServer(options?: { port?: string | number, verbose?: boolean }): Promise<void> {
  if (options?.port)
    process.env.PORT = String(options.port)
  process.env.APP_ENV = process.env.APP_ENV || 'production'

  let sourceMapUploads: { stop: () => void } | null = null
  const relayPort = serveRelayPort()
  const relay = relayPort ? installServeRelayWorker(() => { sourceMapUploads?.stop(); process.exit(0) }) : undefined
  const port = relayPort ?? (Number(process.env.PORT) || 3000)
  const hostname = relay ? '127.0.0.1' : process.env.HOST?.trim() || undefined
  const readinessToken = process.env.STACKS_SERVE_READY_TOKEN

  const { config, feature, overridesReady, resolveViewPatterns } = await import('@stacksjs/config')
  await overridesReady

  // A database setting the compliance profile does not allow stops the server
  // here, before it listens, rather than at the first request that queries
  // (stacksjs/stacks#3616). `log.exit` so the reason is written before exit.
  try {
    await (await import('@stacksjs/database')).assertDatabaseTlsAtBoot()
  }
  catch (error) {
    await log.exit(error instanceof Error ? error.message : String(error), ExitCode.FatalError)
  }

  // Before anything reads the manifest. `resolveViewPatterns` appends each
  // discovered package's view roots and `injectGlobalAutoImports` builds the
  // barrel that carries their models, and both are below this line. Discovery
  // previously ran only under `buddy dev`, so a deployed server resolved
  // whatever manifest a developer's machine left in the tarball.
  const { ensureDiscoveredPackages } = await import('@stacksjs/actions')
  await ensureDiscoveredPackages()

  const { allowCspSources, applyResponseHeaders, applyViewSecurityHeaders, assertScopedDomainRoutes, buildStxRequestContext, describeApiProxyRules, describeCanonicalUrlRules, describeRedirectRules, describeRewriteRules, injectGlobalAutoImports, installProcessLifecycle, isDeployedEnvironment, loadRouteRedirects, resolveApiBase, resolveApiProxyRules, resolveCanonicalUrlRules, resolveServerTimeouts, resolveViewSecurityRules, resolveRedirectRules, resolveRewriteRules, runWithViewRequestScopes, viewClientAddress, withIndexingRule } = await import('@stacksjs/server')
  // The one copy of this. It used to be duplicated here verbatim — the shared
  // module was extracted precisely so the dev and production servers could not
  // drift, and then this half kept its own.
  const { resolveDefaultsResources } = await import('@stacksjs/actions/dev/defaults-resources')
  const { stxPageAuthMiddleware } = await import('@stacksjs/auth')
  const { enhanceRequest, loadMiddlewareHandlers, passwordProtection, registerPeerSource, withPasswordProtection } = await import('@stacksjs/router')
  const pageMiddleware = await loadMiddlewareHandlers()

  // The request inspector, for `buddy serve` run on a development machine.
  // Undefined in production, where the package answers before it reads its
  // config, so nothing below mounts: no hook, no endpoint, no script tag.
  let debugbar: import('@stacksjs/debugbar').ViewsDebugbar | undefined
  try {
    debugbar = (await import('@stacksjs/debugbar')).createViewsDebugbar({
      clientAddress: (req, server) => server ? viewClientAddress(req, relay ? relay.wrap(server as ServeServer) : server as ServeServer) : null,
    })
  }
  catch { /* no debugbar in this install */ }
  // Rebuild the barrels when the installed package set moved since they were
  // written (stacksjs/stacks#2445). Same guard as the API entry; see the
  // comment there for why the manifest mtime is the right trigger. Warns
  // rather than throws, and leaves `storage/framework/types declarations` alone.
  try {
    const { autoImportsAreStale, generateAutoImportFiles } = await import('@stacksjs/server')
    if (autoImportsAreStale()) {
      log.info('[server] Installed packages moved since the auto-import barrel was written; rebuilding it.')
      await generateAutoImportFiles({ declarations: false })
    }
  }
  catch (error) {
    log.warn(`[server] Could not refresh the auto-import barrel: ${error instanceof Error ? error.message : String(error)}`)
  }

  await injectGlobalAutoImports()

      // Resolve the stx `serve` implementation.
      //
      // The installed dependency, unless someone asked for a different copy by
      // name. This used to check a hardcoded STX worktree in `~/Code` and the
      // project's `pantry/` directory FIRST, and take either one silently.
      //
      // That made an untracked directory outrank the declared dependency in
      // the production server. It is how stacksjs/stacks#2369 happened: an app
      // on `bun-plugin-stx@0.2.231` served every page through a
      // `pantry/bun-plugin-stx@0.2.76` copy left over from July, which predates
      // the page-response read-back (added in 0.2.219). So `notFound()` and
      // `definePageMeta({ status })` recorded a 404 that nothing read, and a
      // deleted status page answered 200 with its own not-found body - to a
      // crawler, a cache, and a customer's uptime monitor.
      //
      // Nothing about that was visible: no log said which copy had loaded.
      // A stale checkout is now something you opt into, by path, and the
      // server says what it loaded either way.
      const serveSource = resolveStxSource({ value: process.env.BUN_PLUGIN_STX_SRC })
      if (serveSource.kind === 'missing') {
        // `log.exit`, not `log.error` + `process.exit`: the error write is
        // async and `process.exit` does not wait for it, so the one line
        // explaining the refusal is dropped on the way out.
        await log.exit(
          `BUN_PLUGIN_STX_SRC points at ${serveSource.path}, which does not exist. `
          + `Unset it to use the installed bun-plugin-stx.`,
          ExitCode.FatalError,
        )
      }
      const selectedStx = serveSource.kind === 'override'
        ? await import(serveSource.path) as typeof import('bun-plugin-stx/serve')
        : await import('bun-plugin-stx/serve')
      const { serve: stxServe, compileDomainRoutes } = selectedStx
      assertScopedDomainRoutes(config.server?.domains, compileDomainRoutes)
      if (serveSource.kind === 'override')
        log.warn(`Serving views through ${serveSource.path} instead of the installed bun-plugin-stx.`)
      log.debug(`stx serve implementation: ${serveSource.kind === 'override' ? serveSource.path : 'bun-plugin-stx/serve'}`)

      // Pre-resolve the vendored stx module + site/i18n config so `{t:…}`
      // translation tokens and the lang picker render in production exactly
      // like they do under `buddy dev`.
      const stxModule = await resolveVendoredStxModule()
      const { site: siteConfig, i18n: i18nConfig } = await loadStxSiteConfig()

      const userViewsPath = 'resources/views'
      // Framework fallback resources (default views/layouts/components). A
      // vendored checkout has them at storage/framework/defaults; an app that
      // consumes the framework from node_modules gets them from the published
      // @stacksjs/defaults package. Vendored wins so behaviour is unchanged.
      const defaultsResources = resolveDefaultsResources()
      const defaultViewsPath = join(defaultsResources, 'views')
      const userLayoutsPath = existsSync('resources/views/layouts') ? 'resources/views/layouts' : 'resources/layouts'
      // Same override-by-name rule as layouts: the app's directory wins, the
      // framework defaults sit behind it. Both scaffold locations are checked,
      // matching how userLayoutsPath picks its own.
      const userComponentsPath = existsSync('resources/views/components')
        ? 'resources/views/components'
        : 'resources/components'
      const userPartialsPath = resolveUserPartialsPath(process.cwd(), await loadStxPartialsDir())

      // Same-origin API target. Scaffolded client code fetches relative
      // `/api/...` URLs (dashboard stores, CartDrawer, the coming-soon
      // subscribe form), which the dev server reverse-proxies to the API
      // process — production must do the same or every login and form
      // POST 404s on stx-serve (stacksjs/stacks#1950).
      //
      // The target must be resolved *explicitly* in a deployed environment.
      // `127.0.0.1:<default>` is not "my API" on a shared box — it is whichever
      // tenant bound that port first. Several SSR sites legitimately share one
      // instance (see SiteConfig.port), so falling back to the framework-wide
      // default silently forwards this app's `/api/**` traffic — session
      // cookies, login POSTs, form bodies — into a *different* tenant's
      // process. Fail closed instead: a 502 with an actionable log beats
      // misdelivering a visitor's credentials to a stranger.
      const apiBase = resolveApiBase(config.ports?.api)

      // Which of the framework's default views this app serves (#2237). Must
      // resolve identically to `dev/views.ts` — hence the shared helper rather
      // than a second copy of the rule — or an app opts a demo route out in dev
      // and still ships it.
      //
      // Unset serves only the default views whose route bundle the API
      // process mounts: /login where POST /login is a route, /cart where the
      // storefront routes are. Decided from the same env and feature flags
      // bootstrap.ts mounts from, after `overridesReady` above.
      const { mountedDefaultRouteBundles } = await import('@stacksjs/router')
      const viewPatterns = resolveViewPatterns(
        userViewsPath,
        defaultViewsPath,
        (config)?.ui?.defaultViews,
        undefined,
        undefined,
        mountedDefaultRouteBundles(feature),
      )

      for (const name of viewPatterns.missing)
        log.warn(`ui.defaultViews lists "${name}", which does not exist under ${defaultViewsPath} - ignoring.`)
      if (viewPatterns.withheld.length > 0)
        log.info(`Default views without a mounted route bundle behind them, not served: ${viewPatterns.withheld.join(', ')}`)

      // Same rules the dev server uses, so a route reachable under `buddy dev`
      // is reachable under `buddy serve` (stacksjs/stacks#2230). Resolved here
      // rather than per request: config loads asynchronously, and the answer
      // must not depend on how far boot had progressed.
      const apiProxyRules = resolveApiProxyRules(config.server?.proxy, { viewsDir: userViewsPath })
      const { resolveAppOwnedResetPaths } = await import('@stacksjs/server')
      const ownedResetPaths = resolveAppOwnedResetPaths(userViewsPath)
      if (apiProxyRules.paths.length > 0 || apiProxyRules.prefixes.length > 1)
        log.info(`API proxy: ${describeApiProxyRules(apiProxyRules)}`)

      // `route.redirect()` page paths from routes/, then config/server.ts, which wins a clash.
      const redirectRules = resolveRedirectRules({ ...await loadRouteRedirects(), ...config.server?.redirects })
      if (redirectRules.size > 0)
        log.info(`Redirects: ${describeRedirectRules(redirectRules)}`)

      // One URL per page: `app.redirectUrls` hosts and `server.trailingSlash`.
      const canonicalRules = resolveCanonicalUrlRules({ appUrl: config.app?.url, redirectUrls: config.app?.redirectUrls, trailingSlash: config.server?.trailingSlash })
      const canonicalSummary = describeCanonicalUrlRules(canonicalRules)
      if (canonicalSummary)
        log.info(`Canonical URLs: ${canonicalSummary}`)

      const rewriteRules = resolveRewriteRules(config.server?.rewrites)
      if (rewriteRules.size > 0)
        log.info(`Rewrites: ${describeRewriteRules(rewriteRules)}`)

      const libraryConfig = config.library
      const hostedLibraryHandler = libraryConfig?.packages?.some(pkg => pkg.hosted?.retainRevisions)
        ? await (async () => {
            const { normalizeLibraryPackages } = await import('@stacksjs/actions/library/packages')
            const { createHostedLibraryHandler } = await import('@stacksjs/actions/library/hosted-retention')
            const packages = normalizeLibraryPackages(libraryConfig)
              .flatMap(pkg => pkg.hosted?.retainRevisions ? [{ name: pkg.name, hosted: pkg.hosted }] : [])
            return createHostedLibraryHandler(process.cwd(), join(process.cwd(), 'storage/hosted-libraries'), packages)
          })()
        : undefined

      // /sitemap.xml and /robots.txt, generated from the views. The same
      // handler `buddy dev` uses, cached here because views only change with a
      // deploy, which restarts this process; the TTL is for
      // `seo.sitemap.entries()`, which may read rows that change without one.
      const { createSiteSeoHandler, describeSeoAtBoot } = await import('@stacksjs/actions/seo')
      const headerRules = withIndexingRule(config.server?.headers, config.app?.seo?.index)
      const seoOptions = { root: process.cwd(), seo: config.app?.seo, appUrl: config.app?.url }
      const siteSeo = createSiteSeoHandler({ ...seoOptions, cacheTtlMs: 10 * 60 * 1000 })
      for (const note of await describeSeoAtBoot(seoOptions).catch(() => []))
        log.warn(note)

      const cacheConfig = config.server?.cache
      const renderVary = cacheConfig?.renderVary ?? 'request'
      // A cache shared between visitors is worth filling before they arrive,
      // so it is warmed unless the app says not to. A per-request cache
      // (`request`) never is: no visitor would ever get a warmed entry.
      const prewarmRenders = !!cacheConfig?.renders && renderVary !== 'request' && cacheConfig.prewarm !== false
      // More than one host means the host is part of what a page is.
      const multiHost = !!(config as { sites?: { enabled?: boolean } }).sites?.enabled
        || Object.keys(config.server?.domains ?? {}).length > 0
      const sitesModule = multiHost ? await import('@stacksjs/sites') : undefined
      const documentCacheControl = buildDocumentCacheControl(cacheConfig?.documents)
      if (cacheConfig?.renders)
        log.info(`Render cache: on, keyed by ${renderVary}${prewarmRenders ? ', warmed from the sitemap at boot' : ''}`)
      if (documentCacheControl)
        log.info(`Document cache: ${documentCacheControl}`)

      // Resolved at boot for the same reason (stacksjs/stacks#2325).
      let embeddableRules = resolveViewSecurityRules(config.server?.security, config.app?.url)
      // The analytics tag `injectHead` adds is the framework's own, so the
      // page policy the framework writes allows its script and its beacon on
      // the paths that get it. Mirrors `buddy dev`.
      const analyticsConfig = (config as { analytics?: import('@stacksjs/types').AnalyticsConfig }).analytics
      if (embeddableRules.csp && analyticsConfig?.injectHead) {
        const { analyticsCspSources, injectsAnalyticsHead } = await import('@stacksjs/analytics')
        embeddableRules = allowCspSources(embeddableRules, analyticsCspSources(analyticsConfig), {
          applies: pathname => injectsAnalyticsHead(analyticsConfig, pathname),
          what: 'the analytics tag injectHead adds',
        })
      }
      const monitoringConfig = (config as { monitoring?: import('@stacksjs/types').MonitoringConfig }).monitoring
      const browserBugHqMod = monitoringConfig?.browser?.bughq
        ? await import('@stacksjs/error-handling/browser-bughq')
        : null
      // Before the first render, so stx keeps what the maps are made from.
      if (browserBugHqMod && isDeployedEnvironment()) {
        const { startServedSourceMapUploads } = await import('@stacksjs/error-handling/served-source-maps')
        sourceMapUploads = startServedSourceMapUploads(monitoringConfig, { log })
      }
      if (embeddableRules.csp && browserBugHqMod && monitoringConfig) {
        embeddableRules = allowCspSources(
          embeddableRules,
          browserBugHqMod.browserMonitoringCspSources(monitoringConfig, { onWarning: message => log.warn(message) }),
          {
            applies: pathname => browserBugHqMod.injectsBrowserMonitoringHead(monitoringConfig, pathname),
            what: 'the browser BugHQ error-reporting script',
          },
        )
      }
      if (embeddableRules.paths.length > 0 || embeddableRules.prefixes.length > 0)
        log.info(`Frameable by other origins: ${[...embeddableRules.paths, ...embeddableRules.prefixes].join(' ')}`)

      const timeouts = resolveServerTimeouts(config.server)
      let activeProductionServer: { stop?: () => unknown } | undefined
      if (!relay) {
        installProcessLifecycle({
          server: () => activeProductionServer,
          name: 'production-views',
          onShutdown: () => sourceMapUploads?.stop(),
        })
      }

      log.info(`Starting production server on port ${port}...`)

      // stxServe stays pending while listening. Start the probe beside it.
      const prewarm = prewarmRenders ? prewarmOnListen({ origin: loopbackOrigin(port, hostname), multiHost }) : undefined
      void prewarm?.result.then((result) => {
        if (!result) {
          log.warn('Render cache prewarm could not reach this worker.')
          return
        }
        const { warmed, failed, total, ms } = result
        if (total > 0)
          log.info(`Render cache warmed: ${warmed} of ${total} sitemap pages in ${ms} ms${failed ? ` (${failed} left for their first visitor)` : ''}`)
      }).catch(error => log.warn(`Render cache prewarm failed: ${error instanceof Error ? error.message : error}`))

      const stxServeOptions: Parameters<typeof stxServe>[0] & Record<string, unknown> = {
        ...serverRequestBodyOptions(config.server?.maxRequestBodySize),
        idleTimeout: timeouts.idleTimeout,
        patterns: viewPatterns.patterns,
        exclude: viewPatterns.exclude,
        hostname,
        port,
        // Never silently drift off the configured port: the reverse
        // proxy/gateway routes to exactly this port, so stx's fallback bind
        // on port+1 would serve nothing. Fail loudly instead (systemd
        // restarts / the deploy health gate catches it).
        autoIncrementPort: false,
        // SO_REUSEPORT (stx >= 0.2.81): lets the next release's instance
        // bind the same port while this one still serves — the overlap
        // ts-cloud's zero-downtime cutover needs. Enabled for every *deployed*
        // environment, whatever its name, since each runs via
        // the same templated systemd unit + health-gate handoff where the new
        // release must bind the port before the old one is stopped. Off for
        // direct local entrypoints. Buddy-owned workers also opt in so their
        // replacement can listen before the old worker drains.
        reusePort: !relay && (Boolean(readinessToken) || isDeployedEnvironment()),
        // The APP's components, with the framework's behind them.
        //
        // This was `join(defaultsResources, 'components')` — the framework
        // defaults passed as THE components directory, with the app's own
        // never consulted. An app that had written its own NativeAppShell.stx
        // still rendered the framework's copy, and the symptom pointed
        // nowhere near the cause: the framework file's relative includes
        // resolved against the defaults tree, so the page came back with
        // ENOENT banners naming a directory the author had never written a
        // path to, where its header, nav, and footer should have been.
        //
        // Layouts three lines down always had this right. Components did not,
        // because stx had no component-side fallback until 0.2.230.
        componentsDir: userComponentsPath,
        fallbackComponentsDir: join(defaultsResources, 'components'),
        layoutsDir: userLayoutsPath,
        // Omit the override only when the app has no Stacks include directory,
        // allowing bun-plugin-stx to fall back to its own project config.
        ...(userPartialsPath && { partialsDir: userPartialsPath }),
        fallbackLayoutsDir: join(defaultsResources, 'layouts'),
        fallbackPartialsDir: defaultViewsPath,
        quiet: options?.verbose !== true,
        // Declared in `config/server.ts#cache`; stx's own defaults (no cache)
        // stand when nothing is declared.
        ...(cacheConfig?.renders && {
          renderCache: true,
          renderCacheLimit: RENDER_CACHE_LIMIT,
          renderCacheVary: cacheConfig.renderVary ?? 'request',
          // A cache shared between visitors (`source`, `url`) holds nothing
          // of theirs in its key, so the request says who is not anonymous.
          renderCacheSkip: carriesVisitorState,
          // The host a per-address entry belongs to. Behind the gateway the
          // Host header names the upstream, so a single-site app leaves the
          // host out and a multi-site one uses the trusted visitor host.
          renderCacheHost: renderCacheHost(multiHost, request => sitesModule!.requestHost(request.headers, sitesModule!.sitesOptions())),
        }),
        // `config/server.ts#render`. Unset keys leave stx's defaults.
        ...renderAdmissionOptions(config.server?.render),
        ...(stxModule ? { stxModule } : {}),
        ...(i18nConfig ? { i18n: i18nConfig } : {}),
        ...(siteConfig?.url ? { site: siteConfig } : {}),
        // `config/server.ts#domains`: hosts whose home page is a page of the
        // site, routed by stx itself so the page and its params are the ones
        // its own path would give.
        ...(config.server?.domains && { domains: config.server.domains }),
        // Override stx-serve's built-in `auth`/`guest` gate, which only
        // checks that the cookie EXISTS — `document.cookie = 'auth-token=x'`
        // satisfied it (stacksjs/stacks#2274). These validate the token like
        // a bearer. Mirrors the dev views server so a page gated under
        // `buddy dev` is gated identically under `buddy serve`.
        middleware: {
          ...pageMiddleware,
          ...stxPageAuthMiddleware(),
        },
        prepareMiddlewareRequest: (request: Request) => enhanceRequest(request as EnhancedRequest),
        // A page's ambient `ip`: the address trusted proxies vouch for, not
        // the proxy's own (stx >= 0.2.373).
        clientAddress: (req: Request, server?: ServeServer) => server ? viewClientAddress(req, relay ? relay.wrap(server) : server) : null,
        // Maintenance / coming-soon gate runs first so it intercepts every
        // request. The gate allowlists `/coming-soon`, the secret bypass URL,
        // and static assets, so the holding page renders and visitors with a
        // valid bypass cookie pass through.
        onRequest: async (req: Request, server?: ServeServer) => {
          if (server)
            activeProductionServer ??= server as { stop?: () => unknown }

          if (readinessToken && req.method === 'HEAD' && req.headers.get(serveReadyHeader) === readinessToken
            && new URL(req.url).pathname === serveReadyPath) {
            passwordProtection()?.trust(req)
            return new Response(null, { status: 204, headers: { [serveReadyHeader]: readinessToken } })
          }

          const liveness = handleProductionLiveness(req)
          if (liveness)
            return liveness

          const warmupProbe = prewarm?.acceptProbe(req, server)
          if (warmupProbe) {
            passwordProtection()?.trust(req)
            return warmupProbe
          }

          // The server names each request's socket peer, which is what
          // `clientAddress()` - the maintenance allow-list, the peer appended
          // when proxying to the API - starts from. Without it every
          // forwarding header is believed, and a client that reaches this port
          // directly writes its own.
          if (server)
            registerPeerSource(relay ? relay.wrap(server) : server)

          // A password-protected environment, before anything can answer.
          // The warm-up renders are this process's own.
          const protection = passwordProtection()
          if (protection && prewarm?.isRequest(req))
            protection.trust(req)
          else if (protection) {
            const refused = protection.onRequest(req, { views: true })
            if (refused)
              return refused
          }

          // Before any `await`, as the request scope below. Answers
          // `/__debugbar/**` itself. Undefined in production.
          const inspected = debugbar?.onRequest(req, server)
          if (inspected)
            return inspected

          beginRequestCapture(req)
          // First, before any `await`: this request's scope for its
          // server scripts (see `installRequestScope()` above).
          const snapshot = enterRequestScope(req)

          return await runWithViewRequestScopes(req, async () => {
            const { maintenanceGate, isApiBoundRequest: isApiBound, passwordResetPageGate, proxyErrorResponse, proxyToBackend, redirectLocalePrefix, resolveCanonicalUrl, resolveRedirect, resolveRewrite } = await import('@stacksjs/server')
            const gated = await maintenanceGate(req)
            if (gated)
              return gated

            const url = new URL(req.url)

            // Never serve JavaScript/CSS source maps publicly in production (stacksjs/stacks#3727).
            if (url.pathname.toLowerCase().endsWith('.map'))
              return new Response('Not Found', { status: 404, headers: { 'Cache-Control': 'no-store' } })

            if (browserBugHqMod) {
              const monitoringScript = browserBugHqMod.handleBrowserBugHqScriptRequest(req, monitoringConfig)
              if (monitoringScript)
                return monitoringScript
            }

            // One URL per page (a redirect host, a trailing slash), before the
            // declared redirects. Identical placement to the dev views server.
            const canonical = resolveCanonicalUrl(req, canonicalRules)
            if (canonical)
              return canonical

            // Declared redirects from `config/server.ts`. After the maintenance
            // gate (a site being down outranks a URL having moved) and before
            // everything else, so a legacy path never needs a stub page to
            // bounce off. Identical placement to the dev views server.
            const redirected = resolveRedirect(url, redirectRules, req.headers, { localePrefix: redirectLocalePrefix(req.headers, i18nConfig?.defaultLocale) })
            if (redirected)
              return redirected

            // Gate password-reset views server-side so unauthenticated visitors
            // without a verified reset token are redirected to /login before
            // any reset-password HTML is rendered.
            const resetGated = await passwordResetPageGate(req, url, { apiBase, timeoutMs: timeouts.proxyTimeoutMs, ownedPaths: ownedResetPaths })
            if (resetGated)
              return resetGated

            // Declared rewrites. A path the API owns under another name is
            // answered here rather than redirected, so the URL the client asked
            // for is the URL it gets — which for a sitemap or a feed is the
            // whole point of putting it at the root.
            const rewritten = resolveRewrite(url.pathname, rewriteRules)
            if (rewritten) {
              if (!apiBase) {
                log.error(`No API target configured for ${url.pathname} (rewritten to ${rewritten}); refusing to proxy.`)
                return proxyErrorResponse(req, 502, 'Upstream backend is unavailable.')
              }

              try {
                const target = new URL(`${rewritten}${url.search}`, url.origin)
                return await proxyToBackend(new Request(target, req), apiBase, undefined, req, { timeoutMs: timeouts.proxyTimeoutMs })
              }
              catch (error) {
                if (req.signal.aborted)
                  return new Response(null, { status: 499 })
                log.error(`Rewrite of ${url.pathname} to ${rewritten} failed: ${(error as Error).message}`)
                return proxyErrorResponse(req, 502, 'Upstream backend is unavailable.')
              }
            }

            // After rewrites, as in `buddy dev`: an app that serves its own
            // sitemap from the API keeps doing so.
            const seoFile = await siteSeo(req)
            if (seoFile)
              return seoFile

            // Mirror the dev server's API forwarding: `/api/**`, any mutating
            // verb, and anything `config/server.ts` adds under `proxy` belong to
            // bun-router, never stx-serve.
            // /docs is deliberately NOT proxied — in production it is a
            // server-static site routed by the rpx gateway, not a dev server.
            if (isApiBound(req, url.pathname, apiProxyRules)) {
              if (!apiBase) {
                log.error(
                  `No API target configured for ${url.pathname}. This app shares its host with other `
                  + `deployments, so there is no safe default port to guess - refusing to proxy. Set `
                  + `PORT_API (or API_URL) for this site, and deploy an \`api\` site on its own port.`,
                )
                return proxyErrorResponse(req, 502, 'Upstream backend is unavailable.')
              }

              try {
                return await proxyToBackend(req, apiBase, undefined, req, { timeoutMs: timeouts.proxyTimeoutMs })
              }
              catch (error) {
                if (req.signal.aborted)
                  return new Response(null, { status: 499 })
                log.error(`API proxy to ${apiBase} failed: ${(error as Error).message}`)
                return proxyErrorResponse(req, 502, 'Upstream backend is unavailable.')
              }
            }

            const retainedAsset = await hostedLibraryHandler?.(req, url.pathname)
            if (retainedAsset)
              return retainedAsset

            // stx-native blog: /blog and /blog/<slug> render as stx pages, but
            // the feed + sitemap are served from content/blog markdown here (no
            // BunPress). HTML paths return null and fall through to stx.
            if (existsSync(join(process.cwd(), 'resources/views/blog.stx'))) {
              const { renderBlogFeed } = await import('@stacksjs/actions/blog')
              const feed = await renderBlogFeed(req)
              if (feed)
                return feed
            }

            // First-party pageviews: fire-and-forget, gated on config; a
            // failed insert loses one statistic and never a render. Mirrors
            // the dev views server.
            if ((config as { analytics?: { capturePageviews?: boolean } }).analytics?.capturePageviews && !prewarm?.isRequest(req)) {
              void import('@stacksjs/analytics').then(({ recordPageview }) => recordPageview(req)).catch(() => {})
            }

            // Populate STX template context (`auth`, `csrf`, `errors`, `old`, `env`)
            // onto the request snapshot for `<script server>` blocks and views.
            const stxContext = await buildStxRequestContext(req)
            ;(snapshot as unknown as Record<string, unknown>).stxContext = stxContext
            ;(req as unknown as Record<string, unknown>)._stxContext = stxContext

            // Multi-site: resolve the Host into a site once per request. Behind
            // rpx the original host arrives on X-Forwarded-Host. Mirrors the dev
            // views server; gated on config so single-site apps skip the import.
            if ((config as { sites?: { enabled?: boolean } }).sites?.enabled) {
              const sites = await import('@stacksjs/sites')
              // The host the site was resolved for is the one a page reads too:
              // behind a proxy the Host header names the upstream, not the visitor's address.
              const siteHost = sites.requestHost(req.headers, sites.sitesOptions())
              const resolved = await sites.resolveSiteByHost(siteHost)
              sites.setCurrentSite(resolved)
              snapshot.site = sites.toSiteSnapshot(resolved)
              if (siteHost)
                snapshot.siteHost = siteHost
            }

            return undefined
          })
        },

        // Seed the CSRF double-submit cookie on safe-method page responses.
        //
        // The API router already seeds it, but pages are rendered HERE, and a
        // browser only ever loads a page first. So a visitor who opened
        // /login and submitted the form had no cookie to echo, and the
        // default-on CSRF middleware rejected the POST with 403 — sign-in was
        // impossible for anyone whose first request wasn't an API GET. The
        // token has to ride the HTML that carries the form.
        onResponse: withPasswordProtection(async (req: Request, response: Response) => {
          // Every exit below goes through this, so the bar records the
          // headers the browser receives. A no-op without a debugbar. The bar
          // answers with a promise when it has to decompress a body to inject
          // itself; each exit returns this from an async function, which waits.
          const inspect = (finished: Response | undefined): Response | Promise<Response> | undefined =>
            debugbar?.onResponse(req, finished ?? response) ?? finished
          const method = req.method.toUpperCase()
          const safeMethod = method === 'GET' || method === 'HEAD'
          let current = response
          // Only where the CMS tree can exist: `sites` on and the cms bundle on.
          // The cms migrations are gated on the feature, so with it off there
          // is no `pages` table, and every 404 queried one anyway.
          if (current.status === 404 && safeMethod && (config as { sites?: { enabled?: boolean } }).sites?.enabled && feature('cms')) {
            try {
              const { cmsNotFoundFallback } = await import('@stacksjs/cms')
              const cmsResponse = await cmsNotFoundFallback(req)
              if (cmsResponse)
                current = cmsResponse
            }
            catch (error) {
              log.debug(`CMS fallback skipped: ${(error as Error).message}`)
            }
          }

          // The analytics tag in each page's head, when config/analytics.ts asks
          // for it (`injectHead`). Before the headers below, so they see the
          // body the browser gets. Mirrors `buddy dev`.
          if ((config as { analytics?: { injectHead?: boolean } }).analytics?.injectHead) {
            const { injectAnalyticsHead } = await import('@stacksjs/analytics')
            current = await injectAnalyticsHead(req, current, (config as { analytics?: import('@stacksjs/types').AnalyticsConfig }).analytics, { onWarning: message => log.warn(message) }) ?? current
          }

          if (browserBugHqMod) {
            current = await browserBugHqMod.injectBrowserMonitoringHead(req, current, monitoringConfig, { onWarning: message => log.warn(message) }) ?? current
          }

          // Stamp the selected response, including CMS replacements and errors.
          const securityResponse = applyViewSecurityHeaders(req, current, embeddableRules)
          const secured = applyResponseHeaders(req, securityResponse ?? current, headerRules)
            ?? securityResponse ?? (current === response ? undefined : current)
          if (!safeMethod) {
            finishRequestCapture(req, secured ?? response)
            return inspect(secured)
          }

          // A page that showed a refused form's messages has shown them: the
          // cookie that carried them goes with this response. Before the
          // cache header below, which never shares a document that sets one.
          let finished: Response | undefined = secured
          const shown = clearShownFormFlash(req, finished ?? response, config.app?.key)
          if (shown !== (finished ?? response))
            finished = shown

          // Apply declared document caching before CSRF seeding so anonymous
          // shareable HTML pages receive `Cache-Control: public, ...` and
          // `seedCsrfCookieIfMissing` skips `Set-Cookie` via
          // `responseDeclaresShared` instead of defeating shared caching on
          // every first visit.
          if (documentCacheControl) {
            const cached = applyDocumentCacheControl(req, finished ?? response, documentCacheControl)
            if (cached !== (finished ?? response))
              finished = cached
          }

          try {
            const { seedCsrfCookieIfMissing } = await import(resolveCsrfMiddlewarePath())
            const minted = (req as { _stxContext?: { csrf?: string } })._stxContext?.csrf
            finished = (await seedCsrfCookieIfMissing(req, finished ?? response, minted)) ?? finished
          }
          catch (error) {
            // Never fail a page render over a cookie — the CSRF middleware
            // still rejects unsafe requests, so this is fail-closed.
            log.debug(`CSRF cookie seeding skipped: ${(error as Error).message}`)
          }

          finishRequestCapture(req, finished ?? response)
          return inspect(finished)
        }),
      }
      await stxServe(stxServeOptions)

  log.success(`Production server listening on http://0.0.0.0:${port}`)
}

/**
 * The `Cache-Control` a document gets, or undefined when none was declared.
 *
 * `public` is deliberate: the point of declaring this is to let a shared cache
 * — a CDN, the edge in front of the origin — serve the document, and
 * {@link applyDocumentCacheControl} is what keeps that safe.
 */
export function buildDocumentCacheControl(
  documents?: { maxAge?: number, staleWhileRevalidate?: number },
): string | undefined {
  if (!documents)
    return undefined

  const maxAge = Number(documents.maxAge ?? 0)
  if (!Number.isFinite(maxAge) || maxAge <= 0)
    return undefined

  const stale = Number(documents.staleWhileRevalidate ?? 0)
  const parts = [`public`, `max-age=${Math.floor(maxAge)}`]
  if (Number.isFinite(stale) && stale > 0)
    parts.push(`stale-while-revalidate=${Math.floor(stale)}`)

  return parts.join(', ')
}

/**
 * Does this request belong to a signed-in visitor?
 *
 * A page rendered for someone in particular must never be handed to a shared
 * cache, and the response alone cannot always say so — an app that keeps its
 * session in `localStorage` sends no cookie back, and one that reuses an
 * existing session sets none either. So the REQUEST is what decides.
 *
 * The CSRF cookie is excluded deliberately: it is a double-submit token every
 * visitor gets, signed in or not, and treating it as a session would make
 * every page uncacheable for everybody — which is exactly the state this is
 * here to fix.
 */
export function isAuthenticatedRequest(request: Request): boolean {
  if (request.headers.get('authorization'))
    return true

  const cookie = request.headers.get('cookie') || ''
  if (!cookie)
    return false

  return cookie
    .split(';')
    .map(part => part.trim().split('=')[0]?.toLowerCase() ?? '')
    .some(name => name !== '' && !name.includes('csrf') && /session|auth|token|remember/.test(name))
}

/**
 * Could the page for this request be about its visitor?
 *
 * Asked before a render is taken from, or kept in, a cache that visitors
 * share (`cache.renderVary` of `source` or `url`). It is deliberately wider
 * than `isAuthenticatedRequest`: that one names cookies that look like a
 * session, and a page can also render from cookies that do not - a refused
 * form's messages and old input, the coming-soon bypass, whatever an app sets
 * for itself. So any cookie counts, except the CSRF double-submit token,
 * which every visitor carries from their first page and which no page
 * renders. Counting it would mean only a visitor's very first request could
 * ever be answered from the cache.
 */
/**
 * `config/server.ts#render` as stx's serve options, leaving out what is unset
 * so stx's own defaults stand for it.
 *
 * `background.match` answers yes or no; stx asks for a class. A no is left as
 * no answer rather than `'foreground'`, so a prefetch the application did not
 * name stays where stx put it.
 */
export function renderAdmissionOptions(render: ServerRenderOptions | undefined): Record<string, unknown> {
  if (!render)
    return {}
  const background = render.background
  const options: Record<string, unknown> = {
    renderConcurrency: render.concurrency,
    renderQueueLimit: render.queueLimit,
    renderQueueTimeoutMs: render.queueTimeoutMs,
    renderBackgroundConcurrency: background?.concurrency,
    renderBackgroundQueueLimit: background?.queueLimit,
    renderBackgroundRetryAfterSeconds: background?.retryAfterSeconds,
    renderReport: render.report && (render.report.slowMs !== undefined || render.report.intervalMs !== undefined)
      ? Object.fromEntries(Object.entries(render.report).filter(([, value]) => value !== undefined))
      : undefined,
    ...(background?.match && { renderPriority: async (request: Request) => await background.match(request) ? 'background' : undefined }),
  }
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined))
}

export function carriesVisitorState(request: Request): boolean {
  if (request.headers.get('authorization'))
    return true

  const cookie = request.headers.get('cookie') || ''
  if (!cookie)
    return false

  return cookie
    .split(';')
    .map(part => part.trim().split('=')[0]?.toLowerCase() ?? '')
    .some(name => name !== '' && !name.includes('csrf'))
}

/**
 * The request header the SPA router sends to ask for a fragment, and the
 * response header a fragment answers with.
 *
 * Wire protocol shared with `@stacksjs/stx`, spelled out here rather than
 * imported. This module resolves stx lazily and by path, so the production
 * server renders through whichever copy the app actually installed; a static
 * import for two string constants would undo that. They are header names,
 * which cannot change without breaking every page already serving a router,
 * so they are safe to state in both places.
 */
const SPA_NAV_REQUEST_HEADER = 'X-STX-Router'
const SPA_NAV_FRAGMENT_HEADER = 'X-STX-Fragment'

/**
 * Is this exchange the SPA router's fragment representation of a url, rather
 * than the document representation?
 *
 * Either side is enough to say so. The response header is the stronger claim,
 * since it is the renderer stating what it just produced; the request header
 * covers the case where the router asked for a fragment and got something
 * else back, which is still the router's variant of that url and still not a
 * page to hand a shared cache.
 */
export function isSpaFragmentExchange(request: Request, response: Response): boolean {
  return request.headers.get(SPA_NAV_REQUEST_HEADER) === 'true'
    || response.headers.get(SPA_NAV_FRAGMENT_HEADER) === 'true'
}

/**
 * Mark a document cacheable, unless it is about one visitor.
 *
 * Two guards, and both are the framework's to enforce rather than each app's
 * to remember:
 *
 *  - the response sets a cookie — it is per-visitor by definition, and a
 *    shared cache told to reuse it serves that cookie to whoever asks next;
 *  - the request was authenticated — the page may hold someone's data even
 *    when the response sets nothing.
 *
 * Past those, the declared header REPLACES what is already there. That is the
 * point: the page pipeline marks renders `no-store` by default, so a version
 * that only filled in a missing header could never do anything, and an app
 * that declared `documents` would get silence instead of caching. Declaring it
 * is the app asserting these pages are shareable; the guards above are what
 * keep that assertion from being taken on faith.
 */
export function applyDocumentCacheControl(
  request: Request,
  response: Response,
  cacheControl?: string,
): Response {
  if (!cacheControl)
    return response

  const contentType = response.headers.get('content-type') || ''
  if (response.status !== 200 || !contentType.startsWith('text/html'))
    return response

  // Each visitor needs a fresh document nonce.
  if (response.headers.get('content-security-policy')?.includes("'nonce-")
    || response.headers.get('content-security-policy-report-only')?.includes("'nonce-"))
    return response

  // A fragment is not a document. It is 200 and text/html exactly like a page,
  // sets no cookie, and belongs to nobody in particular, so it clears every
  // guard below and would be handed the shared-cache header meant for pages.
  //
  // That breaks navigation rather than merely wasting a cache entry. Every
  // response carries the id of the build that rendered it, and the router
  // compares the id on the document it is running inside against the id on
  // each fragment it fetches; a mismatch means a runtime from one build is
  // about to hydrate markup from another, so it abandons the swap and does a
  // full page load instead. A cached fragment goes on serving the build id it
  // was rendered by, so after a deploy the router fetched a stale fragment,
  // disagreed with its own fresh document and reloaded the page — for as long
  // as that entry lived, which a day-long stale window makes a day of full
  // page loads. The one thing an SPA router exists to avoid, caused by the
  // cache meant to make it faster.
  //
  // stx already answers `private, no-store` here for this reason. This is the
  // framework declining to overwrite it.
  if (isSpaFragmentExchange(request, response))
    return response

  if (response.headers.getSetCookie().length > 0)
    return response

  if (isAuthenticatedRequest(request))
    return response

  const headers = new Headers(response.headers)
  headers.set('cache-control', cacheControl)

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * The stx module used to render `{t:…}` tokens and the lang picker.
 *
 * The installed dependency, unless `STACKS_STX_SRC` names another copy. Same
 * reasoning as the `serve` resolution above: a hardcoded `~/Code` worktree and
 * the project's `pantry/` used to win silently over the declared dependency,
 * which meant a directory nobody tracks decided what the production server
 * ran. See stacksjs/stacks#2369 for what that cost.
 */
interface StxSiteI18nConfig {
  locales: string[]
  defaultLocale?: string
  labels?: Record<string, string>
  pickerSelector?: string
  [key: string]: unknown
}

type StxResolvedI18n = NonNullable<ReturnType<VendoredStxModule['resolveI18n']>>
type StxSiteConfig = Parameters<VendoredStxModule['resolveI18n']>[0] & {
  i18n?: StxSiteI18nConfig
}
type VendoredStxModule = typeof import('@stacksjs/stx')

async function resolveVendoredStxModule(): Promise<VendoredStxModule | undefined> {
  const source = resolveStxSource({ value: process.env.STACKS_STX_SRC })
  if (source.kind === 'missing') {
    // See the BUN_PLUGIN_STX_SRC branch above: `log.error` then
    // `process.exit` prints nothing, because the write never lands.
    await log.exit(
      `STACKS_STX_SRC points at ${source.path}, which does not exist. Unset it to use the installed @stacksjs/stx.`,
      ExitCode.FatalError,
    )
  }
  if (source.kind === 'override') {
    log.warn(`Rendering through ${source.path} instead of the installed @stacksjs/stx.`)
    return await import(source.path) as VendoredStxModule
  }

  try {
    return await import('@stacksjs/stx')
  }
  catch { /* not installed */ }
  return undefined
}

function fallbackI18nFromSite(site: StxSiteConfig & { i18n: StxSiteI18nConfig }): StxResolvedI18n {
  const locales: string[] = site.i18n.locales
  const defaultLocale = site.i18n.defaultLocale ?? locales[0] ?? 'en'
  return {
    locales,
    defaultLocale,
    labels: site.i18n.labels ?? Object.fromEntries(locales.map(c => [c, c.toUpperCase()])),
    translations: {} as Record<string, Record<string, string>>,
    pickerSelector: site.i18n.pickerSelector ?? '#lang-picker',
  }
}

/**
 * `resolveI18n` from whichever stx copy this server renders through, so
 * `{t:…}` tokens and the lang picker behave the same as the pages around them.
 *
 * Shares `resolveVendoredStxModule`'s resolution rather than repeating a
 * candidate list: two lists that were supposed to agree is how one of them
 * ends up pointing somewhere the other does not.
 */
async function resolveSiteI18n(site: StxSiteConfig & { i18n: StxSiteI18nConfig }): Promise<StxResolvedI18n> {
  try {
    const resolved = await resolveVendoredStxModule()
    if (typeof resolved?.resolveI18n === 'function') {
      const i18n = resolved.resolveI18n(site, process.cwd())
      if (i18n)
        return i18n
    }
  }
  catch { /* fall back to the site config below */ }
  return fallbackI18nFromSite(site)
}

async function loadStxSiteConfig(): Promise<{ site?: StxSiteConfig, i18n?: StxResolvedI18n }> {
  const sitePath = siteConfigPath()
  if (!existsSync(sitePath))
    return {}

  try {
    const mod = await import(sitePath) as { default?: StxSiteConfig, site?: StxSiteConfig, config?: StxSiteConfig }
    const site = mod.default ?? mod.site ?? mod.config
    if (!site)
      return {}
    if (!site.i18n)
      return { site }
    const i18n = await resolveSiteI18n(site as StxSiteConfig & { i18n: StxSiteI18nConfig })
    return { site, i18n }
  }
  catch { /* no site config */ }

  return {}
}
