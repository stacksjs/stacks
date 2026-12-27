import type { AuthCredentials } from './oauth'
import type { AuthenticatedUser, RequestInstance } from './request'

/**
 * The browser cookie that carries a personal access token.
 *
 * One name, in one place. Before stacksjs/stacks#2236 there were two: the
 * writer (`authCookie()`) defaulted to `stacks_auth` while every reader looked
 * for `config.auth.defaultTokenName` (`auth-token`), so a cookie the framework
 * set was never one the framework read.
 */
export interface AuthCookieConfig {
  /**
   * Cookie name. Must be a valid RFC 6265 token: no spaces, no separators.
   * @default 'auth-token'
   */
  name?: string
  /** Path the cookie is sent for. @default '/' */
  path?: string
  /** Domain, for sharing one session across subdomains. */
  domain?: string
  /** Lifetime in seconds when issuance does not provide one. Browser sessions use their actual issued token lifetime. */
  maxAge?: number
  /**
   * Send only over HTTPS. Defaults from the configured app URL: HTTPS and
   * non-loopback hosts are secure, while plain-HTTP loopback development is not.
   */
  secure?: boolean
  /** @default 'Lax' — a link from an email arrives signed in; a cross-site POST does not. */
  sameSite?: 'Strict' | 'Lax' | 'None'
}

/**
 * Policy for access tokens issued to first-party browser sessions.
 *
 * These lifetimes are absolute and expressed in milliseconds. They are
 * separate from `idleTimeout`, which limits how long an otherwise-live session
 * may go unused, and from API/OAuth token settings, which remain unchanged.
 */
export interface BrowserSessionConfig {
  /** Baseline browser-session lifetime in milliseconds. Defaults to `tokenExpiry`. */
  baselineLifetime?: number
  /** Remembered browser-session lifetime in milliseconds. Defaults to `baselineLifetime`. */
  rememberedLifetime?: number
  /**
   * Whether browser issuance also creates a refresh credential.
   *
   * Defaults to `true` for backward compatibility. Set to `false` for a fixed
   * lifetime browser session whose cookie-carried access token is the only
   * credential issued.
   */
  withRefreshToken?: boolean
  /**
   * Same-origin path for successful HTML logout form submissions.
   * API clients continue to receive JSON. External URLs are rejected.
   */
  logoutRedirect?: string
}

export interface OAuthProviderScopeConfig {
  /** Human-readable permission shown on the consent screen. */
  description: string
  /** Resource keys this scope may authorize. */
  resources?: readonly string[]
}

export interface OAuthProviderResourceConfig {
  /** Audience value bound to tokens issued for this resource. */
  audience: string
  /** Human-readable resource name shown during consent. */
  description?: string
}

export interface OAuthProviderConsentWorkspace {
  /** Stable server-owned workspace identifier bound to the delegated grant. */
  id: string
  /** Human-readable workspace name shown on the consent page. */
  label: string
}

export interface OAuthProviderConsentWorkspaceContext {
  /** Current authenticated user. Never derived from the consent form body. */
  user: AuthenticatedUser
  /** Current server request, for application-owned membership resolution. */
  request: RequestInstance
}

export type OAuthProviderConsentWorkspaceResolver = (
  context: OAuthProviderConsentWorkspaceContext,
) => OAuthProviderConsentWorkspace | null | Promise<OAuthProviderConsentWorkspace | null>

/** Current subject and delegated grant presented to an OAuth policy hook. */
export interface OAuthProviderSubject {
  type: string
  id: number
  clientId: number
  grantId: string
  workspaceId: string | null
}

/**
 * Application-owned eligibility policy for delegated OAuth subjects.
 *
 * The default provider can verify that a user row still exists, but only the
 * application knows whether an account is disabled, suspended, or otherwise
 * barred from receiving delegated access.
 */
