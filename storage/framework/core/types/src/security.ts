import type { CountryCode } from './cloud'
import type { DeepPartial } from './utils'

export interface FirewallOptions {
  enabled: boolean // default: true
  countryCodes: CountryCode[]
  ipAddresses: string[]
  queryString: string[]
  httpHeaders: string[]
  // ipSets: string[]
  rateLimitPerMinute: number
  useIpReputationLists: boolean
  useKnownBadInputsRuleSet: boolean
}
export type FirewallConfig = Partial<FirewallOptions>

/** Request shape passed to named `security.rateLimiters` callbacks. */
export interface RateLimiterRequest extends Request {
  readonly _apiKey?: { id?: number | string, [key: string]: unknown }
  readonly _apiKeyOwner?: { id?: number | string, [key: string]: unknown }
  readonly ip?: string
  [key: string]: unknown
}

export interface RateLimitBudget {
  max: number
  per: 'second' | 'minute' | 'hour' | 'day' | number
}

export interface RateLimitRefusalInfo {
  retryAfter: number
  limit: number
  headers: Record<string, string>
}

export interface SecurityRateLimiterConfig {
  key?: (request: RateLimiterRequest) => string | Promise<string>
  limit: RateLimitBudget | ((request: RateLimiterRequest) => RateLimitBudget | Promise<RateLimitBudget>)
  cacheSeconds?: number
  /**
   * Render the 429 yourself, for an API with its own error format. Gets the
   * seconds until the budget refills, the limit and the rate-limit headers,
   * which are added to whatever it returns. Default: the framework's JSON
   * refusal.
   */
  refusal?: (info: RateLimitRefusalInfo, request: RateLimiterRequest) => Response | Promise<Response>
}

/**
 * **Row scoping for generated API routes**
 *
 * A model's `useApi` trait generates `store` / `update` / `destroy` routes.
 * Whether those routes are scoped to a row the caller owns is decided by the
 * model: an explicit `ownership` config, or a `team_id` column, which is
 * auto-scoped to the caller's active team. A model that declares neither gets
 * routes with no row-level check - correct for a public catalog table, and a
 * footgun everywhere else, because declaring nothing is what a model does by
 * accident as well as on purpose.
 *
 * - `'deny'` (the default) does not register mutating routes for a model that
 *   has neither an ownership config nor a declared `ownership: false`. A model
 *   restores its writes by saying who owns a row, or by saying in as many words
 *   that nothing does.
 * - `'warn'` registers those routes and names the models at boot. This was the
 *   default through 0.74.x, and is the escape hatch for an app that needs the
 *   old posture while it works through its models.
 *
 * The default flipped to `'deny'` in stacksjs/stacks#2375: 62 of the
 * framework's own 82 `useApi` models generated store/update/destroy that any
 * authenticated caller could point at any row, because declaring nothing is
 * what a model does by accident as well as on purpose. Failing closed makes
 * the accident visible instead of shipping it.
 */
export type ApiRowScopingPolicy = 'warn' | 'deny'

/**
 * Which models publish the REST API their `useApi` trait describes.
 *
 * - `'all'` - every `useApi` model, the framework's own included.
 * - `'own'` (the default) - only the app's models in `app/Models`, overrides
 *   included. It was `'all'` until stacksjs/stacks#2954, which published ~80
 *   framework models' APIs over tables most apps never migrate.
 * - `'none'` - no generated model APIs.
 * - a list of model names - exactly those; `'own'` may be one of them, to mean
 *   the app's models plus the named framework ones.
 *
 * `STACKS_MODEL_APIS` overrides it (`own`, `none`, `all`, or `own,Product`).
 * It narrows the set and never adds one: a listed model still needs its own
 * `useApi` trait. stacksjs/stacks#2866.
 */
export type ModelApiSelection = 'all' | 'own' | 'none' | readonly string[]

export interface ApiSecurityOptions {
  /** @default 'deny' */
  rowScoping: ApiRowScopingPolicy

  /** @default 'own' */
  models: ModelApiSelection

