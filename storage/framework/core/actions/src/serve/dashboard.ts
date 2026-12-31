/**
 * Production Dashboard Server Entry Point
 *
 * The staff dashboard, served as its own process — the deployable counterpart
 * to `dev/dashboard.ts`.
 *
 * It needs to be a separate server rather than a route on the main site
 * because a dashboard page resolves against a different tree entirely: its own
 * `layoutsDir`, its own `componentsDir`, and a page set drawn from BOTH the
 * app's `resources/views/dashboard` and the framework's own dashboard views.
 * `layouts/default` means the dashboard chrome here and the site's marketing
 * layout there, so the two cannot share one server without one shadowing the
 * other.
 *
 * WHY THIS FILE EXISTS AT ALL: until it did, an app could run its dashboard in
 * dev and had no supported way to deploy it. Pointing the production web
 * server at those views renders a 200 with an EMPTY BODY — the layout does not
 * resolve, so the page's sections render into nothing — which is how a whole
 * staff dashboard shipped to production looking like a working deploy.
 *
 * SECURITY: `dev/dashboard.ts` runs `auth: false`, deliberately, because it
 * serves one developer on localhost. Deploying that unchanged would publish
 * every staff page. This server DENIES BY DEFAULT instead: every page render
 * requires a valid session unless its path is explicitly public. See
 * `./dashboard-gate.ts` — the decision is pure and tested on its own.
 *
 * Deploy with:
 *   bun node_modules/@stacksjs/actions/dist/serve/dashboard.js
 *
 * Environment variables:
 *   - PORT_DASHBOARD / PORT: port to bind (default: 3002)
 *   - APP_ENV: environment (production, staging, ...)
 *
 * NETWORK EXPOSURE: `serve()` binds every interface, so what keeps this port
 * off the internet is the host firewall, not the process. The box this was
 * built for runs ufw with `policy DROP` and only 22/25/80/443 open, which is
 * the same thing already protecting every other service on it (the API on
 * 3008, each tenant's site on 31xx). Deploying this somewhere without that
 * firewall would expose the dashboard directly on the host's public IP,
 * bypassing the gateway's TLS — check before you do.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { config, enterRequestScope, installRequestScope, overridesReady, setScopedStxContext } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { projectPath, publicPath } from '@stacksjs/path'
import { dashboardAssetRoutes, dashboardRenderOptions } from '../dashboard-assets'
import { prepareDashboardLocale } from '../dashboard-locale'
import { writeDashboardManifest } from '../dashboard-manifest'
import { seedCsrfPageResponse } from '../dev/csrf'
import { resolveComponentsLibraryRoot, resolveDefaultsRoot } from '../dev/defaults-resources'
import { decideDashboardAccess } from './dashboard-gate'

process.env.APP_ENV ||= 'production'
process.env.NODE_ENV ||= 'production'

const port = Number(process.env.PORT_DASHBOARD || process.env.PORT_ADMIN || process.env.PORT) || 3002

const defaultsRoot = resolveDefaultsRoot()
const frameworkDashboard = join(defaultsRoot, 'views/dashboard')
const appDashboard = projectPath('resources/views/dashboard')

// Feature flags, ports, proxy rules and cookie names come from app config;
// wait for user overrides before reading any of them.
await overridesReady

const { authCookieName, uncheckedSignInResponse } = await import('@stacksjs/auth')
const authCookie = authCookieName()

/**
 * Read one cookie without trusting the header's shape.
 *
 * A value containing `=` (a JWT does not, a signed session can) must survive,
 * so the split is on the FIRST separator only.
 */
function readCookie(header: string | null, name: string): string | undefined {
  if (!header)
    return undefined

  for (const part of header.split(';')) {
    const raw = part.trim()
    const eq = raw.indexOf('=')
    if (eq < 1)
      continue

    if (raw.slice(0, eq) === name) {
      try {
        return decodeURIComponent(raw.slice(eq + 1))
      }
      catch {
        return undefined
      }
    }
  }

  return undefined
}

/**
 * Where `/api/**` and every sign-in POST go.
 *
 * Resolved explicitly and allowed to be null: on a shared box
 * `127.0.0.1:<default>` is not "my API", it is whichever tenant bound that
 * port first, and forwarding a session cookie or a login POST there would
 * hand a visitor's credentials to a stranger. A 502 with an actionable log is
 * the better failure. Same rule and same helper as the main production
 * server — this used to be a second copy of the reasoning, which is how the
 * two drift.
 */