export type OAuthProviderSubjectEligibility = (
  subject: OAuthProviderSubject,
) => boolean | Promise<boolean>

export interface OAuthProviderConfig {
  /** The authorization server is opt-in and remains unavailable when false or absent. */
  enabled?: boolean
  /** Canonical absolute issuer URL. Never inferred from an inbound Host header. */
  issuer?: string
  /** Endpoint paths or same-origin URLs published by provider discovery. */
  endpoints?: {
    authorization?: string
    token?: string
    revocation?: string
    introspection?: string
  }
  /** Opt-in RFC 7591 authorization-code client registration, restricted to these redirect origins. */
  dynamicRegistration?: { endpoint?: string, allowedRedirectOrigins: readonly string[] }
  /** Permissions an authorization request may ask the user to grant. */
  scopes?: Record<string, OAuthProviderScopeConfig>
  /** APIs or workspaces delegated tokens may target. */
  resources?: Record<string, OAuthProviderResourceConfig>
  /** Which client kinds may be registered. Both are allowed by default. */
  clientTypes?: readonly ('confidential' | 'public')[]
  /** Permit confidential machine clients to use the client-credentials grant. */
  clientCredentials?: boolean
  /** Permit authorized resource servers to introspect delegated tokens. */
  introspection?: boolean
  /** Recheck current account or service-principal eligibility at token boundaries. */
  subjectEligibility?: OAuthProviderSubjectEligibility
  /** Absolute lifetimes in milliseconds. */
  lifetimes?: {
    authorizationRequest?: number
    authorizationCode?: number
    accessToken?: number
    refreshToken?: number
  }
  consent?: {
    /** How long an approval may be reused. Zero requires consent every time. */
    rememberFor?: number
    /** Overridable stx view used for approve and deny. */
    view?: string
    /**
     * Resolve the current user's workspace from authoritative application data.
     * Called once when rendering consent and again immediately before approval.
     */
    resolveWorkspace?: OAuthProviderConsentWorkspaceResolver
  }
}

export interface AuthOptions {
  /** Runs inside self-service erasure before disabling the account. Throw an HttpError to refuse the request. */
  beforeUserDelete?: (userId: number) => void | Promise<void>

  /**
   * The `auth` gate that `feature('auth')` reads. When `false`, `@stacksjs/orm`
   * does not load the framework's account-family models - `Team`,
   * `TeamMember`, `Referral`, `SocialAccount`, `Subscriber`, `Subscription`,
   * `Site`, `MagicLinkToken`, `GdprRequest` and the rest of its `'auth'`
   * manifest rows. Missing means on.
   *
   * It does not mount or unmount the auth routes (`/login`, `/register`,
   * 2FA, tokens). Those are the `auth` bundle of `STACKS_DEFAULT_ROUTES`,
   * because this ships `true` in every app and gating routes on it would mount
   * them into every app running with `dashboard` off (stacksjs/stacks#2867).
   */
  enabled?: boolean
  /** Optional deploy-target gate, e.g. `['production']`. */
  env?: string[]
  /**
   * The default authentication guard to use
   */
  default: string

  /**
   * The authentication guards available
   */
  guards: {
    [key: string]: {
      /**
       * The authentication driver to use
       */
      driver: 'session' | 'token'

      /**
       * The authentication provider to use
       */
      provider: string
    }
  }

  /**
   * The authentication providers available
   */
  providers: {
    [key: string]: {
      /**
       * The database driver to use
       */
      driver: 'database'

      /**
       * The database table to use
       */
      table: string
    }
  }

  /**
   * The username field used for authentication
   */
  username: string

  /**
   * The password field used for authentication
   */
  password: string

  /**
   * The access-token expiry time in milliseconds. Defaults to 1 hour —
   * the matching refresh token below covers the longer-lived window.
   */
  tokenExpiry: number

  /**
   * The refresh-token expiry time in milliseconds. Defaults to 30 days.
   * Refresh tokens are single-use and rotate on every refresh exchange.
   */
  refreshTokenExpiry?: number