  /**
   * How the generated OpenAPI document describes authentication
   * (stacksjs/stacks#3576). `auth` maps to the bearer token and the login
   * cookie by default; map your own middleware to schemes here, or to `null`
   * for middleware that authenticates nothing.
   *
   * @example
   * ```ts
   * openapi: {
   *   securitySchemes: { apiKeyAuth: { type: 'apiKey', in: 'header', name: 'X-Api-Key' } },
   *   middleware: { 'api-key': 'apiKeyAuth' },
   * }
   * ```
   */
  openapi?: {
    securitySchemes?: Record<string, { type: 'http' | 'apiKey' | 'oauth2' | 'openIdConnect' | 'mutualTLS', scheme?: string, bearerFormat?: string, in?: 'header' | 'query' | 'cookie', name?: string, description?: string, [extension: string]: unknown }>
    /** Middleware to scheme(s); `name:param` applies to that use only and wins over `name`. */
    middleware?: Record<string, string | string[] | null>
    /** The document's `info`: title, version and description of the API. */
    info?: { title?: string, version?: string, description?: string }
    /** The document's `servers`, e.g. `[{ url: 'https://api.example.com' }]`. */
    servers?: Array<{ url: string, description?: string }>
  }
}

/** Application-level rate limits: route `.rateLimit()`, `rateLimit()` and the auth lockout. */
export interface RateLimitSecurityOptions {
  /**
   * Multiplies every application rate limit and the login lockout threshold.
   * `1` (the default) is production. A test suite that signs in hundreds of
   * times sets something like `100` in its test env instead of turning limits
   * off, so the limits stay exercised. Must be a positive number.
   * `STACKS_RATE_LIMIT_SCALE` overrides it.
   */
  scale: number
}

/** One reviewed WAF rule exclusion. Guardian's exclusion wizard writes these. */
export interface WafRuleExclusion {
  /** OWASP CRS rule id to switch off. */
  ruleId: number
  /** Only for request paths matching this regular expression. Omit to switch it off everywhere. */
  pathPattern?: string
  /** Why, so the exclusion is reviewed rather than inherited forever. */
  reason: string
}

export interface WafRefusal {
  status: number
  ruleId?: number
  reason: 'rule' | 'body_too_large' | 'unavailable'
}

/**
 * The web application firewall (zig-waf) in front of the app.
 *
 * On box deploys it becomes ts-cloud's `infrastructure.compute.waf`; anything `config/cloud.ts`
 * sets there explicitly still wins, field by field. On AWS deploys the options AWS WAF cannot
 * express are reported rather than silently dropped.
 *
 * The default mode is `detection`: rules score and log, nothing is refused. Switching to
 * `blocking` is a deliberate change after reading the detection log; nothing does it for you.
 */
export interface WafSecurityOptions {
  /** @default 'detection' */
  mode?: 'off' | 'detection' | 'blocking'
  /** OWASP CRS paranoia level. 1 is the only level safe unattended. @default 1 */
  paranoiaLevel?: 1 | 2 | 3 | 4
  /** Inbound anomaly score at which `blocking` mode refuses a request. @default 5 */
  inboundThreshold?: number
  /** Outbound anomaly score threshold. @default 4 */
  outboundThreshold?: number
  /** Largest request body inspected, in bytes. */
  maxBodyBytes?: number
  /** Maximum number of request headers inspected in-process. @default 128 */
  maxHeaderCount?: number
  /** Maximum bytes of request headers inspected in-process. @default 65536 */
  maxHeaderBytes?: number
  /** Maximum request-target bytes inspected in-process. @default 8192 */
  maxRequestTargetBytes?: number
  /** Customize the response when the in-process middleware refuses a request. */
  refusal?: (info: WafRefusal, request: Request) => Response | Promise<Response>
  /** Paths never inspected. Each one is an unguarded route. */
  bypassPaths?: string[]
  /** Reviewed rule exclusions. */
  exclusions?: WafRuleExclusion[]
  /** Ship audit events to Guardian. Typically read from GUARDIAN_INGEST_URL / GUARDIAN_INGEST_TOKEN. */
  forward?: { url: string, token: string, intervalSeconds?: number }
  /**
   * SecLang rule files for the in-process `waf` middleware, in load order: an OWASP CRS checkout's
   * `crs-setup.conf` then its `rules/*.conf`, or your own. zig-waf bundles no rules, so the
   * middleware refuses to start without them. Relative paths resolve from the project root.
   */
  rules?: string[]
  /** zig-waf's shared library for the `waf` middleware (`libzig-waf.dylib` / `.so`). Falls back to `ZIG_WAF_LIBRARY`. */
  library?: string
  /** Where the rules' `.data` files are. Defaults to the last rule file's directory (a CRS checkout's `rules/`). */
  dataDir?: string
  /** HTTP methods the `waf` middleware lets through. @default ['GET', 'HEAD', 'POST', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'] */
  allowedMethods?: string[]
}

