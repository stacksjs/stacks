/**
 * Which requests the views server hands to the API process.
 *
 * In the split topology the views server answers stx page renders and forwards
 * everything else. It decided what "everything else" meant with a fixed rule -
 * the `/api/**` prefix, or a mutating verb - which made a plain `GET /health`
 * declared on the API process unreachable, and pushed URL design around an
 * internal deployment detail (stacksjs/stacks#2230).
 *
 * The route table cannot be consulted from the views process: it is registered
 * in the API process, which is a separate process under `buddy dev` and
 * potentially a separate host in production. So the app states it here, the way
 * a Next app states `rewrites()`.
 *
 * Note that stx runs its request hook BEFORE static file serving, so a path
 * listed here shadows a `public/` file of the same name.
 */
export interface ApiProxyOptions {
  /**
   * Extra path prefixes to forward. `/api/` is always forwarded and does not
   * need listing; anything here is in addition to it.
   *
   * @example ['/oauth/', '/webhooks/']
   */
  prefixes?: string[]

  /**
   * Exact paths to forward, whatever the verb.
   *
   * @example ['/health', '/me']
   */
  paths?: string[]

  /**
   * Verbs always forwarded, whatever the path.
   *
   * Defaults to `['POST', 'PUT', 'PATCH', 'DELETE']` - verbs that never match a
   * static page render. Setting this REPLACES the default, so include those
   * four unless you mean to stop forwarding them.
   */
  methods?: string[]
}

/**
 * **Server Options** - `config/server.ts`.
 *
 * HTTP body limits and views behavior in the split views/API topology, shared by
 * `buddy dev` and `buddy serve`.
 */
/**
 * URLs the site used to have, and where they go now.
 *
 * A site that replaces an older one inherits its URLs, and a 301 is the only
 * thing that carries their standing in a search index across to the new page.
 * Keys are the old paths; values are either the new path or an object.
 *
 * ```ts
 * redirects: {
 *   '/old-page': '/new-page',
 *   '/summer-sale': { to: '/specials', status: 302 },
 *   '/docs': { to: 'https://docs.example.com', preserveQuery: false },
 * }
 * ```
 *
 * A rule written as `/section/*` claims that subtree, appending whatever
 * followed the prefix to the target. It is the one wildcard form: moving a
 * section whose pages are dynamic cannot be written as exact rules. An exact
 * rule always wins over a subtree one.
 *
 * Matching is otherwise exact on the path, ignoring a trailing slash. Rules are answered
 * before a page is looked for and before `public/` is searched, so a rule
 * shadows a static file of the same name — the same caveat as `proxy.paths`.
 * Anything under `/api/` is ignored.
 *
 * `buddy dev` prints the effective rules at boot.
 */
export type RedirectsOptions = Record<string, string | {
  /** Where to send the request. A path, or an absolute URL to leave the site. */
  to: string
  /** Defaults to 301. Use 302 for something genuinely temporary. */
  status?: number
  /** Carry the incoming query string onto the target. Defaults to true. */
  preserveQuery?: boolean
}>

/**
 * Paths the API process answers under a different path.
 *
 * `proxy.paths` forwards a path unchanged, which is enough when the API
 * registered that same URL. It is not enough when the public path and the
 * registered route differ — `routes/api.ts` carries an `/api` prefix, so a
 * handler whose home is the site root is registered at `/api/...` and the root
 * path 404s with nothing to say why.
 *
 * ```ts
 * rewrites: {
 *   '/sitemap.xml': '/api/sitemap.xml',
 *   '/sitemap-trails-*': '/api/sitemap-trails-*',
 *   '/.well-known/': '/api/well-known/',
 * }
 * ```
 *
 * Unlike a redirect this is invisible to the client: the request is answered
 * where it was made, so the URL a crawler indexes is the one it asked for. Use
 * a redirect when the URL genuinely moved, and a rewrite when it did not.
 *
 * A rule ending in `*` claims every path starting with it and appends the
 * remainder to the target — one rule for a chunked resource whose count
 * changes. An exact rule beats a prefix one; the longest prefix wins among
 * prefixes. Rules are answered before a page is looked for and before
 * `public/` is searched, so one shadows a static file of the same name.
 * A rewrite whose source is already under `/api/` is ignored.
 */
export type RewritesOptions = Record<string, string>