  /**
   * How long a session may go **unused** before it stops working, in
   * milliseconds. Zero means no idle limit. Unset, it is 15 minutes under a
   * compliance profile and no limit without one (stacksjs/stacks#3602).
   *
   * Distinct from `tokenExpiry`, which bounds how long a session may live at
   * all. This bounds how long it may live untouched, which is the one that
   * matters for a browser left open on a machine somebody walked away from -
   * an absolute expiry alone lets that session work for its full term. A
   * refresh does not bring an idle session back.
   *
   * Off without a profile on purpose. An idle timeout is a policy about a
   * deployment's physical security rather than a property of the framework,
   * and one imposed by surprise reads to the person it logs out as being
   * logged out at random.
   */
  idleTimeout?: number

  /**
   * How long a session may last from sign-in, however often it is refreshed,
   * in milliseconds. Zero means no limit. Unset, it is 12 hours under a
   * compliance profile and no limit without one (stacksjs/stacks#3602).
   *
   * `refreshTokenExpiry` bounds each refresh token, and every refresh issues
   * a new one, so without this a browser that keeps refreshing stays signed
   * in for good. It caps refresh tokens, the access tokens issued beside
   * them, browser-session lifetimes and database sessions. Tokens issued
   * without a refresh token, such as an API token with a fixed expiry, are
   * not sessions and are left alone.
   */
  sessionLifetime?: number

  /**
   * Whether a remember-me cookie may sign a person back in when their session
   * has ended. It does that without a password, so it also undoes the idle
   * timeout and the session lifetime. Unset, it is off under a compliance
   * profile and on without one (stacksjs/stacks#3602).
   */
  rememberMe?: boolean

  /**
   * Whether security events are written to the `security_events` table:
   * sign-ins and failed sign-ins, sign-outs, password resets and changes, MFA
   * turned on or off, roles and permissions granted or revoked, and tokens and
   * API keys created or revoked, each with the account, who acted, the IP
   * address, the user agent and the request id. The table is a hash chain, so
   * `buddy audit-log:verify` shows a row that was changed or deleted.
   *
   * Unset, it is on under a compliance profile and off without one
   * (stacksjs/stacks#3608). The events are dispatched either way, so an app's
   * own listeners hear them whatever this says.
   */
  securityEvents?: boolean

  /** Make built-in identity writes fail if their audit row cannot be written. On under a compliance profile. */
  identityAudit?: boolean

  /**
   * How long a user's roles and permissions are cached, in milliseconds.
   * Defaults to 30 seconds; zero turns the cache off.
   *
   * The cache is per process, so this is how long a revoke made in one
   * worker can take to reach another. Within a process a change applies at
   * once.
   */
  rbacCacheTtl?: number
  /** Audited support viewing. Disabled unless explicitly enabled by the host. */
  impersonation?: {
    enabled: boolean
    /** Reject suspended or otherwise ineligible actors and subjects. */
    eligible: (userId: number) => boolean | Promise<boolean>
    /** Resolved tenant identity for privileged access audits. Never return raw request data. */
    workspaceId?: (request: Request, subjectId: number) => string | number | null | Promise<string | number | null>
  }

  /** First-party browser-session expiry and refresh policy. */
  browserSession?: BrowserSessionConfig

  /** Opt-in OAuth 2.0 authorization server configuration. */
  oauthProvider?: OAuthProviderConfig

  /**
   * @deprecated Read by nothing: automatic rotation cannot return the
   * replacement bearer, and the scheduler warns when this is set. Use
   * `Auth.rotateToken()` or a refresh-token exchange instead.
   */
  tokenRotation?: number

  /**
   * **Prune Tokens**
   *
   * Whether the scheduler deletes expired tokens, and revoked ones older than
   * 7 days, every day at 03:15 (what `buddy auth:prune` does). An app that
   * schedules `auth/prune` itself keeps its own timing.
   *
   * @default true
   */
  pruneTokens?: boolean