/**
 * A password in front of everything a deployment serves: pages, public files
 * and the API, in any environment, production included.
 *
 * Setting `APP_ACCESS_PASSWORD` in that environment's `.env.<name>` file is all
 * it takes (`buddy protect staging`). These options tune it.
 */
export interface PasswordProtectionOptions {
  /**
   * The password. Leave this unset and use `APP_ACCESS_PASSWORD`, which wins
   * over it: each environment has its own env file, encrypted at rest, while
   * this file is committed.
   */
  password?: string
  /** The username HTTP Basic must send. Unset accepts any. `APP_ACCESS_USERNAME` wins over it. */
  username?: string
  /**
   * Refuse to serve without a password: `true` for every environment, or the
   * names of the ones that must have it, e.g. `['staging', 'development']`.
   * Such an environment answers 503, and `buddy deploy` stops, until
   * `APP_ACCESS_PASSWORD` is set.
   */
  required?: boolean | readonly string[]
  /** Seconds a visitor stays in after giving the password. @default 604800 (7 days) */
  lifetime?: number
  /**
   * Paths reachable without the password: exact, or everything under one
   * written with a trailing `/*`. For callers that cannot give it, such as
   * your own webhooks. Adds to `APP_ACCESS_ALLOW` (comma-separated).
   */
  allow?: readonly string[]
  /** Addresses or CIDR ranges let in without the password. Adds to `APP_ACCESS_ALLOW_IPS`. */
  allowIps?: readonly string[]
  /** A line shown on the password page. */
  message?: string
  /**
   * One of the app's own pages to show instead of the plain password page,
   * e.g. `/coming-soon`. A visitor without the password is sent there from
   * every address, and `<AccessForm />` on it takes the password and returns
   * them to the page they wanted. Only that page opens: list the fonts, images
   * and stylesheets it loads in `allow`.
   */
  page?: string
  /**
   * The cookie's `Domain`, e.g. `staging.example.com`, when pages on one
   * subdomain call the API on another. Unset keeps the cookie to one host.
   */
  cookieDomain?: string
}

export interface SecurityOptions {
  driver: 'aws'

  /** A password in front of the whole app. On wherever `APP_ACCESS_PASSWORD` is set. */
  passwordProtection?: PasswordProtectionOptions

  firewall: FirewallOptions

  /** Web application firewall. Unset leaves each deploy target's own defaults in place. */
  waf?: WafSecurityOptions

  /** Security defaults for the routes a model's `useApi` trait generates. */
  api: ApiSecurityOptions

  /**
   * Named rate limiters, used as `.middleware('throttle:<name>')`
   * (stacksjs/stacks#3556). `key` decides whose budget a request spends
   * (default: the API key, then the user, then the address); `limit` decides
   * its size and may be async, to read the caller's plan. A resolved limit is
   * cached per key for `cacheSeconds` (60). Limits are shared between
   * processes only when the cache driver is Redis.
   *
   * @example
   * ```ts
   * rateLimiters: {
   *   api: {
   *     key: request => `team:${request._apiKeyOwner?.id ?? 'anonymous'}`,
   *     limit: async request => ({ max: await planLimit(request), per: 'minute' }),
   *   },
   * }
   * ```
   */
  rateLimiters?: Record<string, SecurityRateLimiterConfig>

  rateLimit: RateLimitSecurityOptions

  /**
   * Proxies whose `X-Forwarded-For` / `Forwarded` headers name the client, as
   * addresses or CIDR ranges. The client address feeds rate limits, lockouts,
   * session records and the maintenance allow-list.
   *
   * Unset (the default) trusts loopback, private and link-local networks: a
   * gateway on the same box or private network. Set it to your load
   * balancer's ranges when other hosts share that network (a shared VPC, a
   * container platform), or to `[]` when nothing sits in front of the app, so
   * a neighbour cannot pick its own address by writing a header.
   */
  trustedProxies?: readonly string[]
}

export type SecurityConfig = DeepPartial<SecurityOptions>
