import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { clearShownFormFlash, config, enterRequestScope, feature, installRequestScope, overridesReady, resolveViewPatterns } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { projectPath, siteConfigPath } from '@stacksjs/path'
import { serverRequestBodyOptions } from '@stacksjs/server/request-body'
import { beginDevWorkerReadiness, devWorkerReadyResponse } from './app-session-readiness'
import { seedCsrfPageResponse } from './csrf'
import { resolveDefaultsResources } from './defaults-resources'
import { exitWithParent } from './exit-with-parent'
import { createWorkerHmrRetirement, frontendHmrResponse } from './frontend-hmr'
import { retainFrontendPageState } from './frontend-hmr-state'
import { devRelayWorker } from '../helpers/serve-relay-worker'
import type { EnhancedRequest } from '@stacksjs/router'
import { beginRequestCapture, finishRequestCapture } from '@stacksjs/router/request-capture'

/**
 * Boot the views/SSR dev server.
 *
 * If the project ships its own `serve.ts` we hand off to it (escape
 * hatch for custom needs). Otherwise we start the default stx serve
 * with sensible Stacks-aware options — including a server-side auth
 * gate that honours `definePageMeta({ middleware: ['auth'] })` on each
 * page so projects don't need a custom serve wrapper just to keep
 * /trips, /favorites, /host/* etc. behind a session.
 *
 * Two extras the default server bakes in for new scaffolds:
 *
 *   1. /api/** and /docs/** are reverse-proxied to the API and docs dev
 *      servers. Without this, form posts and doc assets on the frontend
 *      port land on stx-serve and 404.
 *
 *   2. The request is exposed to stx server-script blocks as
 *      `globalThis.requestContext`, reading the scope `onRequest` opens for
 *      each request. stx-serve does not pass the Request into the template
 *      context, so anonymous-cart and session-aware pages would otherwise
 *      have no way to read their own cookie during SSR.
 */

// The same call `buddy serve` makes, so the two cannot drift (#2232). It used
// to read an AsyncLocalStorage store entered at the END of `onRequest`, after
// several awaits, which never reached a render, and fall back to stx's
// `__stxServeContext`, a process-wide global that holds whichever request
// assigned it last. See `enterRequestScope` in `@stacksjs/config`.
installRequestScope()

// Do not outlive `./buddy dev`. See exit-with-parent.ts.
exitWithParent()

const projectServe = projectPath('serve.ts')
const hmrWorker = devRelayWorker && crypto.randomUUID()
const hmrRetirement = devRelayWorker && createWorkerHmrRetirement('stacks:dev-hmr-reconnect')

const hasProjectServe = await Bun.file(projectServe).exists()
let projectServeLoaded = false

if (hasProjectServe) {
  try {
    await import(projectServe)
    projectServeLoaded = true
  }
  catch (error) {
    // A standby that cannot start the project's server must leave the live
    // worker in place. Serving the default site would signal a false readiness.
    if (devRelayWorker && process.env.STACKS_DEV_RELAY_REPLACEMENT === '1')
      throw error
  }
}

if (!projectServeLoaded)
  await startDefaultServer()