  /**
   * The token abilities that are granted by default
   */
  defaultAbilities: string[]

  /**
   * The label written to a personal access token's `name` column.
   *
   * Per-token and human-readable — it is what a "your active sessions" list
   * shows, and `createTokenForUser(user, { name: 'iPhone' })` overrides it.
   *
   * It is NOT the auth cookie's name, although four separate readers used to
   * treat it as one (stacksjs/stacks#2236). That overload could not hold: one
   * key cannot be both a per-row label and a single wire identifier, and an
   * app setting `defaultTokenName: 'Web Session'` to tidy its sessions UI
   * silently renamed the cookie those readers looked for — to a string with a
   * space in it, which RFC 6265 does not permit in a cookie name. Use
   * {@link AuthCookieConfig.name}.
   */
  defaultTokenName: string

  /**
   * The browser cookie that carries a personal access token.
   *
   * Used by `authCookie()` / `authCookieName()` in `@stacksjs/auth` and by
   * every framework reader that resolves a signed-in user from a request.
   */
  cookie: AuthCookieConfig

  /**
   * Password reset configuration
   */
  passwordReset: {
    /**
     * Token expiration time in minutes
     * @default 60
     */
    expire: number

    /**
     * Throttle time in seconds between password reset requests
     * @default 60
     */
    throttle: number

    /**
     * Reset-link URL template. Supports `{token}` and `{email}`
     * placeholders. Absolute templates (`https://…`) are used as-is;
     * path templates are prefixed with the app URL. Lets apps whose
     * reset page lives on a custom route reuse `passwordResets().sendEmail()`
     * instead of hand-rolling the send.
     * @default '/password/reset/{token}?email={email}'
     */
    url?: string
  }

  /** Opt-in discoverable passkeys. Origin defaults to config.app.url. */
  passkeys?: { enabled?: boolean, origin?: string, name?: string }

  /** Multi-factor authentication (stacksjs/stacks#3601). */
  mfa?: {
    /**
     * Who must have a second factor: `true` for every account, or
     * `{ roles: [...] }` for accounts holding any of those roles (matched by
     * name, in any guard; team-scoped roles do not count). An authenticator
     * app counts, and so does a passkey.
     *
     * An account that must have one and has none can still sign in, and is
     * then sent to `/two-factor/setup`: until it has a second factor it
     * reaches only the routes marked `auth:enrolling`, which are enrollment,
     * the account itself and signing out. An account whose only factor is a
     * passkey signs in with the passkey, not with its password alone.
     *
     * Unset, it is `true` under a compliance profile and `false` without one
     * (SOC 2 CC6.1, HIPAA 164.312(d)). Anything but a boolean or
     * `{ roles: string[] }` throws, so a misspelt setting never requires
     * nothing.
     */
    required?: boolean | { roles: string[] }
  }

  /**
   * What a new password must meet (stacksjs/stacks#3604), wherever one is
   * set: registration, a reset or account-setup link, and a change. A rule
   * left unset follows the compliance profile: 12 characters, the breach
   * check and a history of 5 with one; 8 characters and nothing else without.
   * A value the framework cannot read throws where it is read, so a misspelt
   * setting never weakens the policy.
   */
  passwordPolicy?: {
    /** The fewest characters, counted as Unicode code points: a whole number from 8 to 255. */
    minLength?: number
    /**
     * Refuse a password that has appeared in a data breach. The range
     * service is sent the first five characters of the password's SHA-1
     * hash, never the password or the rest of its hash (k-anonymity), and
     * answers with the hashes it knows under that prefix.
     *
     * `true` asks `https://api.pwnedpasswords.com/range/`. An object names
     * another service with the same API (`endpoint`, HTTPS unless it is on
     * this machine) or a timeout in milliseconds (default 3000, at most
     * 60000). A service that cannot answer in time lets the password
     * through, and the log says so.
     */
    breached?: boolean | { endpoint?: string, timeout?: number }
    /**
     * How many of the account's latest passwords, the current one included,
     * a new one may not repeat: a whole number from 0 to 24. `0` keeps no
     * history. The replaced hashes are kept in `password_histories`, as many
     * as the history needs and no more.
     */
    history?: number
  }