/**
 * Hosts whose home page is a page of the site.
 *
 * ```ts
 * domains: {
 *   '{username}.example.com': '/{username}',
 *   'shop.example.com': '/store',
 * }
 * ```
 *
 * `chris.example.com` then renders exactly what `example.com/chris` renders —
 * the same view, `resources/views/[username].stx`, with the same
 * `route.params.username` — while the address bar keeps the host. It is how a
 * profile, a team or a shop gets a domain of its own on a site that is
 * otherwise one app, the way GitHub Pages or a Substack subdomain does.
 *
 * Only the host's root is routed. Every other path on that host (assets,
 * `/api`, the other pages a navigation bar links to) is the site's own,
 * answered as on the main domain, so one page can be given a domain without
 * the rest of the site breaking under it.
 *
 * A label written `{name}` matches exactly one DNS label, so the pattern
 * above matches `chris.example.com` but neither the bare apex nor
 * `a.b.example.com`. Literal hosts win over parameterised ones. The host is
 * read from `X-Forwarded-Host` first, as a gateway in front sends it.
 *
 * Routing the requests here is half of it: the hostnames must also reach the
 * server. With ts-cloud, list `*.example.com` in the site's `aliases` (see
 * `config/cloud.ts`) and the deploy adds the wildcard DNS record, the gateway
 * route and a wildcard certificate.
 *
 * Answered by stx's own router (`serve({ domains })`, stx >= 0.2.410) under
 * both `buddy dev` and `buddy serve`; `buddy dev` prints the routes at boot.
 */
export type DomainRoutes = Record<string, string | DomainRouteTarget>

/**
 * A domain route that also says where the rest of the site lives.
 *
 * ```ts
 * domains: {
 *   '{username}.example.com': { to: '/{username}', elsewhere: 'https://example.com' },
 * }
 * ```
 *
 * The host's root is still the page. Any other page on it redirects to
 * `elsewhere` (`chris.example.com/pricing` → `example.com/pricing`), while
 * its assets, `/api` and `public/` files are answered in place for the page
 * at the root. A browser keeps a session per origin, so without this a
 * visitor who signs in from a profile's own domain is signed in to that
 * domain alone, and goes on using the app under someone else's name.
 * stx >= 0.2.411.
 */
export interface DomainRouteTarget {
  /** The page the host's root renders, with `{name}` placeholders. */
  to: string
  /** Where the host's other pages live: an origin like `https://example.com`. */
  elsewhere?: string
  /**
   * Restrict the domain to read-only requests for its root page and these
   * additional exact paths, directory patterns ending in `/*`, or file
   * patterns ending in `.*` within one directory.
   *
   * An empty list serves just the root page. With both options, `only` takes
   * precedence over `elsewhere`. Deploy the origin behind a gateway that
   * overwrites X-Forwarded-Host with the gateway's selected hostname.
   */
  only?: readonly string[]
}

export interface ServerConfig {
  /** Record completed HTTP metadata in the native Request model table. Off by default. */
  captureRequests?: boolean | {
    enabled?: boolean
    /** Exact paths or prefixes ending in /* to omit, in addition to framework traffic. */
    exclude?: string[]
  }
  /**
   * Maximum HTTP request-body bytes for Buddy's API and views listeners.
   * Include multipart framing above any per-file upload limit. Omit to keep
   * Bun's default ceiling; actions still validate their own file limits.
   */
  maxRequestBodySize?: number
  /**
   * Idle connection timeout in seconds passed to Bun.serve.
   */
  idleTimeout?: number
  /**
   * Maximum duration in milliseconds to wait for an incoming request handler
   * before timing out.
   */
  requestTimeout?: number
  /**
   * Timeout in milliseconds for upstream API proxy requests forwarded by the
   * views server.
   */
  proxyTimeoutMs?: number
  /** Headers on matching response paths. Keys are exact paths or prefixes ending in /*. */
  headers?: Record<string, Record<string, string>>
  /** Which requests reach the API process. See {@link ApiProxyOptions}. */
  proxy?: ApiProxyOptions

  /** Old URLs and where they go now. See {@link RedirectsOptions}. */
  redirects?: RedirectsOptions

  /**
   * Whether a page's URL ends in a slash, so each page has one URL.
   *
   * `'never'` answers `/pricing/` with a 301 to `/pricing`; `'always'` answers
   * `/pricing` with a 301 to `/pricing/` (paths ending in a file name, such as
   * `/feed.xml`, are left alone). `'ignore'` serves both. Only GET and HEAD
   * are redirected, and never under `/api/`. Hosts that should redirect to
   * the app's own are `app.redirectUrls`.
   *
   * @default 'ignore'
   */
  trailingSlash?: 'never' | 'always' | 'ignore'