const { applyViewSecurityHeaders, buildStxRequestContext, installProcessLifecycle, isApiBoundRequest, isDeployedEnvironment, isDeveloperEnvironment, proxyToBackend, resolveApiBase, resolveApiProxyRules, resolveServerTimeouts, resolveViewSecurityRules, runWithViewRequestScopes, viewClientAddress } = await import('@stacksjs/server')
const { serverRequestBodyOptions } = await import('@stacksjs/server/request-body')
const apiBase = resolveApiBase(config.ports?.api)

// The app's own `proxy` config, so a plain `GET /health` on the API process
// stays reachable from here exactly as it is from the public site.
const apiProxyRules = resolveApiProxyRules(config.server?.proxy)
const { Auth, hasAnyRole, MFA_ENROLLMENT_PATH, mfaEnrollmentPending, PASSWORD_CHANGE_PATH, passwordChangePending } = await import('@stacksjs/auth')
const { passwordProtection, registerPeerSource, resolveDashboardAccess, withPasswordProtection } = await import('@stacksjs/router')
const { serve } = await import('bun-plugin-stx/serve')

const DEFAULT_DASHBOARD_STAFF_ROLES = ['admin', 'superadmin', 'super-admin', 'owner']
const dashboardAccess = resolveDashboardAccess((config.dashboard as { access?: Record<string, string | string[]> } | undefined)?.access)
const configuredRoles = [...new Set([...dashboardAccess.roles.values()].flat())]
const allowAnyAuthenticated = configuredRoles.includes('*')
const requiredDashboardRoles = configuredRoles.length > 0
  ? configuredRoles.filter(r => r !== '*')
  : DEFAULT_DASHBOARD_STAFF_ROLES
const timeouts = resolveServerTimeouts(config.server)
const viewSecurityRules = resolveViewSecurityRules(config.server?.security, config.app?.url)

installRequestScope()
const dashboardLocale = await prepareDashboardLocale(config.dashboard?.i18n)
const { brandDashboardTitle, installBrandTheme } = await import(join(defaultsRoot, 'resources/functions/dashboard/brand.ts'))
// Before any view loads the theme code, and before the port opens: a theme with
// a mistake in it stops the deploy instead of coming up in the wrong colors.
installBrandTheme()
const { dashboardViewExclusions, readDashboardPageAvailability } = await import(
  join(defaultsRoot, 'resources/functions/dashboard/page-availability.ts')
)

const { listedPageLabel } = await import(join(defaultsRoot, 'resources/functions/dashboard/sidebar.ts'))

try {
  await writeDashboardManifest()
}
catch (error) {
  // The pages work without it. The sidebar then names no model of the app's.
  log.error(`[dashboard] Could not list the app's models: ${error instanceof Error ? error.message : String(error)}`)
}

const isProduction = (process.env.NODE_ENV || '').toLowerCase() === 'production'
  || (isDeployedEnvironment() && !isDeveloperEnvironment())
const reusePort = process.env.DASHBOARD_REUSE_PORT === 'true'
  || process.env.PORT_REUSE === 'true'
  || (process.env.DASHBOARD_REUSE_PORT !== 'false' && process.env.PORT_REUSE !== 'false' && isProduction)
const autoIncrementPort = process.env.DASHBOARD_AUTO_INCREMENT_PORT === 'true'
  ? true
  : (isProduction ? false : undefined)