  /** Magic-link (passwordless) sign-in configuration. */
  magicLink?: {
    /**
     * Whether the magic-link endpoints are active.
     * @default false
     */
    enabled?: boolean

    /**
     * Link expiration time in minutes.
     * @default 15
     */
    expire?: number

    /**
     * Render a "Continue" button on the interstitial page instead of
     * auto-submitting the consume request. Slightly more friction, immune
     * to any scanner that executes page scripts.
     * @default false
     */
    confirmInteraction?: boolean

    /**
     * Relative application path used when the send did not specify one.
     * External or malformed destinations fall back to '/'.
     * @default '/'
     */
    redirectDefault?: string

    /**
     * Link URL template with a `{token}` placeholder. Absolute templates
     * are used as-is; path templates are prefixed with the app URL (or the
     * site's primary host on multi-site apps).
     * @default '/auth/magic/{token}'
     */
    url?: string
  }

  /**
   * Changing a signed-in account's email address (`POST /api/me/email`): the
   * confirmation link sent to the new address.
   */
  emailChange?: {
    /**
     * How long the link works, in minutes. Falls back to
     * `emailVerification.expire`, then 60.
     */
    expire?: number

    /**
     * Link URL template with a `{token}` placeholder. Absolute templates are
     * used as-is; path templates are prefixed with the app URL.
     * @default '/email/change/{token}'
     */
    url?: string

    /**
     * Where a browser lands after following the link, with `?email_changed=1`
     * or `?email_changed=0&reason=...` appended.
     * @default '/'
     */
    redirectTo?: string
  }

  /**
   * Email verification configuration
   */
  emailVerification?: {
    /**
     * Token expiration time in minutes
     * @default 60
     */
    expire?: number

    /**
     * Verification-link URL template. Supports `{id}` and `{token}`
     * placeholders. Absolute templates (`https://…`) are used as-is;
     * path templates are prefixed with the app URL. Lets apps whose
     * verify page lives on a custom route reuse `sendVerificationEmail()`
     * instead of hand-rolling the send.
     * @default '/verify-email/{id}/{token}'
     */
    url?: string

    /**
     * Where a browser lands after following a verification link, with
     * `?verified=1` or `?verified=0&reason=...` appended.
     * @default '/'
     */
    redirectTo?: string

    /**
     * Send the verification email when someone registers, after the
     * registration commits (stacksjs/stacks#3577).
     * @default false
     */
    sendOnRegister?: boolean
  }

  /**
   * Session-auth hardening options (stacksjs/stacks#1985).
   */
  session?: {
    /** Absolute database-backed browser session lifetime in milliseconds. Does not change API bearer expiry. @default 86400000 */
    lifetime?: number
    /**
     * Reject a session request whose IP / User-Agent no longer matches the
     * fingerprint captured at login (basic hijack detection). Off by default
     * because a changing client IP (mobile networks, VPNs) would otherwise
     * log the real user out. `true` enforces both fields; the object form
     * enforces each independently — enforcing only `userAgent` (stable)
     * avoids most false positives.
     * @default false
     */
    enforceFingerprint?: boolean | { ip?: boolean, userAgent?: boolean }
  }

