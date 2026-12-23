---
name: stacks-auth
description: Use for authn/z - passkeys, TOTP/2FA, RBAC, gates, policies, sessions, tokens, email verification, resets, and rate limiting. Covers @stacksjs/auth, config/auth.ts, app/Gates.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Authentication & Authorization

The `@stacksjs/auth` package provides comprehensive authentication and authorization for Stacks applications, built on `@stacksjs/ts-auth`.

## Key Paths

- Core package source: `storage/framework/core/auth/src/`
- Configuration: `config/auth.ts`
- Security config: `config/security.ts`
- Hashing config: `config/hashing.ts`
- Application gates: `app/Gates.ts`
- Application middleware: `app/Middleware/`
- Middleware aliases: `app/Middleware.ts`
- Auth types: `storage/framework/core/types/src/auth.ts`

## Changing the sign-in flow: `buddy make:auth`

Login, registration, two-factor sign-in, logout and password reset already run
from the framework defaults: `defaults/routes/auth.ts` serves them, and nothing
has to be copied for them to work. `buddy make:auth` is for changing them. It
copies the files that make up the flow to the paths the framework reads before
its own:

- pages: `resources/views/login.stx`, `register.stx`, `forgot-password.stx`,
  `password/reset/[token].stx`;
- the components they render, under `resources/components/Dashboard/Auth/`.
  Each page is a thin wrapper: `LoginDashboard` signs in and redirects, `Login`
  is the form, `AuthCard` the shared card. Change the form in `Login.stx`;
- the actions the default routes name, under `app/Actions/Auth/` and
  `app/Actions/Password/`, plus `app/password-policy.ts`, which they import.

The routes are not copied: user routes load first and the router reads an
action from `app/Actions` before the default, so the default routes already run
the copies. A file the app has is kept unless `--force` is passed, so running it
again only fills in what is missing. `--api` copies the actions only, and
`--dry-run` lists the files. It regenerates the action registry, so the router
does not warn that the registry is stale. A copied file no longer receives
framework updates from `buddy upgrade`; copy one file at a time with
`buddy publish:view`, `publish:component` or `publish:action` when that is all
you need.

## Source Files

```
auth/src/
├── index.ts              # All re-exports
├── authentication.ts     # Auth class - core auth logic
├── authenticator.ts      # 2FA and personal access client
├── client.ts             # Client re-exports
├── cookie.ts             # HttpOnly auth cookies (authCookie, clearAuthCookie, authCookieToken, authCookieName)
├── cookie-auth.ts        # Resolve auth cookie to authenticated user
├── middleware.ts          # Auth middleware handler
├── rate-limiter.ts        # RateLimiter class (5 attempts, 15min lockout)
├── passkey.ts             # WebAuthn/Passkey support
├── password/reset.ts      # Password reset flow
├── password-policy.ts     # passwordPolicy(): length, breach check, history, from config alone
├── password-checks.ts     # passwordProblem(), breachedPassword(), the password_histories history
├── api-keys.ts            # createApiKey(), rotateApiKey(), verifyApiKeyValue(), apiKeysInUse()
├── api-key-policy.ts      # apiKeyMaxLifetimeMs(): the longest a key may live, from config alone
├── register.ts            # User registration
├── user.ts                # Auth user helpers
├── tokens.ts              # Token CRUD, scopes, refresh tokens, OAuth clients
├── gate.ts                # Authorization gates & policies
├── policy.ts              # BasePolicy class + discovery
├── authorizable.ts        # User authorization mixin
├── rbac.ts                # Full RBAC system
├── access-review.ts       # accessReview(): every account, its grants, MFA, last sign-in
├── mfa-policy.ts          # mfaRequirement(): who must have a second factor, from config alone
├── mfa.ts                 # Required MFA: mfaEnrollmentPending(), mfaStatuses(), auth:enrolling
├── last-login.ts          # recordSignIn(): stamps users.last_login_at; signedIn() also announces it
├── security-events.ts     # announceSecurityEvent(), the security_events recorder
├── email-verification.ts  # Email verification flow
└── session-auth.ts        # Session-based SPA auth
```

## Two-Factor Authentication (authenticator.ts)