async function startDefaultServer() {
  const readiness = await beginDevWorkerReadiness()
  await overridesReady

  const { allowCspSources, applyResponseHeaders, applyViewSecurityHeaders, assertScopedDomainRoutes, buildStxRequestContext, describeApiProxyRules, describeCanonicalUrlRules, describeRedirectRules, describeRewriteRules, injectGlobalAutoImports, installProcessLifecycle, isApiBoundRequest, loadRouteRedirects, proxyErrorResponse, proxyToBackend, resolveApiProxyRules, resolveCanonicalUrl, resolveCanonicalUrlRules, resolveServerTimeouts, resolveViewSecurityRules, redirectLocalePrefix, resolveRedirect, resolveRedirectRules, resolveRewrite, resolveRewriteRules, runWithViewRequestScopes, viewClientAddress } = await import('@stacksjs/server')
  const { applyRequestLocale } = await import('@stacksjs/i18n')
  await injectGlobalAutoImports()

  // The request inspector. Undefined, with nothing mounted and no hook
  // attached, unless the debugbar is enabled, which it never is in production.
  const { createViewsDebugbar } = await import('@stacksjs/debugbar')
  const debugbar = createViewsDebugbar({
    clientAddress: (req, server) => viewClientAddress(req, (devRelayWorker?.wrap(server as never) ?? server) as Parameters<typeof viewClientAddress>[1]),
  })

  // The stx dev server resolves like any other dependency. To develop against
  // a local STX build, `bun link` it into the project — bare resolution then
  // picks the link up the same other node module.
  const { serve, compileDomainRoutes } = await import('bun-plugin-stx/serve')
  assertScopedDomainRoutes(config.server?.domains, compileDomainRoutes)

  const { site: siteConfig, i18n: i18nConfig } = await loadStxSiteConfig()

  // Vendored in a full checkout, the published @stacksjs/defaults package in a
  // framework-as-dependencies app (stacksjs/stacks#2240).
  const defaultsResources = resolveDefaultsResources()
  const userViewsPath = 'resources/views'
  const defaultViewsPath = join(defaultsResources, 'views')
  const userComponentsPath = await firstExistingPath([
    'resources/components',
    'components',
  ]) ?? 'resources/components'
  // Layouts and partials are distinct resources. Prefer the
  // framework-standard resources/* paths while retaining the older
  // resources/views/* and root partials locations for existing apps.
  const userLayoutsPath = await firstExistingPath([
    'resources/views/layouts',
    'resources/layouts',
  ]) ?? 'resources/views/layouts'
  const defaultLayoutsPath = join(defaultsResources, 'layouts')
  const userPartialsPath = await firstExistingPath([
    'resources/partials',
    'resources/views/partials',
    'partials',
    'resources/components',
  ])
  const preferredPort = readiness?.bindEphemeral ? 0 : Number(process.env.PORT) || 3000
  const apiPort = Number(process.env.PORT_API) || 3008
  const docsPort = Number(process.env.PORT_DOCS) || config.ports?.docs || 3006
  const apiBase = `http://127.0.0.1:${apiPort}`
  const docsBase = `http://127.0.0.1:${docsPort}`

  // Resolved once, after `overridesReady`, because `@stacksjs/config`
  // populates `overrides` asynchronously — a per-request read would answer
  // differently depending on how far boot had progressed.
  const apiProxyRules = resolveApiProxyRules(config.server?.proxy, { viewsDir: projectPath(userViewsPath) })
  // `route.redirect()` page paths from routes/, then config/server.ts, which wins a clash.
  const redirectRules = resolveRedirectRules({ ...await loadRouteRedirects(), ...config.server?.redirects })
  const rewriteRules = resolveRewriteRules(config.server?.rewrites)
  // One URL per page: `app.redirectUrls` hosts and `server.trailingSlash`.
  const canonicalRules = resolveCanonicalUrlRules({ appUrl: config.app?.url, redirectUrls: config.app?.redirectUrls, trailingSlash: config.server?.trailingSlash })
  let embeddableRules = resolveViewSecurityRules(config.server?.security, config.app?.url)
  // The analytics tag `injectHead` adds is the framework's own, so the page
  // policy the framework writes allows its script and its beacon on the paths
  // that get it. Mirrors `buddy serve`.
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

  // Announce the rules only when the app has widened them. A route that
  // definitely exists returning 404 is very hard to diagnose when the rule
  // that swallowed it is invisible (stacksjs/stacks#2230) — but printing the
  // defaults on every boot would be noise nobody reads.
  if (apiProxyRules.paths.length > 0 || apiProxyRules.prefixes.length > 1) {
    // eslint-disable-next-line no-console
    console.log(`  API proxy: ${describeApiProxyRules(apiProxyRules)}`)
  }

  // A page that another origin can frame is a deliberate exception to the
  // clickjacking default, so say which ones (stacksjs/stacks#2325).
  if (embeddableRules.paths.length > 0 || embeddableRules.prefixes.length > 0) {
    // eslint-disable-next-line no-console
    console.log(`  Frameable by other origins: ${[...embeddableRules.paths, ...embeddableRules.prefixes].join(' ')}`)
  }

  // Same reasoning for redirects: a URL that quietly bounces somewhere else is
  // hard to diagnose when the rule causing it is invisible.
  if (redirectRules.size > 0) {
    // eslint-disable-next-line no-console
    console.log(`  Redirects: ${describeRedirectRules(redirectRules)}`)
  }

  const canonicalSummary = describeCanonicalUrlRules(canonicalRules)

  if (canonicalSummary) {
    // eslint-disable-next-line no-console
    console.log(`  Canonical URLs: ${canonicalSummary}`)
  }

  if (rewriteRules.size > 0) {
    // eslint-disable-next-line no-console
    console.log(`  Rewrites: ${describeRewriteRules(rewriteRules)}`)
  }

  // /sitemap.xml and /robots.txt, generated from the views (see ../seo.ts).
  // Built from the same options `buddy serve` passes, except the cache: a page
  // added in development is listed on the next request.
  const { createSiteSeoHandler, describeSeoAtBoot } = await import('../seo')
  const seoOptions = { root: projectPath(), seo: config.app?.seo, appUrl: config.app?.url }
  const siteSeo = createSiteSeoHandler({ ...seoOptions, cacheTtlMs: 0 })
  for (const note of await describeSeoAtBoot(seoOptions).catch(() => []))
    log.warn(note)

  // Whether `/docs` belongs to the docs dev server at all
  // (stacksjs/stacks#2213).
  //
  // The proxy used to be unconditional and sat ahead of page routing, so an app
  // with its own `resources/views/docs.stx` could never serve it in dev, and an
  // app with no docs site at all got a proxy to a dead port instead of a 404.
  // Worse, `buddy serve` has no `/docs` branch — it just resolves the page
  // route — so dev and production disagreed about what `/docs` is. The page
  // that shipped was the one nobody could review locally.
  //
  // Resolved once here rather than per request: both checks are filesystem
  // stats, and the answer cannot change without a restart anyway.
  //
  // A userland page wins outright. Otherwise the proxy runs only when a docs
  // site actually exists, and when neither is true `/docs` falls through to
  // normal routing, which turns the dead-port case into an ordinary 404.
  //
  // A plain existence check, not `firstExistingPath` — that helper prefers the
  // candidate containing templates, which is meaningless for a docs site made
  // of markdown and for a single `.stx` file.
  const hasUserDocsView = ['docs.stx', 'docs/index.stx']
    .some(rel => existsSync(projectPath(`${userViewsPath}/${rel}`)))
  const hasDocsSite = existsSync(projectPath('docs'))
  const docsProxyEnabled = !hasUserDocsView && hasDocsSite

  // Cookie name the SPA writes when a user logs in. Defaults to whatever
  // `config.auth.defaultTokenName` is set to, falling back to `auth-token`.
  const { authCookieName, stxPageAuthMiddleware } = await import('@stacksjs/auth')
  const { enhanceRequest, loadMiddlewareHandlers, passwordProtection, registerPeerSource, withPasswordProtection } = await import('@stacksjs/router')
  const authCookie = authCookieName()
  const pageMiddleware = await loadMiddlewareHandlers()

  // Which of the framework's default views this app serves (#2237). Unset
  // serves the ones whose route bundle the API process mounts, so /login is
  // only a page where POST /login is a route. Same inputs as bootstrap.ts
  // decides mounting from, read after `overridesReady` for the same reason.
  const { mountedDefaultRouteBundles } = await import('@stacksjs/router')
  const viewPatterns = resolveViewPatterns(
    userViewsPath,
    defaultViewsPath,
    (config)?.ui?.defaultViews,
    path => existsSync(projectPath(path)),
    undefined,
    mountedDefaultRouteBundles(feature),
  )

  for (const name of viewPatterns.missing)
    log.warn(`ui.defaultViews lists "${name}", which does not exist under ${defaultViewsPath} - ignoring.`)
  if (viewPatterns.withheld.length > 0)
    log.debug(`Default views without a mounted route bundle behind them, not served: ${viewPatterns.withheld.join(', ')}`)

  const timeouts = resolveServerTimeouts(config.server)
  let activeViewsServer: { stop?: () => unknown } | undefined
  installProcessLifecycle({
    server: () => activeViewsServer,
    name: 'views',
  })

  // Hoist static filesystem check and module imports out of the per-request onRequest handler.
  const hasStxBlog = existsSync(projectPath('resources/views/blog.stx'))
  const { maintenanceGate, passwordResetPageGate, resolveAppOwnedResetPaths } = await import('@stacksjs/server')
  const ownedResetPaths = resolveAppOwnedResetPaths(projectPath(userViewsPath))
  let cachedBlogMod: typeof import('../blog') | undefined
  let cachedI18nMod: typeof import('@stacksjs/i18n') | undefined

  await serve({
    ...serverRequestBodyOptions(config.server?.maxRequestBodySize),
    ...({ idleTimeout: timeouts.idleTimeout } as Record<string, unknown>),
    patterns: viewPatterns.patterns,
    exclude: viewPatterns.exclude,
    port: preferredPort,
    onListening: (server: import('bun-plugin-stx/serve').ServeServer) => {
      activeViewsServer = server
      if (readiness?.bindEphemeral)
        process.send?.({ type: 'stacks:dev-frontend-ready', port: server.port })
    },
    ...(devRelayWorker && { hostname: '127.0.0.1' }),
    autoIncrementPort: !devRelayWorker && process.env.STACKS_DEV_FIXED_FRONTEND_PORT !== '1',
    // Wider than the dashboard subdir so both Dashboard/* and
    // Storefront/* (and any future <Namespace>/Component.stx) get
    // resolved. stx-serve walks one subdirectory deep, so this
    // gives us discovery without enumerating every namespace.
    componentsDir: userComponentsPath,
    fallbackComponentsDir: join(defaultsResources, 'components'),
    layoutsDir: userLayoutsPath,
    // Modern Stacks apps keep include fragments in resources/components;
    // omit only when no conventional include directory exists.
    ...(userPartialsPath && { partialsDir: userPartialsPath }),
    fallbackLayoutsDir: defaultLayoutsPath,
    fallbackPartialsDir: defaultViewsPath,
    quiet: true,
    openPath: process.env.STACKS_DEV_ENTRY_PATH || '/',
    ...(i18nConfig && { i18n: i18nConfig }),
    ...(siteConfig?.url ? { site: siteConfig } : {}),
    // `config/server.ts#domains`, routed by stx itself, as under `buddy serve`.
    ...(config.server?.domains && { domains: config.server.domains }),
    auth: {
      cookieName: authCookie,
      redirectTo: '/login',
    },
    // Override stx-serve's built-in `auth`/`guest` gate, which only checks
    // that the cookie EXISTS — `document.cookie = 'auth-token=x'` satisfied
    // it (stacksjs/stacks#2274). These validate the token like a bearer.
    middleware: {
      ...pageMiddleware,
      ...stxPageAuthMiddleware({ cookieName: authCookie, redirectTo: '/login' }),
    },
    prepareMiddlewareRequest: (request: Request) => enhanceRequest(request as EnhancedRequest),
    // A page's ambient `ip`, resolved as `buddy serve` resolves it.
    clientAddress: (req, server) => viewClientAddress(req, devRelayWorker?.wrap(server) ?? server),
    onRequest: async (req, server) => {
      activeViewsServer ??= server as { stop?: () => unknown }
      hmrRetirement?.trackServer(server)
      const ready = devWorkerReadyResponse(req, readiness?.token)

      if (ready) {
        passwordProtection()?.trust(req)
        return ready
      }

      // Lets `clientAddress()` read the socket peer, as `buddy serve` does.
      registerPeerSource(devRelayWorker ? devRelayWorker.wrap(server) : server)

      // A password-protected environment, before anything can answer.
      const refused = passwordProtection()?.onRequest(req, { views: true })
      if (refused)
        return refused

      // Before any `await`, as the request scope below: the collection this
      // opens has to be the one the render's queries and logs are heard in.
      // Answers `/__debugbar/**`, `/__telescope`, and `/__pulse` itself.
      const inspected = debugbar?.onRequest(req, server)
      if (inspected)
        return inspected

      beginRequestCapture(req)
      // First, before any `await`: this request's scope for its server
      // scripts (see `installRequestScope()` above).
      const snapshot = enterRequestScope(req)

      return await runWithViewRequestScopes(req, async () => {
        const url = new URL(req.url)

        // Maintenance / coming-soon gate. Runs first so it can intercept
        // both stx page renders and API-bound traffic. The gate itself
        // allowlists `/coming-soon`, `/api/email/subscribe`, the secret
        // bypass URL, and static assets — so the holding page renders
        // and visitors with a magic-link cookie pass through normally.
        const gated = await maintenanceGate(req)
        if (gated)
          return gated

        if (browserBugHqMod) {
          const monitoringScript = browserBugHqMod.handleBrowserBugHqScriptRequest(req, monitoringConfig)
          if (monitoringScript)
            return monitoringScript
        }

        // One URL per page (a redirect host, a trailing slash), before the
        // declared redirects. Same position as in `buddy serve`.
        const canonical = resolveCanonicalUrl(req, canonicalRules)
        if (canonical)
          return canonical

        // Declared redirects from `config/server.ts`. After the maintenance gate
        // (a site being down outranks a URL having moved) and before everything
        // else, so a legacy path never needs a stub page to bounce off.
        const redirected = resolveRedirect(url, redirectRules, req.headers, { localePrefix: redirectLocalePrefix(req.headers, i18nConfig?.defaultLocale) })
        if (redirected)
          return redirected

        // Gate password-reset views server-side so unauthenticated visitors
        // without a verified reset token are redirected to /login before any
        // reset-password HTML is rendered. Same position as in `buddy serve`.
        const resetGated = await passwordResetPageGate(req, url, { apiBase, timeoutMs: timeouts.proxyTimeoutMs, ownedPaths: ownedResetPaths })
        if (resetGated)
          return resetGated

        // Declared rewrites, answered here rather than redirected so the client
        // keeps the URL it asked for. Same position as in `buddy serve`, so a
        // path that resolves in development resolves in production.
        const safeProxy = async (targetReq: Request, base: string, stripPrefix?: string): Promise<Response> => {
          try {
            return await proxyToBackend(targetReq, base, stripPrefix, req, { timeoutMs: timeouts.proxyTimeoutMs })
          }
          catch (error) {
            if (req.signal.aborted)
              return new Response(null, { status: 499 })

            console.error(`[views] Upstream proxy failed (${base}):`, error)
            return proxyErrorResponse(req, 502, 'Upstream backend is unavailable.')
          }
        }

        const rewritten = resolveRewrite(url.pathname, rewriteRules)

        if (rewritten) {
          const target = new URL(`${rewritten}${url.search}`, url.origin)
          return safeProxy(new Request(target, req), apiBase)
        }

        // After rewrites, so an app that serves its own sitemap from the API
        // (`rewrites: { '/sitemap.xml': '/api/sitemap.xml' }`) keeps doing so.
        const seoFile = await siteSeo(req)
        if (seoFile)
          return seoFile

        // Blog rendering. By default the blog is rendered by BunPress with a
        // custom Stacks theme (see ./blog.ts) — intercept /blog and /blog/<slug>
        // so BunPress wins over the stx page layer. BUT when the app ships its
        // own stx blog views (resources/views/blog.stx), the blog is stx-native:
        // skip BunPress entirely so /blog and /blog/<slug> fall through to the
        // stx page layer and render consistently with the rest of the site.
        if (hasStxBlog) {
          // stx-native blog: BunPress is skipped for /blog and /blog/<slug>
          // (they render as stx pages), but the feed + sitemap are still served
          // from content/blog markdown with no BunPress dependency.
          const { renderBlogFeed } = cachedBlogMod ??= await import('../blog')
          const feed = await renderBlogFeed(req)
          if (feed)
            return feed
        }
        else {
          const { renderBlog } = cachedBlogMod ??= await import('../blog')
          const blogResponse = await renderBlog(req)
          if (blogResponse)
            return blogResponse
        }

        // Forward to the API dev server when this request can't be a stx page
        // render. Three cases:
        //   1. `/api/**` — the canonical API prefix.
        //   2. Any mutating verb — POST/PUT/PATCH/DELETE never match a static
        //      stx page, so they always belong to bun-router. Without this,
        //      `route.post('/subscribe', ...)` declared at the root 404s.
        //   3. Whatever `config/server.ts` adds under `proxy`, which is how a
        //      plain `GET /health` on the API process becomes reachable
        //      (stacksjs/stacks#2230). Printed at boot, below.
        if (docsProxyEnabled && (url.pathname === '/docs' || url.pathname.startsWith('/docs/')))
          return safeProxy(req, docsBase, '/docs')

        // Optional `/locale/{code}` redirect (same as default SetLocaleAction).
        // STX i18n normally switches via `/<code>/…` paths from the injected
        // lang-picker script; this handles bookmarked `/locale/…` URLs on the
        // frontend dev server, ahead of the forwarding below so it works
        // without the API process running.
        if (i18nConfig && req.method === 'GET') {
          const localeSwitch = url.pathname.match(/^\/locale\/([a-z]{2}(?:-[a-z]{2})?)\/?$/i)

          if (localeSwitch) {
            const { createLocaleSwitchResponse } = cachedI18nMod ??= await import('@stacksjs/i18n')
            return createLocaleSwitchResponse(req, localeSwitch[1]!, i18nConfig)
          }
        }

        if (isApiBoundRequest(req, url.pathname, apiProxyRules))
          return safeProxy(req, apiBase)

        // On the snapshot this request's scope opened with. `requestContext`
        // prefers the locale stx publishes for the render (from a locale path
        // prefix, null without one), as `buddy serve`'s does, so this one
        // answers `locale()` only when stx publishes nothing.
        snapshot.locale = await applyRequestLocale(req)

        // Populate STX template context (`auth`, `csrf`, `errors`, `old`, `env`)
        // onto the request snapshot for `<script server>` blocks and views.
        const stxContext = await buildStxRequestContext(req)
        ;(snapshot as unknown as Record<string, unknown>).stxContext = stxContext
        ;(req as unknown as Record<string, unknown>)._stxContext = stxContext

        // Multi-site: resolve the Host into a site once per request and carry
        // it on the snapshot. `setCurrentSite` enters its own AsyncLocalStorage
        // context here, after the awaits above, where it cannot reach the
        // render, so the snapshot is the only channel `<script server>` blocks
        // can read it from. Gated on config so a single-site app never loads
        // the package.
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

        // First-party pageviews: fire-and-forget, gated on config; a failed
        // insert loses one statistic and never a render.
        if ((config as { analytics?: { capturePageviews?: boolean } }).analytics?.capturePageviews) {
          void import('@stacksjs/analytics').then(({ recordPageview }) => recordPageview(req)).catch(() => {})
        }

        return null
      })
    },
    onResponse: withPasswordProtection(async (req: Request, response: Response) => {
      const live = hmrWorker && (frontendHmrResponse(req, response, hmrWorker, hmrRetirement?.signal) ?? retainFrontendPageState(response))
      let current = live || response
      // Only where the CMS tree can exist: `sites` on and the cms bundle on.
      // The cms migrations are gated on the feature, so with it off there is
      // no `pages` table, and every 404 queried one anyway.
      if (current.status === 404 && (config as { sites?: { enabled?: boolean } }).sites?.enabled && feature('cms')) {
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
      // body the browser gets. Mirrors `buddy serve`.
      if ((config as { analytics?: { injectHead?: boolean } }).analytics?.injectHead) {
        const { injectAnalyticsHead } = await import('@stacksjs/analytics')
        current = await injectAnalyticsHead(req, current, (config as { analytics?: import('@stacksjs/types').AnalyticsConfig }).analytics, { onWarning: message => log.warn(message) }) ?? current
      }

      if (browserBugHqMod) {
        current = await browserBugHqMod.injectBrowserMonitoringHead(req, current, monitoringConfig, { onWarning: message => log.warn(message) }) ?? current
      }

      // Apply headers to the response the browser will actually receive.
      const securityResponse = applyViewSecurityHeaders(req, current, embeddableRules)
      const secured = applyResponseHeaders(req, securityResponse ?? current, config.server?.headers)
        ?? securityResponse ?? (current === response ? undefined : current)
      const seeded = await seedCsrfPageResponse(req, secured ?? response)
      // A page that showed a refused form's messages has shown them: the
      // cookie that carried them goes with this response (`form-flash.ts`).
      const answered = seeded ?? secured
      const shown = clearShownFormFlash(req, answered ?? response, config.app?.key)
      finishRequestCapture(req, shown)
      const finished = shown === (answered ?? response) ? answered : shown
      // Last, so the bar records the headers the browser receives.
      return debugbar?.onResponse(req, finished ?? response) ?? finished
    }),
  } as Parameters<typeof serve>[0])
}

async function firstExistingPath(candidates: string[]): Promise<string | null> {
  // existsSync, not `Bun.file(dir).exists()` — `Bun.file` is file-only
  // and returns false for any directory, which would cause every
  // candidate to fall through to the caller's default and silently
  // break projects whose layouts/components live at the legacy paths
  // (`resources/{layouts,components}/`) instead of the canonical
  // `resources/views/{layouts,components}/`.
  //
  // A directory that exists but holds no templates loses to one that does.
  // The scaffold ships two sample partials in `resources/partials/`, so a
  // project keeping its own in `resources/views/partials/` had the empty-ish
  // legacy directory win purely by being listed first, and every
  // `@include('foo.stx')` resolved under the wrong root. Falling through to
  // the directory with the templates in it is what the author meant in every
  // case where only one of the candidates is populated.
  const existing = candidates.filter(candidate => existsSync(projectPath(candidate)))
  if (existing.length === 0)
    return null

  for (const candidate of existing) {
    if (containsTemplates(projectPath(candidate)))
      return candidate
  }

  return existing[0]!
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

function fallbackI18nFromSite(site: { i18n: { locales: string[], defaultLocale?: string, pickerSelector?: string, labels?: Record<string, string> } }) {
  const locales = site.i18n.locales
  const defaultLocale = site.i18n.defaultLocale ?? locales[0]
  return {
    locales,
    defaultLocale,
    labels: site.i18n.labels ?? Object.fromEntries(locales.map(c => [c, c.toUpperCase()])),
    translations: {} as Record<string, Record<string, string>>,
    pickerSelector: site.i18n.pickerSelector ?? '#lang-picker',
  }
}

async function resolveSiteI18n(site: { i18n: { locales: string[], defaultLocale?: string, translationsDir?: string | false, format?: string, labels?: Record<string, string>, pickerSelector?: string, translations?: Record<string, Record<string, string>> } }) {
  // `resolveI18n` is exported by @stacksjs/stx — resolve it as a normal dep.
  try {
    const { resolveI18n } = await import('@stacksjs/stx') as { resolveI18n?: (site: unknown, root: string) => unknown }

    if (typeof resolveI18n === 'function') {
      const i18n = resolveI18n(site, projectPath())
      if (i18n)
        return i18n
    }
  }
  catch { /* fall back to the site config's own i18n block */ }
  return fallbackI18nFromSite(site)
}

async function loadStxSiteConfig(): Promise<{ site?: { url?: string, i18n?: unknown, [key: string]: unknown }, i18n?: { locales: string[], defaultLocale: string, [key: string]: unknown } }> {
  const sitePath = siteConfigPath()
  if (!existsSync(sitePath))
    return {}

  try {
    const mod = await import(sitePath)
    const site = mod.default ?? mod.site ?? mod.config
    if (!site)
      return {}

    if (!site.i18n)
      return { site }

    const i18n = await resolveSiteI18n(site) as { locales: string[], defaultLocale: string, [key: string]: unknown } | undefined
    return { site, i18n }
  }
  catch { /* no site config */ }

  return {}
}