  /**
   * Registration hardening options (stacksjs/stacks#1985).
   */
  registration?: {
    /**
     * Whether a duplicate-email registration returns a generic error instead
     * of "Email already exists".
     *
     * **On by default** (stacksjs/stacks#2281). Set it to `false` to get the
     * specific 409 back, accepting that the endpoint then confirms whether any
     * given address is registered. Only an explicit `false` disables it; unset
     * means protected.
     *
     * This closes the response-body oracle. Timing was equalized separately in
     * #1985. A fully non-enumerable flow — always respond success and notify
     * the existing account out-of-band — is a larger, separate opt-in, still
     * open as the second half of #2281.
     *
     * @default true
     */
    preventEnumeration?: boolean

    /**
     * How many registrations one client address, and one email address, may
     * attempt per hour, on top of the route's burst limit. Every attempt
     * counts, refused ones included. `false` turns a limit off; both are
     * multiplied by `config.security.rateLimit.scale` like every other limit.
     *
     * The address limit is deliberately loose: a classroom or an office signs
     * up from one address. Raise it for an onboarding event rather than
     * turning it off.
     *
     * @default { perIp: 20, perEmail: 5 }
     */
    rateLimit?: {
      perIp?: number | false
      perEmail?: number | false
    }

    /**
     * Give every newly registered user a team of their own: a `Team` named
     * after them ("Ada's Team") with them as its owner, created in the same
     * transaction as the user. With it a new user passes the `team`
     * middleware on their first request; without it they belong to no team
     * until someone adds them to one.
     *
     * @default false
     */
    personalTeams?: boolean

    /**
     * The terms a person agrees to by signing up. Set, the register form shows
     * a checkbox linking `url` (and `privacyUrl`), `RegisterAction` refuses a
     * sign-up that did not tick it with a 422, and `user:registered` carries
     * `termsVersion` and `termsAcceptedAt` so a listener can record what was
     * agreed to and when. A form rendered before `version` changed is refused
     * too, so nobody agrees to terms they were not shown.
     *
     * Unset, the checkbox links the dashboard's own `/terms` and `/privacy`
     * pages and nothing is checked on the server.
     */
    terms?: {
      /** Where the terms of service are read, such as `/legal/terms`. */
      url: string
      /** Where the privacy policy is read, linked beside the terms. Unset, that link goes to `url`. */
      privacyUrl?: string
      /** The version of the terms in force, such as a date: `2026-11-01`. */
      version: string
    }
  }

  /**
   * First-party API keys and the `api` middleware (stacksjs/stacks#3555).
   */
  apiKeys?: {
    /** The header a key is read from, besides `Authorization: Bearer`. @default 'X-Api-Key' */
    header?: string
    /** The prefix each kind of key starts with. @default { publishable: 'pk_', secret: 'sk_' } */
    prefixes?: { publishable?: string, secret?: string }
    /** How long a verified key is trusted without asking the database again, in seconds. @default 30 */
    cacheTtlSeconds?: number
    /** How long an unknown key is remembered as unknown, in seconds. @default 5 */
    negativeCacheTtlSeconds?: number
    /** How long `last_used_at` updates are gathered before they are written, in seconds. @default 60 */
    usageFlushSeconds?: number
    /**
     * The longest a key may live from when it is made, in milliseconds
     * (stacksjs/stacks#3607). A key made without an expiry is given one that
     * far ahead, and no key may be made or changed to outlive it. `false` or
     * `0` for no maximum.
     * @default 90 days under a compliance profile, else no maximum
     */
    maxLifetime?: number | false
  }