const server = await serve({
  ...dashboardRenderOptions,
  ...serverRequestBodyOptions(config.server?.maxRequestBodySize),
  ...({ idleTimeout: timeouts.idleTimeout } as Record<string, unknown>),
  ...(dashboardLocale && { renderCacheVary: 'request', renderCachePersist: false }),
  // Both trees, exactly as the dev server discovers them: an app's own page
  // wins, and everything it does not define still comes from the framework.
  patterns: [appDashboard, frameworkDashboard].filter(dir => existsSync(dir)),
  // A feature that is off has no pages, as in the dev server.
  exclude: dashboardViewExclusions(frameworkDashboard, readDashboardPageAvailability()),
  port,
  autoIncrementPort,
  reusePort,

  // The dashboard's own chrome and components, NOT the site's.
  // Both are the `layouts` directories: stx looks `layouts/default` up as
  // `default.stx` inside them. An app's
  // `resources/views/dashboard/layouts/default.stx` (`buddy
  // publish:view dashboard/layouts/default`) replaces the dashboard chrome;
  // every layout it does not have comes from the framework (#3032).
  layoutsDir: join(appDashboard, 'layouts'),
  fallbackLayoutsDir: join(frameworkDashboard, 'layouts'),
  partialsDir: frameworkDashboard,
  // The app's own dashboard components first, then the framework's, both
  // ahead of the library below, which shares names with them
  // (stacksjs/stacks#3032).
  componentsDir: projectPath('resources/components/Dashboard'),
  additionalComponentsDirs: [join(defaultsRoot, 'resources/components/Dashboard')],
  // Same as the dev server: the layout's sidebar tags come from
  // `@stacksjs/components`, searched after the dashboard's own directory
  // (stacksjs/stacks#2641).
  fallbackComponentsDir: resolveComponentsLibraryRoot(),
  // Assets belong to the application even when the page came from framework
  // storage.
  publicDir: publicPath(),
  routes: dashboardAssetRoutes(defaultsRoot, projectPath(), async (request) => {
    const token = readCookie(request.headers.get('cookie'), authCookie)
    if (!token) return undefined

    const user = await Auth.getUserFromToken(token)
    const id = Number(user?.id)
    return Number.isSafeInteger(id) && id > 0 ? id : undefined
  }),

  quiet: true,

  /**
   * The gate.
   *
   * Runs before page resolution, so a path that renders nothing and a path
   * that renders a staff record are refused identically — an attacker learns
   * nothing from the difference.
   */
  // A page's ambient `ip`: the address trusted proxies vouch for.
  clientAddress: viewClientAddress,
  onRequest: async (req: Request, server?: Parameters<typeof registerPeerSource>[0]) => {
    // Lets `clientAddress()` read the socket peer: the API this proxies to
    // trusts the address appended here, so it must not come from a header.
    registerPeerSource(server)

    // A password-protected environment, before the sign-in page can answer.
    const refused = passwordProtection()?.onRequest(req)
    if (refused)
      return refused

    // Before the first `await` of this hook: a scope entered after one
    // reaches no server script (see `enterRequestScope`), which is how the
    // page lost its negotiated locale. The locale handler enters a scope of
    // its own, so the stx context below goes onto whichever one is current.
    enterRequestScope(req)
    const localized = dashboardLocale?.(req)
    return await runWithViewRequestScopes(req, async () => {
      const url = new URL(req.url)

      const decision = await decideDashboardAccess(
        {
          method: req.method,
          pathname: url.pathname,
          token: readCookie(req.headers.get('cookie'), authCookie),
        },
        token => Auth.getUserFromToken(token),
        {
          selfRegistration: config.dashboard?.selfRegistration,
          authorize: allowAnyAuthenticated
            ? undefined
            : async user => await hasAnyRole(user as Parameters<typeof hasAnyRole>[0], requiredDashboardRoles),
          // `auth.mfa.required` (stacksjs/stacks#3601): an account without the
          // second factor it must have sees the enrollment page and nothing else.
          enrollmentPending: user => mfaEnrollmentPending(user as { id: unknown }),
          enrollPath: MFA_ENROLLMENT_PATH,
          // An account whose password someone else set chooses its own first.
          passwordChangePending: user => passwordChangePending(user as { id: unknown }),
          changePasswordPath: PASSWORD_CHANGE_PATH,
        },
      )

      if (decision.allow) {
        // A dashboard page renders its shell server-side and then loads its data
        // over `/api/**`. Returning null for those hands them to the PAGE layer,
        // which answers a 404 HTML document — so every screen renders and then
        // reports that it could not load anything. They have to be forwarded to
        // the API process.
        if (isApiBoundRequest(req, url.pathname, apiProxyRules)) {
          if (!apiBase) {
            log.error(
              `No API target configured for ${url.pathname}. This dashboard shares its host with other `
              + `deployments, so there is no safe default port to guess - refusing to proxy. Set PORT_API `
              + `(or API_URL) for this site.`,
            )
            return new Response('Bad Gateway', { status: 502 })
          }

          try {
            return await proxyToBackend(req, apiBase)
          }
          catch (error) {
            if (req.signal.aborted)
              return new Response(null, { status: 499 })

            log.error(`API proxy to ${apiBase} failed: ${(error as Error).message}`)
            return new Response('Bad Gateway', { status: 502 })
          }
        }

        if (localized instanceof Response)
          return localized

        const stxContext = await buildStxRequestContext(req)
        setScopedStxContext(stxContext as Parameters<typeof setScopedStxContext>[0])
        ;(req as unknown as Record<string, unknown>)._stxContext = stxContext

        return localized ?? null
      }

      // The sign-in lookup failed, not the sign-in: a 503 that asks for a
      // reload, never the sign-in page for a visitor who may be signed in.
      if (decision.reason === 'unchecked') {
        const error = decision.error
        log.error(`[dashboard] Could not check a sign-in: ${error instanceof Error ? error.message : String(error)}`)
        return uncheckedSignInResponse()
      }

      if (decision.reason === 'mfa-enrollment' || decision.reason === 'password-change') {
        return new Response(null, {
          status: 302,
          headers: {
            'location': `${decision.reason === 'password-change' ? PASSWORD_CHANGE_PATH : MFA_ENROLLMENT_PATH}?next=${encodeURIComponent(url.pathname + url.search)}`,
            'cache-control': 'no-store, private',
          },
        })
      }

      if (decision.reason === 'registration-disabled') {
        return Response.json({ message: 'Dashboard self-registration is disabled.' }, {
          status: 404,
          headers: { 'cache-control': 'no-store, private' },
        })
      }

      if (decision.reason === 'forbidden') {
        const accept = req.headers.get('accept') || ''

        if (accept.includes('text/html')) {
          const next = encodeURIComponent(url.pathname + url.search)
          return new Response(
            `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Access denied</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;font:15px/1.6 system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a}main{max-width:420px;width:100%;padding:32px;background:#fff;border:1px solid #e2e8f0;border-radius:16px}h1{margin:0 0 8px;font-size:20px}p{margin:0 0 20px;color:#475569}a{display:inline-flex;align-items:center;justify-content:center;padding:10px 16px;border-radius:10px;background:#0f172a;color:#fff;text-decoration:none;font-weight:600;font-size:14px}@media(prefers-color-scheme:dark){body{background:#0a0a0a;color:#f8fafc}main{background:#171717;border-color:#262626}p{color:#a3a3a3}a{background:#f8fafc;color:#0a0a0a}}</style></head><body><main><h1>Access denied</h1><p>This account does not have permission to open the admin panel.</p><a href="/login?next=${next}">Sign in with another account</a></main></body></html>`,
            {
              status: 403,
              headers: {
                'content-type': 'text/html; charset=utf-8',
                'cache-control': 'no-store, private',
                'x-robots-tag': 'noindex, nofollow',
              },
            },
          )
        }

        return new Response('Forbidden', {
          status: 403,
          headers: { 'cache-control': 'no-store, private' },
        })
      }

      // `next` so signing in returns to the page that was asked for. The value
      // is the path only — never the full URL — so this cannot be turned into
      // an open redirect to another host.
      const next = encodeURIComponent(url.pathname + url.search)

      return new Response(null, {
        status: 302,
        headers: {
          'location': `/login?next=${next}`,
          // A refused page must never be cached, by the browser or by anything
          // between: a cached redirect for one visitor is a cached redirect for
          // the next, and a cached PAGE would outlive the session that earned it.
          'cache-control': 'no-store, private',
        },
      })
    })
  },
  onResponse: withPasswordProtection(async (req: Request, res: Response) => {
    const secured = applyViewSecurityHeaders(req, res, viewSecurityRules) ?? res
    const seeded = await seedCsrfPageResponse(req, secured) ?? secured
    const contentType = seeded.headers.get('content-type')?.toLowerCase() ?? ''

    if (contentType.startsWith('text/html')) {
      const headers = new Headers(seeded.headers)
      if (!headers.has('cache-control'))
        headers.set('cache-control', 'private, no-store')
      // A sign-in page for staff is nothing a search engine should list.
      headers.set('x-robots-tag', 'noindex, nofollow')
      return brandDashboardTitle(new Response(seeded.body, {
        status: seeded.status,
        statusText: seeded.statusText,
        headers,
      }), undefined, seeded.ok ? listedPageLabel(new URL(req.url).pathname) : undefined)
    }

    return seeded
  }),
})

installProcessLifecycle({
  name: 'dashboard',
  server: server as unknown as { stop?: (closeActiveConnections?: boolean) => void | Promise<void> },
})

// eslint-disable-next-line no-console
console.log(`Dashboard server listening on port ${port}`)