  /** Root paths the API serves under another path. See {@link RewritesOptions}. */
  rewrites?: RewritesOptions

  /** Hosts whose home page is a page of the site. See {@link DomainRoutes}. */
  domains?: DomainRoutes

  /** How rendered pages are cached. See {@link ServerCacheOptions}. */
  cache?: ServerCacheOptions

  /** Security headers on rendered pages. See {@link ServerSecurityOptions}. */
  security?: ServerSecurityOptions

  /** How many pages render at once, and who waits. See {@link ServerRenderOptions}. */
  render?: ServerRenderOptions
}

/**
 * Admission to the views server's page renderer.
 *
 * Every page render takes one of a fixed number of slots; past those a request
 * waits in a bounded queue, and past the queue it is refused with a 503. Unset,
 * stx's own defaults stand (4 slots, 32 waiting, 15 seconds).
 *
 * `background` is for traffic an application can name but should not refuse:
 * signed-out visits to the pages its robots.txt tells crawlers not to walk,
 * say. A crawler that ignores robots.txt otherwise fills every slot and every
 * waiting place, and the whole site answers "busy" to everybody. Lowered
 * requests share their own few slots, wait behind every person, and are told
 * to come back later rather than at once.
 */
export interface ServerRenderOptions {
  /** Page renders at once. stx default: 4. */
  concurrency?: number
  /** Requests waiting for a slot. stx default: 32. */
  queueLimit?: number
  /** Longest wait before a 503, in milliseconds. stx default: 15000. */
  queueTimeoutMs?: number
  /**
   * Say in the server's log what the renderer is doing: each render that ran
   * longer than `slowMs`, named with its path and wait, and once every
   * `intervalMs` that had traffic, one line of totals by class. Off unless
   * set. Needs bun-plugin-stx 0.2.952 or newer.
   */
  report?: {
    slowMs?: number
    intervalMs?: number
  }
  background?: {
    /**
     * True for a request to render in the background class. Asked for every
     * page request before it renders, so it must be cheap, and it can only
     * lower a request: a prefetch stays background whatever this says. One
     * that throws or rejects leaves the request as it was. It may be async,
     * for a session that has to be looked up to be believed.
     */
    match: (request: Request) => boolean | Promise<boolean>
    /** Background renders at once. stx default: half the slots, at least 1. */
    concurrency?: number
    /** Background requests waiting. stx default: the queue less the slots. */
    queueLimit?: number
    /** `Retry-After` on a refused background request, in seconds. stx default: 1. */
    retryAfterSeconds?: number
  }
}

/**
 * How the views server caches what it renders.
 *
 * Off by default: a page whose content depends on who is asking must not be
 * handed to the next visitor, and the server cannot know which pages those are
 * without being told.
 */
export interface ServerCacheOptions {
  /**
   * Keep compiled renders in memory instead of rendering each request.
   *
   * Worth it when views are shells — markup whose data arrives later from the
   * API — and wrong when a view renders the record it is about, because then
   * the cache is holding one record's page.
   */
  renders?: boolean

  /**
   * What a cached render is keyed by.
   *
   *  - `request` (default) — the whole request, so two URLs never share a
   *    render. Also the cookies and the client address, which means a page
   *    effectively caches per visitor.
   *  - `source` — the view FILE alone. One render of `trail/[id].stx` is
   *    served for every trail it answers. Correct for a data-free shell, and
   *    the reason a `<script server>` block cannot vary such a page per
   *    record: whichever record rendered first would supply the markup for
   *    all of them.
   *  - `url` - the address: the view file, the host, the path, the query
   *    string and the locale. One render answers every anonymous visitor to
   *    that address, and `post/[slug].stx` keeps one per slug. For a public
   *    site rendered on the server from data that changes only with a deploy
   *    (marketing pages, a blog). A request that carries anything of a
   *    visitor's own (a sign-in, a session, any cookie but the CSRF one) is
   *    rendered for that visitor and never kept, and a page can opt out with
   *    `definePageMeta({ cache: false })`. Needs stx 0.2.930 or newer.
   */
  renderVary?: 'request' | 'source' | 'url'