  /**
   * Team roles and seats (stacksjs/stacks#3590).
   */
  teams?: {
    /**
     * The roles a team member may hold, highest priority first. `owner` is
     * always a role and always first; list it or not. The order decides which
     * team is current for a user in several (`selectActiveTeam`), and the
     * names are what `team:<role>` middleware parameters and the `TeamMember`
     * and `TeamInvitation` validation accept.
     *
     * @default ['owner', 'admin', 'member', 'viewer']
     */
    roles?: string[]

    /**
     * The roles that manage the team's people through `/api/teams/{id}/...`:
     * invite, resend and revoke invitations, change a member's role, remove a
     * member. `owner` always does. Nobody can grant or take `owner` this way;
     * that is an ownership transfer.
     *
     * @default ['owner', 'admin']
     */
    managers?: string[]

    /**
     * The roles that may read but not write through routes behind the `team`
     * middleware, generated model APIs included: anything but GET, HEAD and
     * OPTIONS answers 403. A route that names the role itself
     * (`team:member,viewer`) still lets it in. `owner` is never read-only.
     *
     * @default [] - every member may write
     * @example ['viewer']
     */
    readOnly?: string[]

    /**
     * How many seats a team has, or null for no limit. Consulted when someone
     * is invited and when an invitation is accepted; active members and
     * pending, unexpired invitations both take a seat. Typically read from the
     * team's plan.
     */
    seatLimit?: (teamId: number) => number | null | undefined | Promise<number | null | undefined>

    /**
     * Runs when an owner deletes a team (`DELETE /api/teams/{id}`), before its
     * members, invitations and row are removed: revoke what the application
     * keeps for the team (API keys, webhooks), or throw an `HttpError` to
     * refuse (for example while a paid subscription is still running). The
     * hook also clears foreign-key references from application-owned tables.
     * The framework handles its default models and returns 409 with the
     * table names if application references remain.
     */
    beforeDelete?: (teamId: number) => void | Promise<void>
  }

  /**
   * Social sign-in policy (stacksjs/stacks#2276).
   */
  socials?: {
    /**
     * What happens when a provider identity has no link row yet:
     *
     * - `'link'` — a verified-email match links to the existing user, no
     *   match creates a new user. An UNVERIFIED provider email never links
     *   to an existing account regardless of this setting (account-takeover
     *   guard).
     * - `'create'` — never match by email; a first-time identity always
     *   becomes a new user.
     * - `'refuse'` — only identities linked beforehand may sign in.
     * @default 'link'
     */
    matching?: 'link' | 'create' | 'refuse'
    /**
     * Custom URI schemes a native app may pass as `?redirect_to=myapp://...`
     * during social sign-in (beyond `config.mobile.{ios,android}.urlSchemes`).
     */
    allowedReturnSchemes?: string[]
  }

  /**
   * The people who administer this application, by email address.
   *
   * `./buddy seed:admins` (safe on every deploy) makes each one hold
   * `adminRole`, creating the account when there is none: a verified address
   * and a password nobody knows, so its first sign-in is a password reset or
   * a social sign-in that links a verified address (`socials.matching`).
   * Grants only: an address taken off the list keeps its role until it is
   * removed with `removeRole`. A malformed or repeated address fails the
   * command, so a typo never silently grants nothing.
   *
   * @example admins: ['ops@example.com', 'founder@example.com']
   * @default []
   */
  admins?: string[]

  /**
   * The role `admins` hold. `false` provisions the accounts without a role,
   * for an application that grants its own authority after `provisionAdmins`.
   *
   * @default { name: 'admin', guard: 'web' }
   */
  adminRole?: { name: string, guard?: string } | false
}

export type AuthConfig = Partial<AuthOptions>

export interface AuthInstance {
  guard: string
  provider: string
  user?: AuthenticatedUser
  token?: string
}

export type GuardType = 'session' | 'token'
export type ProviderType = 'database'

export interface AuthDriver {
  attempt: (credentials: AuthCredentials) => Promise<boolean>
  validate: (token: string) => Promise<boolean>
  login: (credentials: AuthCredentials) => Promise<{ token: string } | null>
  logout: () => Promise<void>
  user: () => Promise<AuthenticatedUser | null>
  token: () => string | null
}

export interface Authenticatable {
  getAuthIdentifier: () => string | number
  getAuthPassword: () => string
  getRememberToken: () => string
  setRememberToken: (token: string) => void
}