- `generateTwoFactorSecret(): string`
- `generateTwoFactorToken(secret: Secret): Promise<Token>`
- `verifyTwoFactorCode(token: Token, secret: Secret): Promise<boolean>`
- `generateTwoFactorUri(user?, service?, secret?): string`
- `createPersonalAccessClient(): Promise<Result<string, never>>`

### Re-exported from @stacksjs/ts-auth
- `generateTOTP`, `verifyTOTP`, `generateTOTPSecret`, `totpKeyUri`

### Secrets at rest (two-factor.ts)
`users.two_factor_secret` and `two_factor_pending_secrets.secret` are sealed
with the app key (`sealed:v1:` + `encrypt()` ciphertext, stacksjs/stacks#3598).
Never store or compare the raw secret:
- `sealTwoFactorSecret(secret)` before writing the column; throws without `APP_KEY`.
- `openTwoFactorSecret(stored)` before `verifyTOTP`; plaintext from before
  sealing comes back as is, a sealed value that will not decrypt throws.
- `getTwoFactorState(userId)` returns the opened secret and throws on one it
  cannot open, so a 2FA account never reads as having none.
- A plaintext secret is resealed on its next successful code, and
  `./buddy migrate` seals the rest (`sealTwoFactorSecrets()` in
  `@stacksjs/database`).
- Enabling 2FA needs `APP_KEY`. Tests bring their own (`config.app.key`, or
  `APP_KEY` in a spawned fixture's env when it boots from the project), since
  CI has no `.env`. Changing the key locks 2FA accounts out until #3614.

## Auth Cookies (`@stacksjs/auth/cookie`)

Always use the native `@stacksjs/auth/cookie` helpers rather than hand-rolling a local `app/Support/authCookie.ts`:

```typescript
import { authCookie, authCookieName, authCookieToken, clearAuthCookie } from '@stacksjs/auth/cookie'

// Mirror a bearer token into an HttpOnly, SameSite=Lax, conditionally Secure cookie
const setCookie = authCookie(token, { maxAge: 60 * 60 * 24 })

// Clear the cookie on logout (matches Path, Domain, SameSite, and Secure)
const clearCookie = clearAuthCookie()

// Read the token from an incoming Request's Cookie header
const tokenFromCookie = authCookieToken(request)
```

`shouldSecureAuthCookie()` decides the `Secure` attribute from the configured `APP_URL` (dropping `Secure` only on loopback HTTP hosts) rather than trusting `APP_ENV=development`. Configure the cookie name via `config.auth.cookie.name` (`auth-token` by default).

## Session Auth (session-auth.ts)

- `SessionAuth.login(email, password): Promise<{ user, sessionId }>`
- `SessionAuth.logout(sessionId): Promise<void>`
- `SessionAuth.user(sessionId): Promise<UserModel | undefined>`
- `SessionAuth.check(sessionId): Promise<boolean>`
- `SessionAuth.refresh(sessionId, ttlMs?): Promise<boolean>`, rejects non-positive or non-finite TTLs without changing the session

Internal: database-backed `sessions` rows with expiry, optional IP/User-Agent fingerprint checks, transactional logout and refresh, and timing-safe password comparison with a dummy bcrypt hash. Sessions survive process restarts and are shared by workers through the configured database.

## Automatic logoff (session-policy.ts)

`idleTimeout`, `sessionLifetime` and `rememberMe` in `config/auth.ts` end a session on its own (stacksjs/stacks#3602). Unset, each follows the compliance profile (15 minutes, 12 hours, off) and is off without one; a value the app sets wins, `0` and `true` included. Read them through `idleTimeoutMs()`, `sessionLifetimeMs()` and `rememberMeAllowed()`: `config.auth.idleTimeout` is `undefined` under a profile, so reading it directly skips the profile's value.

- Idle: every validated request touches the access token's `updated_at`. `refreshToken()` is not activity: it refuses a pair whose access token sat unused past the timeout, and revokes it.
- Lifetime: `oauth_refresh_tokens.session_started_at` carries the sign-in time over each rotation (null on a legacy row, which counts from its next refresh). Access and refresh expiries are capped at the session's end, and so are browser sessions and `databaseSessionLifetimeMs()`. `SessionAuth.refresh` never moves a database session's expiry later under a lifetime: the row has no sign-in time, so its first expiry is its end. A token issued without a refresh token is not a session and is left alone.
- Remember-me rotation: the first request to use a cookie replaces it; `graceSeconds` (30 where requests are authenticated) keeps the old one signing in the requests sent beside it. `rotate: false` only looks and never spends the token.
- `password.confirm` keys a confirmation by user and credential (`passwordConfirmationKey`). `POST /confirm-password` records it; `confirmPassword()` inside a request uses the same key.
- Remember-me off: `verifyRememberCookie` answers `{ valid: false, reason: 'disabled' }`, and `login(user, { remember: true })` sets no cookie.
- The reason: `SessionEndedError` is a 401 with `details: { sessionEnded: 'idle' | 'lifetime' }`. `sessionEndOf(token)` names it only for an unrevoked, non-delegated session that automatic logoff ended; the auth middleware, `RefreshTokenAction` and the stx page gate (`?signed_out=`) use it. In the browser, `onSessionExpired` gets `ended` and `message`, and `authGuard` goes to `/login?signed_out=idle|lifetime`.
- Evidence: `auth/tests/automatic-logoff.test.ts` runs every case with the profile on and off.

## When the database fails

A database that fails for a moment signs nobody out.

- Bookkeeping writes are best effort: a token's last use (`touchAccessToken`), a database session's `last_activity` (`touchSessionActivity`), the revoke of an idle token and the delete of a refused session (`forgetRefusedSession`). A failure is a logged warning, and the request keeps its answer.
- A lookup that cannot read throws: `getUserFromToken`, `validateToken`, `sessionUser` and `sessionCheck`. Only a missing sessions table means nobody (`missingSessionTable`). The stx page gate answers the throw with a 503 from `auth` and the page from `guest`, never a redirect to sign in, so a custom `validate` throws only when it could not check. The production dashboard's gate refuses it as `unchecked` and answers the same 503 (`uncheckedSignInResponse()`). The route `Auth` middleware lets it out as a 500, which `useAuth` rides out.
- Evidence: `auth/tests/sign-in-database-failure.test.ts` (writes refused by a trigger, reads by a view that errors), `auth/tests/page-gate.test.ts`, `actions/tests/dashboard-gate.test.ts` and `actions/tests/dashboard-auth-pages.test.ts`.

## Required MFA (mfa-policy.ts, mfa.ts)

`auth.mfa.required` is `true` or `{ roles: [...] }` (stacksjs/stacks#3601). Unset, it follows the compliance profile (every account) and is off without one; `false` wins over a profile. Read it through `mfaRequirement()`, which throws on any other shape rather than require nothing. An authenticator app (`two_factor_enabled`) or a passkey counts.

- `mfaEnrollmentPending(account)`: must have a factor (`mfaRequiredFor`, roles from `getUserRoles`, so a new role applies on the next request) and has none (`secondFactors`, read from the primary). The route `auth` middleware, `optionalRequestUser()`, the stx page gate (redirects to `MFA_ENROLLMENT_PATH`) and the production dashboard gate (redirects with `?next=`) all ask it; the routes refuse with `MfaEnrollmentRequiredError`, a 403 with `details: { mfaEnrollmentRequired: true, enroll }`.
- `.middleware('auth:enrolling')` (`MFA_ENROLLING`) is `auth` without that refusal: enrolling TOTP or a passkey, `/me`, the sign-outs, and the impersonation status and stop routes. `mfa-enrollment-client.test.ts` checks the setup page calls only those routes.
- Sign-in still succeeds, answering `mfa_enrollment_required: true` (`LoginAction`, `RegisterAction`, `MagicLinkConsumeAction`, `SessionHandoffAction`); `afterSignIn(result, next)` in `functions/auth.ts` sends the browser to enrollment. An account whose only factor is a passkey is refused a password, link or provider sign-in (`passkeySignInRequired()`, 403 `requires_passkey: true`).
- `mfaStatuses(accounts)` reads many accounts in two queries, plus each one's roles under a by-role requirement, for the dashboard's Two-Factor column (`model-second-factor.ts`).
- Evidence: `auth/tests/mfa-required.test.ts` and its fixtures run every resolver with the requirement on, by role and off.

## Password policy (password-policy.ts, password-checks.ts)

`auth.passwordPolicy` is `{ minLength, breached, history }` (stacksjs/stacks#3604); `auth.password` already names the password field. Unset, each follows the compliance profile (12, `true`, 5) and is 8, `false`, 0 without one. Read it through `passwordPolicy()`, which imports only config and throws on what it cannot read: an unknown key, `minLength` outside 8 to 255, `history` outside 0 to 24, a non-HTTPS `breached.endpoint` off this machine.

- `register()`, `resetPassword()` and `changePassword()` enforce it, so every caller is held to it. Length (code points) and the breach check (`passwordProblem()`) come first; the history (`reusesRecentPassword()`) only after the current password or a live reset link, so it is no oracle. Refusals: `PasswordPolicyError` (422, `details.rule`) from `register()`; `{ reason: 'password-policy', rule }` from a reset, which keeps the link and is not a failed attempt in `PasswordResetAction`; `{ reason: 'invalid-new-password', rule, message }` from a change.
- `breachedPassword()` sends the 5-character SHA-1 prefix with `Add-Padding: true`, refuses redirects, and returns `null` (fail open, logged) when the service cannot answer within `timeout`.
- `password_histories` (an auth table) keeps `history - 1` replaced hashes per account: `rememberReplacedPassword()` trims it in the write, and `forgetPasswordHistory()` empties it on GDPR erasure. Without the table it warns and compares the current password only.
- The sign-up and reset forms get the minimum as `password-min-length` from `RegisterDashboard` and `ResetPasswordDashboard`.
- Tests never reach the real range service: point `breached.endpoint` at a local fake. Evidence: `auth/tests/password-policy.test.ts` and `password-policy-paths.test.ts`.

## API key lifetime (api-key-policy.ts, api-keys.ts)

`auth.apiKeys.maxLifetime` is the longest a key may live from when it is made, in milliseconds (stacksjs/stacks#3607). Unset, it follows the compliance profile (90 days) and is 0, no maximum, without one; `false` or `0` wins over a profile. Read it through `apiKeyMaxLifetimeMs()`, which throws on anything but a whole number up to 100 years.

- `createApiKey()` gives a key made without an expiry the maximum and throws `ApiKeyLifetimeError` past it, inserting nothing. `updateApiKey()` refuses `expiresAt: null` or past `createdAt + max`; other changes are not checked. `rotateApiKey()` caps the replacement at now + max, which is how a legacy key is brought within it.
- `verifyApiKeyValue()` does not apply it: keys made earlier keep working. `apiKeysInUse()` counts the live ones (not revoked, not expired; suspended counts) for the `api-key-lifetime` compliance check.
- Evidence: `auth/tests/api-key-lifetime.test.ts`.

## Last sign-in and access reviews

- A sign-in that issues a session goes through `signedIn(user)` (`last-login.ts`): `recordSignIn(userId)` stamps `users.last_login_at`, after the credential is issued and inside the sign-in's transaction, and `user:logged-in` is announced. `Auth.loginUsingId` does it, so every shipped sign-in action does; `register()`, `Auth.login`, `requestUserTokenWithClient` and `SessionAuth.login` call it themselves. The `web` guard announces from its `onLogin` hook. A token refresh does not.
- `Auth.loginUsingId(id, { recordSignIn: false })` when someone acts as the user (the debugbar's "Sign in as").
- The column comes from `ensureUsersAuthColumns`. Without it, `recordSignIn` returns `false` and logs once; sign-in still works.
- `accessReview()` (`access-review.ts`) lists every account not soft-deleted: roles, direct permissions (`getUserDirectPermissions`, not role-derived), TOTP and passkey count, last sign-in, `disabled` and `disabledAt`. `buddy access:review [--json|--csv]` prints it; its findings count only accounts that can sign in. See `docs/compliance/access-reviews.md`.

## Disabled accounts

`disabled-accounts.ts` (#3605). Disabled means `users.disabled_at` is set: read it with `isDisabledAccount(row)` on a `SELECT *` row, or `isUserDisabled(id)` (`credential-user.ts`).

- `disableUser(id)` / `enableUser(id)` return `{ changed, disabledAt, revokedApiKeys }`, or null for no such account. One transaction: lock the row (`FOR UPDATE` off SQLite), set `disabled_at` and `updated_at`, announce `user:disabled`, `revokeAccountCredentials(id, { tx })`, then `revokeOwnerApiKeys({ type: 'User', id })`. Enabling gives nothing back. Before `buddy migrate` adds the column both throw `DisabledAtMissingError`.
- Refused while disabled: `Auth.verifyCredentials` (the right password answers like a wrong one, `user:login-failed` with reason `disabled`), `Auth.loginUsingId` (where magic links, passkeys, second factors and social sign-in end), `SessionAuth.login`, the password grant, `sendMagicLink` and password reset links (nothing sent), `createApiKey` (throws). A credential minted anyway is refused where it is used: tokens through `getTokenOwnerCredentialState`, sessions through `sessionOwnerUsable`, API keys through `ownerDisabled`.
- Entry points: `buddy user:disable|user:enable <id|email>`, and the User model's `disable` / `enable` dashboard actions (`Dashboard/Users/UserDisableAction`, `UserEnableAction`), which refuse the operator's own account. Docs: `docs/security/authorization.md#offboarding`. Tests: `disabled-accounts.test.ts` (every path, SQLite) and `disabled-accounts-drivers.test.ts` (row lock, rollback and the stored Date on Postgres and MySQL).

## Security events

`security-events.ts` (#3608). `SECURITY_EVENTS` lists the names; payload types are in `core/events/src/index.ts`.

- `announceSecurityEvent(event, payload)` dispatches after the surrounding transaction commits and not at all on rollback (`enqueueAfterCommit`); `user:login-failed` goes out either way (`enqueueAfterTransaction`). Outside a transaction it dispatches now.
- The recorder is one listener per name, registered once per process: at server boot (`core/server/src/imports.ts`) and by the first announcement. It writes `security_events` through `appendToAuditChain()` when `securityEventsEnabled()`: `auth.securityEvents`, else the compliance profile, else off. It captures the actor (`resolveTrailActorId()`), `clientAddress()`, user agent and `getTraceId()` when the event fires. A missing table warns once. `securityEventsSettled()` waits for the writes.
- Where each is announced: sign-ins in `signedIn()` and the `web` guard's `onLogin`; refusals in `Auth.verifyCredentials` (both guards, and the password re-checks that use it), `SessionAuth.login`, and the second-factor checks through `RateLimiter.validateAttempt(key, refused)`, whose callback runs only for a lockout; sign-outs in `apiLogout`, the `web` guard's `onLogout` and `LogoutAllAction` (`everywhere: true`); resets in `resetPassword`; RBAC changes in `rbac.ts`, only when what is held changes; API keys in `api-keys.ts`; disabling and enabling in `disabled-accounts.ts`. Personal tokens are announced in `CreateTokenAction` and `RevokeTokenAction`, not in `createToken()`, which every sign-in also calls. Password, email, second-factor and passkey changes are dispatched by their default actions.
- Not announced: a failed passkey assertion, `changePassword()`'s and `confirmPassword()`'s own checks, a token refresh, deleting a role.
- Tests: `auth/tests/security-events.test.ts` runs `fixtures/security-events.ts` (the recorder) and `fixtures/security-event-paths.ts` (each path once, then every row chained). Removing any announcement fails the second.

## Durable database browser sessions

Keep browser authority separate from short-lived API bearer credentials. After
completed password/MFA, registration or verified SSO/social sign-in, a server
adapter can exchange its freshly issued, ordinary full-scope sign-in token:

```typescript
const session = await startBrowserSession(issued.token, {
  previousSession: request.cookie('session_id'),
})
if (!session) throw new Error('Sign-in is no longer valid')
headers.append('Set-Cookie', browserSessionCookie(session))
```

This helper belongs inside the completed server sign-in path. Do not expose a
public bearer-to-browser-session exchange endpoint. Limited/delegated tokens
cannot acquire full browser authority. The exchange locks the credential owner,
revalidates the token, saves the browser session, revokes the consumed access and
refresh pair and retires an offered previous browser credential atomically.
Keep an API client's ordinary JSON token/refresh response unchanged instead.

Configure `auth.session.lifetime` in milliseconds (default 24 hours), independently
of `auth.tokenExpiry`. For example, a database browser session lasting 30 days does not
extend a one-hour API bearer. The lifetime applies to every database-backed
session, the browser-session exchange and `sessionLogin` alike, through
`databaseSessionLifetimeMs()`, capped at `sessionLifetimeMs()`; a value under one second throws (stacksjs/stacks#3597). The auth migrator creates `auth_browser_sessions`; apply the normal
`buddy migrate --auth` path before adopting this transport, not local table DDL.

The HttpOnly, SameSite cookie is `session_id`; Secure follows the canonical app
URL policy. Only a hash-backed identifier is stored in SQL. `Auth.user`, auth
middleware and `SessionAuth` read this credential, preserving primary reads,
absolute/idle expiry and configured fingerprint checks. Normal reads neither
rotate cookies nor extend absolute expiry, so concurrent tabs cannot overwrite
one another's renewed credentials. There is no browser-readable refresh secret
or public cookie-renewal endpoint. Keep normal CSRF protection on sign-in,
logout and session-management mutations.

- `browserSessions(userId, currentCredential?)` returns owner-scoped metadata
  and safe identifiers, never credentials. It includes existing ordinary full-scope sign-ins during migration; delegated and limited API tokens keep their own management contract. A listed identifier cannot be
  replayed as a cookie or bearer.
- `revokeBrowserSession(userId, identifier)` revokes only that owner's session.
- `SessionAuth.logout(credential)` and `clearedBrowserSessionCookie()` end the
  active browser session. Clear the old access-token cookie when changing
  transports so it cannot mask the new identity.
- `revokeAccountCredentials` includes database sessions. Its `exceptSessionId`
  can preserve the current cookie credential or its server-side identifier.
  Account deprovisioning must use the shared revocation primitive and also
  revoke any application-owned credentials.

Retain application provisioning, audit and new-device hooks. Password/MFA,
registration and SSO/social adapters must all use the same transport. A JSON
sign-in which issues an access-cookie for another account must retire/clear an
old database browser cookie, so it cannot later restore the earlier identity.

Real HTTP/database evidence: `auth/tests/browser-session-store.test.ts`, including
service restart, real short bearer expiry, safe metadata identifiers, concurrent
one-use exchange, owner isolation, failed-revocation rollback, account replacement,
CSRF, logout races, current-session preservation, idle and absolute expiry.

## Auth Middleware (middleware.ts)

```typescript
export const authMiddlewareHandler = {
  name: 'auth',
  handle: authMiddleware, // validates bearer token, throws 401
}
```

## Configuration

### config/auth.ts
```typescript
const tokenExpiry = 60 * 60 * 1000
const authOptions = {
  default: 'api',
  guards: { api: { driver: 'token', provider: 'users' } },
  providers: { users: { driver: 'database', table: 'users' } },
  username: 'email',      // AUTH_USERNAME_FIELD env
  password: 'password',   // AUTH_PASSWORD_FIELD env
  tokenExpiry: 60 * 60 * 1000, // milliseconds, 1 hour
  refreshTokenExpiry: 30 * 24 * 60 * 60 * 1000, // milliseconds
  browserSession: {
    baselineLifetime: tokenExpiry, // absolute milliseconds, default one hour
    rememberedLifetime: tokenExpiry, // customize explicitly for a longer remembered tier
    withRefreshToken: false, // fixed browser lifetime, no unused refresh token
    logoutRedirect: '/login?logged_out=1', // local path for HTML logout only
  },
  defaultAbilities: ['*'],
  defaultTokenName: 'auth-token',
  passwordReset: { expire: 60, throttle: 60 }
}
```

`browserSession` applies to credentials issued by the default login,
registration, and completed two-factor actions. Dedicated personal access
token and OAuth issuance remain unchanged. The default login form sends
`remember`; registration uses the baseline tier unless a custom client sends
that field. A two-factor challenge preserves the choice without minting a
session until verification succeeds. Cookie Max-Age comes from the lifetime
returned by token issuance, so it cannot outlive the token. Cookie-authenticated
writes use the CSRF flow and same-origin credentials.

When migrating an app that copied framework auth actions, remove only the
equivalent login, registration, two-factor, logout, and cookie-helper overrides.
Retain application-specific onboarding and event hooks.

### config/hashing.ts
```typescript
{
  driver: 'bcrypt',         // or 'argon2' | 'argon2id' | 'argon2i' | 'argon2d'
  rehashOnLogin: true,
  bcrypt: { rounds: 12 },
  argon2: { memory: 65536, time: 2 }
}
```

### config/security.ts
```typescript
{
  // Multiplies every route limit and the login lockout. Keep 1 in production.
  rateLimit: { scale: 1 },
  // Generated model routes: 'deny' gives a model with no owner no write routes.
  api: { rowScoping: 'deny' },
}
```

## Middleware Aliases (app/Middleware.ts)

Auth-relevant aliases: `auth`, `guest`, `verified` (EnsureEmailIsVerified),
`abilities`, `can`, `role`, `permission`, `team`, `signed`, `throttle`. The
environment aliases are `env`, `env:local`, `env:development` / `env:dev`,
`env:staging`, `env:production` / `env:prod` - with a COLON, not a dot; an
earlier version of this list wrote `env.local` and those never existed. See
`stacks-middleware` for the full set and for the `!alias` and `alias:params`
forms.

## Application Gates (app/Gates.ts)

```typescript
import type { GateUser } from '@stacksjs/auth'
import { defineGates } from '@stacksjs/auth'
import { hasAnyRole } from '@stacksjs/auth/rbac'

const isAdmin = async (user: GateUser | null) =>
  user !== null && await hasAnyRole({ id: Number(user.id) }, ['admin', 'superadmin', 'super-admin', 'owner'])

export default defineGates({
  gates: {
    'access-admin': isAdmin,
    'edit-settings': isAdmin,
    'view-dashboard': user => !!user,
  },
  policies: {
    Post: 'PostPolicy',
  },
})
```

Decide by role, never by email address: anyone can register an address at any
domain, unverified by default. The scaffolded `app/Gates.ts` does this
(stacksjs/stacks#3607, evidence `tests/unit/sample-gates.test.ts`).

Registered at boot by `initializeAuthorization()`, from
`injectGlobalAutoImports()` - the one place every entry point comes through, so
HTTP, `buddy seed`, a scheduled job and a console command all get the same
gates.

Both halves of `policies` are checked: the key names a model the ORM exposes,
the value a policy file under `app/Policies/` or the framework defaults. An
explicit mapping WINS over the `<Model>Policy` naming convention, which is the
reason to write one.

`Gate.define(...)` still works for a gate registered at runtime; `defineGates`
is the declarative form and the one the ability-name completions come from.

## Default API Routes

- `POST /login` → LoginAction (validates email + password)
- `POST /register` → RegisterAction
- `POST /auth/refresh` → RefreshTokenAction
- `POST /auth/token` → CreateTokenAction
- `GET /auth/tokens` → ListTokensAction (auth middleware)
- `DELETE /auth/tokens/{id}` → RevokeTokenAction (auth middleware)
- `GET /me` → GetMeAction (`auth:enrolling`)
- `POST /logout` → LogoutAction (`auth:enrolling`)
- Social bundle: `GET /auth/{provider}` → SocialRedirectAction (issues the
  browser-bound OAuth state), `GET|POST /auth/{provider}/callback` →
  SocialCallbackAction (redeems it, redirects with `#stx_handoff=<code>`),
  `POST /auth/handoff` → SessionHandoffAction (redeems the code for the session,
  or for LoginAction's 2FA challenge when the account has 2FA on)

## User Model Traits

```typescript
// User model uses:
traits: {
  useAuth: { usePasskey: true },
  useUuid: true,
  useTimestamps: true,
  useSocials: ['github'],
}
```

## Disclosed References

Load these reference files only when the task touches their scope:

- [Auth, API Keys, Tokens, Gates, RBAC, and Account Helpers Reference](references/api-reference.md) - Full static method signatures for Auth, First-party API Keys, Tokens, Gates, RBAC, Email Verification, Password Reset, Registration, User Helpers, Passkeys, Rate Limiter, Authorizable (Auth Class (authentication.ts) - Static Methods, First-party API Keys (api-keys.ts, api-key-policy.ts), Token System (tokens.ts), Authorization Gates (gate.ts), RBAC System (rbac.ts), Email Verification (email-verification.ts), Password Reset (password/reset.ts), Registration (register.ts), User Helpers (user.ts), Passkey/WebAuthn, Rate Limiter (rate-limiter.ts), Authorizable Mixin (authorizable.ts)).
- [Enterprise Identity, Recovery Endpoints, and Remote MCP Auth](references/enterprise-and-mcp.md) - Remote MCP authorization, token-only recovery endpoints, and enterprise relying-party identity (Remote MCP authorization, Token-only recovery endpoints, Enterprise relying-party identity).

## Gotchas

- Auth depends on `@stacksjs/ts-auth` for TOTP and passkey functions
- Password hashing defaults to bcrypt with 12 rounds (config/hashing.ts)
- Rate limiting uses a process-local memory store unless `config/cache.ts` selects Redis, which the lockout and route limits then share. Production deployments with multiple workers should configure Redis or provide a custom atomic store. Test suites raise `config.security.rateLimit.scale` rather than disabling limits.
- Session auth is database-backed through the `sessions` table, so it survives server restarts and is shared across workers.
- New personal and delegated access tokens are opaque 40-byte hex bearers hashed at rest. Legacy `jwt:encryptedId` bearers remain readable during migration.
- Token validation hashes the bearer directly. Do not parse or expose token contents, and never log plaintext bearer values.
- Bearer tokens come from the `Authorization: Bearer <token>` header
- Auth resolves the parsed bearer first and falls back to the configured token cookie; request user state is scoped rather than shared globally
- RBAC has an internal cache (`userRoles`, `userPermissions`, `rolePermissions`) - call `Rbac.flushCache()` after direct DB changes
- `syncRoles()` and `syncPermissions()` are guard-scoped replacements: they preserve assignments belonging to other guards
- Gate `before` callbacks can short-circuit - return `true` to allow, `null` to continue checking
- An ability with no gate and no policy method **denies**. That is the right default, and it means a gate that was never registered is indistinguishable from one that says no - which is how `initializeAuthorization()` went unnoticed while nothing called it
- `allows()` and friends take `Ability`, which is open (`GateName | PolicyAbility | (string & {})`). A `/can/:ability` route passes an ability straight through, so narrowing it would reject correct code; the union is for completions
- `withRbac()` and `withAuthorization()` return new objects with methods mixed in
- RBAC lazily creates its SQL store. `Rbac.setStore()` is the optional override for a custom store; apply the role/permission model migrations before using it
- `buddy make:auth` auto-configures minimal apps and wires auth into starter views; password-reset links support query parameters, display the target email, and ship with a default `reset-password.stx` view
- `tryAuthenticateRequest` returns the typed user row resolved by `Auth`; 2FA enrollment returns a QR data URI directly; blank passwords are rejected by password checks
- RBAC tolerates missing tables before setup and propagates dropped-table errors once ready
- Password reset tokens expire after 60 minutes by default
- Default token abilities are `['*']` - wildcard access
- Token expiry defaults to one hour; inspect config/auth.ts and browserSession before choosing a lifetime
- Session auth uses timing-safe bcrypt comparison even for failed lookups (dummy hash prevents timing attacks)

## Build

```bash
cd storage/framework/core/auth && bun build.ts
```

## Native account workflows

Read [ACCOUNT-WORKFLOWS.md](ACCOUNT-WORKFLOWS.md) when implementing magic links,
completed two-factor login, active teams, social account linking, role seeding,
referrals, cookie authentication or session idle/fingerprint policy. These are
native APIs with complete workflows, beyond the low-level TOTP/passkey helpers.

## Provider and entrypoint boundaries

Default auth routes require the selected auth route bundle. `feature('auth')`
controls account-family model loading and does not itself mount login/register.
Opaque access tokens, OAuth grants, token cookies and database session IDs are
different credentials with different issuance and expiry rules.
`Auth.guard()` currently returns Auth rather than providing independent
guard implementations. `viaRemember()` is a compatibility false result;
browserSession's remember choice is the actual cookie lifetime policy.

Session and token user state are bound to the current request. Entry points
install that scope; application code must not cache a user globally for later
requests. Revocation-sensitive reads use the primary DB path. Retained evidence:
`auth/tests/auth-middleware-entrypoints.test.ts`,
`request-token.test.ts`, `session-read-routing.test.ts`,
`rbac-default-store.test.ts` and `browser-session-policy.test.ts` under
`storage/framework/core/`.