  /**
   * Fill the render cache as soon as the server listens, by requesting up to
   * 512 pages in the app's sitemap (`/sitemap.xml`, dynamic `seo.sitemap.entries`
   * included) through the new worker's request pipeline.
   *
   * On by default when `renderVary` is `url` or `source`: every deploy starts
   * a new process with an empty cache, and without this each page's first
   * visitor after it waits for the full render. Set `false` to turn it off.
   * Ignored for `request`, whose entries no other visitor would ever get.
   */
  prewarm?: boolean

  /**
   * `Cache-Control` for successful HTML documents.
   *
   * Declaring this asserts that these pages are the same for everybody. It
   * REPLACES the `no-store` the page pipeline puts on a render — a version
   * that only filled in a missing header would never fire.
   *
   * Two things withdraw the assertion, both enforced by the framework rather
   * than left to the app: a response that sets a cookie (per-visitor by
   * definition — a shared cache would serve that cookie to whoever asks next),
   * and a request that arrived authenticated (a bearer token, or a session
   * cookie — the page may hold someone's data even when the response sets
   * nothing). The CSRF double-submit cookie is not treated as a session; every
   * visitor has one, and counting it would make every page uncacheable.
   */
  documents?: {
    /** Seconds a cache may serve the document without asking. */
    maxAge?: number
    /** Seconds it may keep serving a stale copy while it revalidates. */
    staleWhileRevalidate?: number
  }
}

/** Security headers the views server puts on rendered pages. */
export interface ServerSecurityOptions {
  /**
   * Paths another origin is allowed to frame.
   *
   * `X-Frame-Options: SAMEORIGIN` is omitted for these; every other header
   * still applies. An entry ending in `/` is a prefix, anything else is an
   * exact path.
   */
  embeddable?: readonly string[]

  /**
   * `Strict-Transport-Security` on pages. Sent by default when `APP_URL` is
   * https on a real host (not `localhost`, `*.localhost`, `*.test` or an IP
   * loopback): `max-age=31536000; includeSubDomains`. `false` turns it off; a
   * string replaces the value (for `preload`).
   */
  hsts?: boolean | string

  /**
   * `Cross-Origin-Opener-Policy` on pages. Default `same-origin-allow-popups`,
   * which isolates the page from windows that open it while keeping the
   * popups it opens (OAuth, payment) able to report back. `false` turns it off.
   */
  crossOriginOpenerPolicy?: string | false

  /**
   * `Permissions-Policy` features, merged over the defaults, which turn off only
   * features no stx composable uses: `browsing-topics`, `usb`, `serial`, `hid`,
   * `bluetooth`, `midi`. A value is the allowlist as the header writes it:
   * `'()'` for none, `'self'`, `'(self "https://js.stripe.com")'`. `false`
   * turns the header off.
   */
  permissionsPolicy?: Record<string, string> | false

  /**
   * A Content-Security-Policy on pages. Off by default. `true` enforces it,
   * `'report-only'` (or `{ reportOnly: true }`) only reports, which is how to
   * find out what a page would break before enforcing. `directives` merge over
   * the defaults (`default-src 'self'`, inline styles allowed, `object-src
   * 'none'`, `base-uri`/`form-action`/`frame-ancestors 'self'`); `false` drops
   * one. Set `stampHtmlNonces: true` to opt in to a post-render HTMLRewriter
   * pass that stamps a fresh per-response `nonce="..."` on every `<script>`
   * tag (off by default; prefer passing `cspNonce()` directly into trusted
   * templates). By default, enforcement blocks inline event attributes and
   * runtime evaluation of stx template expressions.
   */
  csp?: boolean | 'report-only' | {
    reportOnly?: boolean
    directives?: Record<string, readonly string[] | false>
    reportUri?: string
    /**
     * Opt-in post-render HTMLRewriter pass that stamps `nonce="..."` on every
     * `<script>` tag. Defaults to `false` because blindly noncing post-render
     * HTML also nonces attacker-injected `<script>` tags; prefer passing
     * `cspNonce()` directly into trusted templates.
     */
    stampHtmlNonces?: boolean
  }
}

export interface ServerOptions {
  type?:
    | 'frontend'
    | 'backend'
    | 'api'
    | 'library'
    | 'desktop'
    | 'docs'
    | 'email'
    | 'admin'
    | 'system-tray'
    | 'database'
  host?: string
  port?: number
  open?: boolean
}
