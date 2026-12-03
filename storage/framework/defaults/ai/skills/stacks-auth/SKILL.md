---
name: stacks-auth
description: Use when implementing authentication, authorization, passkeys, TOTP/2FA, RBAC, gates, policies, session auth, token management, email verification, password resets, or rate limiting in a Stacks application. Covers the @stacksjs/auth package, config/auth.ts, app/Gates.ts, and app/Middleware/.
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
├── middleware.ts          # Auth middleware handler
├── rate-limiter.ts        # RateLimiter class (5 attempts, 15min lockout)
├── passkey.ts             # WebAuthn/Passkey support
├── password/reset.ts      # Password reset flow
├── register.ts            # User registration
├── user.ts                # Auth user helpers
├── tokens.ts              # Token CRUD, scopes, refresh tokens, OAuth clients
├── gate.ts                # Authorization gates & policies
├── policy.ts              # BasePolicy class + discovery
├── authorizable.ts        # User authorization mixin
├── rbac.ts                # Full RBAC system
├── email-verification.ts  # Email verification flow
└── session-auth.ts        # Session-based SPA auth
```

## Auth Class (authentication.ts) - Static Methods

### Login & Authentication
- `Auth.attempt(credentials: AuthCredentials): Promise<boolean>` - validate credentials without creating token
- `Auth.validate(credentials: AuthCredentials): Promise<boolean>` - checks credentials without setting the request's authenticated user
- `Auth.login(credentials: AuthCredentials, options?: TokenCreateOptions): Promise<{ user, token } | null>` - login and create token
- `Auth.loginUsingId(userId: number, options?: TokenCreateOptions): Promise<{ user, token } | null>` - login by user ID
- `Auth.logout(): Promise<void>` - revoke current token

### Personal access tokens (Sanctum-shaped)

`oauth_access_tokens` is polymorphic: `tokenable_type` holds the owner's TABLE
name (`users`, `authors`) and `tokenable_id` its id there, so any model
declaring `useAuth` can hold tokens - not only `User`.

- `createToken(id, name, scopes, { tokenableType })` - mint one. Returns the
  plaintext ONCE (`plainTextToken`); the table stores a hash and nothing can
  recover it afterwards. `tokenableType` defaults to `users`.
- `tokens(id, tokenableType?)` - list an owner's live tokens.
- `tokenCan(scope)` / `tokenCanAll` / `tokenCanAny` / `tokenAbilities` - check
  the current request's token.
- `revokeToken`, `revokeTokenById`, `revokeAllTokens(id, type?)`,
  `revokeOtherTokens(id, type?, { exceptTokenId? })` - revocation also revokes
  the paired refresh token, which a raw row delete does not.
- `setTrailActor(id)` - attribute writes in a queue job or CLI run that has no
  request to read a user from.

The `PersonalAccessToken` model maps the same table, so `owner.with('tokenable')`
lists exactly what `createToken` minted. It deliberately generates no CRUD
routes: minting and revoking both carry semantics a generic route does not.

### API keys and machine credentials: use these tokens, never a key column

Anything a machine presents to an app is one of these tokens: an "API key",
a read key, a deploy or CI token, a key for an agent or a dashboard. Do not
add a `*_key` / `*_token` column, generate a random string, or write a
comparison function. That is rebuilding, worse, what is already here: the
hand-rolled version stores the secret readable, has one key per row, and has
no scopes, expiry, listing or revocation. An existing hand-rolled key in an
app is something to migrate, not a pattern to copy.

```ts
import { createToken, findToken, revokeTokenById, tokens } from '@stacksjs/auth'

// Mint. Name the scopes; never '*' for a machine. The default lifetime is
// 60 MINUTES, so pass expiresAt, and skip the refresh token nobody will use.
const { plainTextToken } = await createToken(user.id, 'release pipeline', ['issues:triage'], {
  expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
  withRefreshToken: false,
})                                             // show plainTextToken once; only its hash is stored

const live = await findToken(presented)       // null when revoked, expired or predating a password change
const allowed = !!live && (live.scopes.includes('*') || live.scopes.includes('issues:triage'))
const mine = await tokens(user.id)            // every live token of the owner, sign-ins included
await revokeTokenById(id)                     // after checking it is in the caller's own list
```

The default routes already exist: `GET /auth/tokens`, `POST /auth/token`,
`DELETE /auth/tokens/{id}` (`Actions/Auth/ListTokensAction`,
`CreateTokenAction`, `RevokeTokenAction`, in `defaults/routes/auth.ts`). Use
them, or override the action at the same path under `app/` when the app needs
its own rule, such as an allowlist of grantable scopes.

Three things to get right, each of which is silent when wrong:

- **A scoped token is still "a valid token".** `Auth.getUserFromToken`,
  `Auth.validateToken`, `request.user()` and the default `auth` middleware
  answer for any live token whatever its scopes. The moment an app issues a
  token narrower than `*`, every place that treats a token as "signed in"
  (routes, the middleware, a view reading the session cookie) must require
  `*`, or a token minted to do one thing is its owner everywhere, in a cookie
  as well as a header. Sign-ins carry `*` (`config.auth.defaultAbilities`), so
  that is the test. Put it in ONE helper and call nothing else:

  ```ts
  export async function sessionUser(token: string) {
    const live = await findToken(token)
    if (!live || (live.subjectType ?? 'users') !== 'users' || !live.scopes.includes('*')) return null
    return (await Auth.getUserFromToken(token)) ?? null
  }
  ```

- **A token cannot grant more than it holds.** `CreateTokenAction` refuses a
  caller's token that asks for scopes it lacks (`scopesBeyond`). An override
  must keep that, and should not default missing scopes to `*`.
- **Pick the owner by who the credential acts for.** A token a person holds
  to act as themselves (a CLI login, an "API token" on their account) is owned
  by the user, and a password change rightly ends it: `findToken` refuses any
  user token issued before the owner's last password change. A credential
  that acts for a THING and sits unattended in another system (a project's
  read key in a dashboard's server, an upload token in a CI secret) must not
  be user-owned, or it stops the day its creator changes their password or
  leaves. Give it a non-user owner:

  ```ts
  // The owner is any table with a numeric id. `tokenable_id` is an integer, so
  // when the thing itself has a string id, add a one-to-one model with an
  // integer id (a "principal") and let that row own the tokens.
  const { plainTextToken } = await createToken(principal.id, 'Read key', ['project:read'], {
    tokenableType: 'project_principals',
    expiresAt,
    withRefreshToken: false,
  })

  const live = await findToken(presented)
  const isProjectKey = live?.subjectType === 'project_principals' && live.scopes.includes('project:read')
  const mine = await tokens(principal.id, 'project_principals')
  ```

  The framework resolves only `users` tokens to a user, so a token with
  another owner can never pass `Auth.getUserFromToken` or the `auth`
  middleware: it is nobody's session, with no sweep needed. Revoke its tokens
  when the thing is deleted (`revokeTokenById` for each of `tokens(id, type)`),
  since nothing cascades from your table into the token table. A non-user
  token is not stamped as used: `updatedAt` moves only when a user token is
  resolved, so do not show a "last used" for one.

- **Migrating an existing plain-text key.** The stored value is the SHA-256 of
  the bearer (hex). Writing that digest as a token row makes the same key a
  live framework token, so whatever holds it keeps working with nothing
  reissued. Postgres can do it in the migration
  (`encode(sha256(convert_to(old_key, 'UTF8')), 'hex')`), SQLite cannot and
  needs a one-off script before the column is dropped. Stamps are written as
  `sqlDateTime` writes them: the ISO form without its trailing `Z`.

A password change revokes the account's own tokens, API tokens included.
- `Auth.once(credentials: AuthCredentials): Promise<boolean>` - one-time auth without token
- `Auth.requestUserTokenWithClient(credentials, clientId, clientSecret): Promise<{ token } | null>` authenticates both a legacy OAuth client and an end user password, then issues a user token. It is not the client credentials grant.
- `Auth.requestToken(...)` is the deprecated compatibility alias for that same legacy exchange. New delegated integrations use the authorization-code provider.

### User State
- `Auth.user(): Promise<UserModel | undefined>` - resolve the current request user through bearer/token-cookie state
- `Auth.check(): Promise<boolean>` - is user authenticated?
- `Auth.guest(): Promise<boolean>` - is user a guest?
- `Auth.id(): Promise<number | undefined>` - get authenticated user ID
- `Auth.setUser(user: UserModel | undefined): void` - set or clear the current request user

### Audited support viewing

Enable `auth.impersonation` with an `eligible(userId)` policy covering suspended
or deleted actors and subjects. `buddy migrate` installs the framework session
and privileged-audit tables when enabled. `migrateImpersonationTables()` is the
explicit installation API for isolated tests. Never install tables in a request.

For tenant-scoped applications, configure `workspaceId(request, subjectId)` to
resolve the viewed account's actual workspace membership. The resolver runs
after support authority checks and its bounded identifier is included in the
durable access audit. A raw client-supplied tenant header is not membership proof.

Grant native RBAC role `super-admin` in guard `platform` through a trusted
operator flow. `Auth.startImpersonation(subjectId, reason)` requires a live
ordinary token, rejects nesting and self-viewing, and returns a separate
15-minute credential. The host should require a fresh password or passkey
confirmation before calling it.

Keep the real login credential. Attach the returned credential in the
`x-stacks-impersonation` header alongside the ordinary bearer. Central
`Auth.getUserFromToken()` resolves the viewed user only after checking the
exact parent session, fresh platform role, actor/subject eligibility, expiry,
revocation and a durable access audit. Support viewing permits GET only. HEAD
is rejected because multiplexed application actions can handle it as a write.
`requestImpersonation()` exposes trusted actor/subject metadata; ORM trails
attribute writes to the original actor. `Auth.endImpersonation(credential)`
requires the original actor request without the support header.
Ordinary bearer lookups may be cached within a request. Viewed identities are
never stored in that cache: each support-view resolution rechecks live authority
and clears previously trusted support context before authenticating again.

Store viewing state independently from the actor's login and cached profile,
show a persistent disclosure and Exit control, disable offline persistence,
and clear the viewed page on expiry or denial. Platform administration routes
must reject the support header and separately check the current platform role.
`recordPrivilegedAccess(actorId, action, subjectId?)` is a fail-closed audit
primitive for these routes; do not put request bodies or credentials in logs.

For a privileged operation that must immediately observe role revocation by a
different worker, use `hasFreshRole(user, roleName, guardName)` instead of the
process-cached `hasRole`. It reads the configured RBAC store and propagates
store errors. It does not authenticate the caller or create an audit trail;
the operation must do both separately.

### Token Creation
- `Auth.createTokenForUser(user, options?: TokenCreateOptions): Promise<NewAccessToken>`
- `Auth.createToken(user, name?, abilities?): Promise<AuthToken>`

### Token Validation
- `Auth.validateToken(token: string): Promise<boolean>` - validate bearer token
- `Auth.getUserFromToken(token: string): Promise<UserModel | undefined>`
- `Auth.currentAccessToken(): Promise<PersonalAccessToken | undefined>`

### Token Abilities (Scopes)
- `Auth.tokenCan(ability: string): Promise<boolean>`
- `Auth.tokenCant(ability: string): Promise<boolean>`
- `Auth.tokenAbilities(): Promise<string[]>`
- `Auth.tokenCanAll(abilities: string[]): Promise<boolean>`
- `Auth.tokenCanAny(abilities: string[]): Promise<boolean>`

### Token Management
- `Auth.tokens(userId?: number): Promise<PersonalAccessToken[]>`
- `Auth.revokeToken(token: string): Promise<void>`
- `Auth.revokeTokenById(tokenId: number): Promise<void>`
- `Auth.revokeAllTokens(userId?: number): Promise<void>`
- `Auth.revokeOtherTokens(userId?: number, { exceptTokenId? }): Promise<{ keptTokenId: number | null }>` - keeps `exceptTokenId`, else the request's own token; when neither resolves it revokes every token (fail closed)
- `Auth.pruneExpiredTokens(): Promise<number>`
- `Auth.pruneRevokedTokens(): Promise<number>`
- The scheduler runs `auth/prune` daily by default (expired tokens, revoked ones older than 7 days); `pruneTokens: false` in config/auth.ts turns it off. `tokenRotation` is read by nothing, and the scheduler warns when it is set.
- `Auth.rotateToken(oldToken: string): Promise<AuthToken | null>`
- `Auth.findToken(tokenId: number): Promise<PersonalAccessToken | null>`

### Utility
- `Auth.guard(name?: string): typeof Auth` - select guard (returns self)
- `Auth.viaRemember(): boolean` - always false currently
- `Auth.clearState(): void` - clear cached user/token

## Token System (tokens.ts)

### Access Tokens
- `tokens(userId: number): Promise<AccessToken[]>`
- `findToken(plainTextToken: string): Promise<AccessToken | null>`
- `currentAccessToken(): Promise<AccessToken | null>`
- `createToken(userId, name?, scopes?, options?): Promise<PersonalAccessTokenResult>`
  - Options: `{ expiresInMinutes?, withRefreshToken?, refreshExpiresInDays? }`

### Refresh Tokens
- `refreshToken(refreshTokenPlain, options?): Promise<RefreshTokenResult>`
- `validateRefreshToken(refreshTokenPlain): Promise<boolean>`
- `revokeRefreshToken(refreshTokenPlain): Promise<void>`
- `revokeAllRefreshTokens(userId): Promise<void>`
- `deleteExpiredRefreshTokens(): Promise<number>`
- `deleteRevokedRefreshTokens(daysOld?): Promise<number>`

### Token Revocation
- `revokeToken(plainTextToken): Promise<void>`
- `revokeTokenById(tokenId): Promise<void>`
- `revokeAllTokens(userId): Promise<void>`
- `revokeOtherTokens(userId, type?, { exceptTokenId? }): Promise<{ keptTokenId: number | null }>` - same rule as `Auth.revokeOtherTokens`
- `deleteExpiredTokens(): Promise<number>`
- `deleteRevokedTokens(daysOld?): Promise<number>`

### Token Scopes
- `tokenCan(scope): Promise<boolean>`
- `tokenCant(scope): Promise<boolean>`
- `tokenCanAll(scopes): Promise<boolean>`
- `tokenCanAny(scopes): Promise<boolean>`
- `tokenAbilities(): Promise<string[]>`
- `parseScopes(scopes: string | string[] | null | undefined): TokenScopes`

### OAuth Clients
- `clients(userId): Promise<OAuthClient[]>`
- `findClient(clientId): Promise<OAuthClient | null>`
- `createClient(options: CreateClientOptions): Promise<CreateClientResult>`
- `revokeClient(clientId): Promise<void>`

### OAuth Provider and PKCE

The authorization server is opt-in through `config/auth.ts` under
`oauthProvider`. It is separate from social sign-in, where Stacks is the OAuth
client. The provider profile is Authorization Code with S256 PKCE and rotating
refresh tokens. Confidential client credentials are opt-in through
`oauthProvider.clientCredentials` and mint access-only tokens without refresh
tokens. Protected resource-server introspection is separately opt-in through
`oauthProvider.introspection`; it authenticates a confidential client and
requires that client to share a configured resource audience with the token.
It does not support implicit or password grants or OpenID Connect.

When enabled, the default auth route bundle registers:

- `GET` and `POST /oauth/authorize`
- `POST /oauth/token`
- `POST /oauth/revoke`
- `GET /.well-known/oauth-authorization-server`
- owner-managed clients under `/auth/oauth/clients`
- user-managed connected applications under `/auth/oauth/connections`

Set a canonical `issuer`, then register every scope and resource explicitly.
Resource audiences are absolute URIs and redirect URIs use exact matching.
The consent view is `auth/oauth/consent` by default and can be overridden with
`oauthProvider.consent.view`. Use `oauthProvider.consent.resolveWorkspace` when
the application must bind consent to current server-owned workspace authority.
Use `oauthProvider.subjectEligibility` when account status is represented by
application data that is not simply the presence of a user row. The callback
is rechecked before consent approval, delegated code exchange and refresh, and
by introspection; returning false revokes the affected grant and reports the
token inactive.

Provider actions return 404 while `oauthProvider.enabled` is false. The token
and revocation endpoints use protocol credentials and intentionally skip
browser CSRF. Authorization approval, client management, and disconnect remain
authenticated and CSRF protected.

- `resolveOAuthProviderConfig(options)` returns `null` unless explicitly enabled
- `generatePkceVerifier()` creates a 256-bit RFC 7636 verifier
- `createS256CodeChallenge(verifier)` derives its S256 challenge
- `verifyS256CodeChallenge(verifier, challenge)` validates without a plain fallback
- `isValidPkceVerifier(value)` checks the required 43 to 128 character syntax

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

## Authorization Gates (gate.ts)

Gate registrations, policies and before/after callbacks are shared by native
module copies in one JavaScript process, including separately bundled Actions.
`Gate.flush()` clears those registrations across every copy. This shares no
request identity, token or authorization decision. Native `AuthorizationResponse`
objects can cross bundle copies; arbitrary objects, forged prototypes and
accessor fields are rejected. A conflicting shared-state version/shape refuses
module initialization. This does not synchronize different processes or Workers.

### The user a gate receives: `GateUser`
Every gate callback, policy method, `Gate.*` check and RBAC helper takes
`GateUser | null`. That is the User row (`AuthUser`, what `User.find` returns,
carried by the router's request and passed by `request.can()`) or the
`AuthenticatedUser` that `request.user()` gives an action typed with
`RequestInstance` from `@stacksjs/types`. They are the same object; pass either
with no cast. Annotate a callback with `GateUser | null` from `@stacksjs/auth`,
or leave it unannotated and let `defineGates` infer it. Not the ORM's
`UserModel`: no User row satisfies that hand-written interface
(stacksjs/stacks#3314).

### Gate Functions
- `define<T>(ability: string, callback: GateCallback<T>): void`
- `policy(model: string | { name }, policyClass: new () => Policy): void`
- `before(callback): void` - run before any gate check
- `after(callback): void` - run after any gate check
- `allows(ability, user, ...args): Promise<boolean>`
- `denies(ability, user, ...args): Promise<boolean>`
- `can(ability, user, ...args): Promise<boolean>`
- `cannot(ability, user, ...args): Promise<boolean>`
- `any(abilities[], user, ...args): Promise<boolean>`
- `all(abilities[], user, ...args): Promise<boolean>`
- `none(abilities[], user, ...args): Promise<boolean>`
- `authorize(ability, user, ...args): Promise<AuthorizationResponse>` - throws on deny
- `inspect(ability, user, ...args): Promise<AuthorizationResponse>` - detailed result; invalid callback returns throw
- `has(ability): boolean`
- `hasPolicy(model): boolean`
- `abilities(): string[]`
- `getPolicyFor<T>(model: T): Policy<T> | null`
- `flush(): void` - clear all gates

### Gate Facade - `Gate.define()`, `Gate.can()`, etc

### AuthorizationResponse Class
- `static allow(message?): AuthorizationResponse`
- `static deny(message?, code?): AuthorizationResponse`
- `allowed(): boolean`, `denied(): boolean`
- `authorize(): void` - throws AuthorizationException if denied

### Policy Interface
Methods: `before?`, `viewAny?`, `view?`, `create?`, `update?`, `delete?`, `restore?`, `forceDelete?`

### BasePolicy Abstract Class
Protected helpers: `allow(message?)`, `deny(message?, code?)`, `denyIf(condition)`, `denyUnless(condition)`, `allowIf(condition)`

## RBAC System (rbac.ts)

### Role Management
- `Rbac.createRole(name, guardName?, description?): Promise<RoleRecord>`
- `Rbac.findRole(name, guardName?): Promise<RoleRecord | null>`
- `Rbac.deleteRole(name, guardName?): Promise<void>`
- `Rbac.getAllRoles(guardName?): Promise<RoleRecord[]>`

### Permission Management
- `Rbac.createPermission(name, guardName?, description?): Promise<PermissionRecord>`
- `Rbac.findPermission(name, guardName?): Promise<PermissionRecord | null>`
- `Rbac.deletePermission(name, guardName?): Promise<void>`
- `Rbac.getAllPermissions(guardName?): Promise<PermissionRecord[]>`

### User-Role Operations
- `Rbac.getUserRoles(user): Promise<RoleRecord[]>`
- `Rbac.assignRole(user, roleName, guardName?): Promise<void>`
- `Rbac.removeRole(user, roleName, guardName?): Promise<void>`
- `Rbac.removeAllRoles(user): Promise<void>`
- `Rbac.syncRoles(user, roleNames[], guardName?): Promise<void>` - replaces assignments for that guard and preserves roles from other guards
- `Rbac.hasRole(user, roleName, guardName?): Promise<boolean>`
- `Rbac.hasAnyRole(user, roleNames[], guardName?): Promise<boolean>`
- `Rbac.hasAllRoles(user, roleNames[], guardName?): Promise<boolean>`

### User-Permission Operations
- `Rbac.getUserPermissions(user): Promise<PermissionRecord[]>`
- `Rbac.givePermission(user, permissionName, guardName?): Promise<void>`
- `Rbac.revokePermission(user, permissionName, guardName?): Promise<void>`
- `Rbac.revokeAllPermissions(user): Promise<void>`
- `Rbac.syncPermissions(user, permissionNames[], guardName?): Promise<void>`
- `Rbac.hasPermission(user, permissionName, guardName?): Promise<boolean>`
- `Rbac.hasAnyPermission(user, permissionNames[], guardName?): Promise<boolean>`
- `Rbac.hasAllPermissions(user, permissionNames[], guardName?): Promise<boolean>`

### Role-Permission Operations
- `Rbac.getRolePermissions(roleId): Promise<PermissionRecord[]>`
- `Rbac.givePermissionToRole(roleName, permissionName, guardName?): Promise<void>`
- `Rbac.revokePermissionFromRole(roleName, permissionName, guardName?): Promise<void>`
- `Rbac.syncRolePermissions(roleName, permissionNames[], guardName?): Promise<void>`

### withRbac Mixin
`withRbac(user)` - adds `hasRole()`, `hasPermission()`, `assignRole()`, `givePermission()`, etc. to any user object

### RBAC Types
```typescript
interface RoleRecord { id, name, guard_name, description?, created_at?, updated_at? }
interface PermissionRecord { id, name, guard_name, description?, created_at?, updated_at? }
interface RbacStore { findRoleByName, createRole, deleteRole, getAllRoles, findPermissionByName, createPermission, ... }
```

### Configured administrators (admins.ts)
List operator emails in `config/auth.ts` and run `./buddy seed:admins` (alias `admins:seed`; safe in a deploy's preStart):
```typescript
admins: ['ops@example.com', 'founder@example.com'],
adminRole: { name: 'admin', guard: 'web' }, // default; false = accounts only
```
- A missing account is created with a verified email and a random password nobody knows; first sign-in is a password reset or a social sign-in linking the verified address.
- Grants only: removing an address never revokes. A malformed or repeated address throws.
- `provisionAdmins({ emails?, role?, accounts?: { findUserId, createUser }, afterEach? })` for app-specific authority (an organization membership): `afterEach({ userId, email, created })` returns `true` when it changed something. Results: `{ email, userId, outcome: 'created' | 'granted' | 'unchanged' }`.
- `adminEmails(list)` normalizes/validates; `nameFromEmail('ada.lovelace@x')` → `Ada Lovelace`.

## Session Auth (session-auth.ts)

- `SessionAuth.login(email, password): Promise<{ user, sessionId }>`
- `SessionAuth.logout(sessionId): Promise<void>`
- `SessionAuth.user(sessionId): Promise<UserModel | undefined>`
- `SessionAuth.check(sessionId): Promise<boolean>`
- `SessionAuth.refresh(sessionId, ttlMs?): Promise<boolean>`, rejects non-positive or non-finite TTLs without changing the session

Internal: database-backed `sessions` rows with expiry, optional IP/User-Agent fingerprint checks, transactional logout and refresh, and timing-safe password comparison with a dummy bcrypt hash. Sessions survive process restarts and are shared by workers through the configured database.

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
`databaseSessionLifetimeMs()`; a value under one second throws (stacksjs/stacks#3597). The auth migrator creates `auth_browser_sessions`; apply the normal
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

## Email Verification (email-verification.ts)

- `EmailVerification.isVerified(user): boolean`
- `EmailVerification.send(user): Promise<void>`
- `EmailVerification.verify(userId, token): Promise<EmailVerificationResult>`
- `EmailVerification.resend(user): Promise<EmailVerificationResult>`

## Password Reset (password/reset.ts)

```typescript
const actions = passwordResets(email)
await actions.sendEmail()
// or: an invitation's first password, a custom expiry, your own delivery
await actions.sendEmail({
  purpose: 'setup',                       // 'reset' (default) | 'setup'
  expiresAt: new Date(Date.now() + 3 * 864e5),
  deliver: async ({ purpose, userId, email, token, url, expiresAt }) => { /* localized mail, ledger */ },
})
const valid = await actions.verifyToken(token)
const result = await actions.resetPassword(token, newPassword)
```

`deliver` runs after the token commits, instead of the framework mail; the
`token`/`url` are the live credential, never log them. `sendEmail` stays a
no-op for unknown or throttled addresses (anti-enumeration) and resolves
`false` for them, `true` when a link was issued and delivered. That result is
for the server: a public endpoint keeps answering every caller the same way,
while an operator-facing one (the dashboard's user invitation) has to know the
mail did not go. The mail states the link's lifetime in words ("7 days", "2
hours", "60 minutes") through the `expiresIn` template variable
(`describeLinkLifetime`); `expireMinutes` is still passed for templates an app
overrides.

### One credential sweep (password/credentials.ts)

- `revokeAccountCredentials(userId, { exceptTokenId?, exceptSessionId?, tx? })`
  stamps `password_changed_at` and revokes two-factor challenges, magic links,
  OAuth grants and codes, access/refresh tokens and sessions, in one transaction
  (joins the caller's when `tx` is given; a `tx` outside its transaction
  throws). The kept token and its refresh token are re-bound to the stamp.
  Returns `{ passwordChangedAt, keptTokenId }`. `resetPassword` runs it.
- `changePassword(userId, current, next, { keepTokenId?, keepSessionId?, notify? })`
  verifies `current`, commits only if that hash is still stored, runs the sweep,
  then notifies after commit (`notify`: `true` = the `password-changed` mail, a
  function = yours, `false` = nothing). Returns `{ success: true, keptTokenId }`
  or `{ success: false, reason: 'invalid-current-password' | 'user-not-found' | 'invalid-new-password' }`.
  Enforce the new password's policy first.
- Any other path that changes how an account proves who it is (recovery, an
  admin forcing a sign-out, an email change) should call the sweep too.

## Registration (register.ts)

- `register(credentials: NewUser): Promise<{ token: AuthToken }>`

### Registration hardening

`register()` refuses a display name that is not a name: no link or web address
(`bit.ly/x`, `example.com`, `www.`, a scheme, `/`, `@`), no markup, no control
characters, only letters, digits, spaces and `. , ' - ( )`, at most
`DISPLAY_NAME_MAX_LENGTH` (80) characters. It answers 422 with a sentence for
the person, and stores the name whitespace-tidied. The rule lives in
`@stacksjs/auth/display-name` (`displayNameProblem`, `displayNameMessage`,
`normalizeDisplayName`).

Mail that greets someone reads the name through `greetingName(name)`: a first
name, or `undefined` when the stored value would not pass registration. Use it
in every mail of your own that goes to an address the recipient has not
confirmed. `RegisterAction` already passes `user:registered` listeners the
greeting name rather than the stored one.

`POST /register` is limited three ways: the route's 3 a minute per client, and
inside the action 20 an hour per client address and 5 an hour per email
(`config.auth.registration.rateLimit: { perIp, perEmail }`, `false` to turn
one off). It also carries the `honeypot` middleware (see `stacks-forms`).

`buddy user:audit` lists accounts whose stored name would be refused today,
with the reason and whether the address was ever verified. It only lists.

## User Helpers (user.ts)

- `authUser(): Promise<AuthUser | undefined>` - `AuthUser` is the User row `User.find` returns
- `check(): Promise<boolean>`
- `id(): Promise<number | undefined>`
- `email(): Promise<string | undefined>`
- `name(): Promise<string | undefined>`
- `isAuthenticated(): Promise<boolean>`
- `logout(): Promise<void>`
- `refresh(): Promise<void>`

## Passkey/WebAuthn

Opt in with `config.auth.passkeys: { enabled: true, origin?: string, name?: string }`.
The canonical origin defaults to `config.app.url`; production requires HTTPS.
`buddy migrate` / `buddy auth:setup` create `passkey_ceremonies` and `passkeys`.

- `beginPasskeyRegistration({ id, email?, name? }, { origin, name })` returns
  `{ ceremony, options }` as JSON. Call only for the authenticated account.
- `finishPasskeyRegistration(userId, ceremony, credentialJSON, party)` consumes
  the account-bound challenge and saves only verified resident credentials.
- `beginPasskeyAuthentication(party)` returns discoverable options without an
  email lookup, usable with conditional mediation and `autocomplete="username webauthn"`.
- `finishPasskeyAuthentication(ceremony, credentialJSON, party)` returns the
  verified user ID; the application then issues its usual session.
- `listPasskeys(userId)` returns display-safe metadata, never public-key material.
- `removePasskey(userId, id, hasAlternativeSignIn?)` serializes removals and
  refuses to remove the last key without another login method. Supply a callback
  when password hashes may be unusable placeholders or other factors exist.

Default routes under `/auth/passkeys` expose registration/options, registration,
authentication/options, authentication (POST), listing (GET) and deletion (DELETE
`/{id}`). Public authentication endpoints require the canonical Origin header;
enrollment/removal also require auth and CSRF protection. Deleting the last key
requires proving the fallback password in the request. All responses are no-store.

Browser code imports **`@stacksjs/auth/passkeys-browser`**, never the server barrel.
It exports `startRegistration`, `startAuthentication(options, { signal?, mediation? })`,
`browserSupportsWebAuthn`, `browserSupportsWebAuthnAutofill`, the JSON option/credential
codecs and types. Abort a pending conditional request before explicit sign-in or
password submission, and on unmount. Serialize results using
`registrationCredentialToJSON` / `authenticationCredentialToJSON` before POSTing.
Native JS contexts require a platform passkey bridge; web support alone does not
provide one. Keep existing native sign-in available until that bridge exists.

Legacy helpers (`getUserPasskeys`, `getUserPasskey`, `storeWebAuthnChallenge`,
`consumeWebAuthnChallenge`) remain for existing integrations. New flows should
use the ceremony API, which supports concurrent anonymous browser attempts.

## Auth Middleware (middleware.ts)

```typescript
export const authMiddlewareHandler = {
  name: 'auth',
  handle: authMiddleware, // validates bearer token, throws 401
}
```


## Rate Limiter (rate-limiter.ts)

Every check/update is async, including when the backing store is memory:

~~~ts
import { RateLimiter } from '@stacksjs/auth'

await RateLimiter.validateAttempt(email)
await RateLimiter.recordFailedAttempt(email)
const locked = await RateLimiter.isRateLimited(email)
await RateLimiter.resetAttempts(email)
~~~

Five failed attempts (`maxFailedAttempts()`, times
`config.security.rateLimit.scale` / `STACKS_RATE_LIMIT_SCALE`) lock an email for
fifteen minutes. The configured store selects atomic Redis when the cache config
selects Redis, wrapped in `FallbackRateLimiterStore` so a Redis outage degrades
to process memory (warned once) instead of failing every sign-in; otherwise
process-local memory. `useSharedStore(options?)` explicitly chooses Redis;
`useStore(custom)` installs a store with atomic recordFailedAttempt;
`useMemoryStore()` and `useConfiguredStore()` reset that choice.
Shared deployments need a shared atomic store. Partial counters expire, and
cleanup thresholds are not hard capacities that evict live lockouts.

## Authorizable Mixin (authorizable.ts)

```typescript
const authUser = withAuthorization(user)
await authUser.can('edit-post', post)
await authUser.cannot('delete-post', post)
await authUser.canAny(['edit', 'delete'], post)
await authUser.canAll(['edit', 'publish'], post)
await authUser.authorize('edit-post', post)  // throws if denied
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
  driver: 'bcrypt',         // 'bcrypt' | 'argon2'
  bcrypt: { rounds: 12 },
  argon2: { memory: 65536, time: 3 }
}
```

### config/security.ts
```typescript
{
  firewall: {
    enabled: true,
    countryCodes: [],
    ipAddresses: { allowlist: [], blocklist: [] },
    rateLimitPerMinute: 500,
    useIpReputationLists: true,
    useKnownBadInputsRuleSet: true
  }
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
import { defineGates } from '@stacksjs/auth'

export default defineGates({
  gates: {
    'access-admin': user => user?.email?.endsWith('@stacksjs.com') ?? false,
    'edit-settings': user => !!user,
    'view-dashboard': user => !!user,
  },
  policies: {
    Post: 'PostPolicy',
  },
})
```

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
- `GET /me` → GetMeAction (auth middleware)
- `POST /logout` → LogoutAction (auth middleware)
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


## Remote MCP authorization

Use `oauthProtectedResourceMetadata` and `oauthProtectedResourceMetadataPath`
for RFC 9728 discovery, with the exact canonical resource URL as the audience.
The authorization server metadata advertises RFC 9207 issuer identification;
`handleOAuthAuthorizationPageRequest` and `handleOAuthAuthorizationConsentRequest`
include the provider issuer in success and error callbacks. Custom adapters using
`oauthAuthorizationConsentResponse` or `oauthAuthorizationRequestErrorResponse`
must pass `provider.issuer` too.

Opt in to RFC 7591 registration with `oauthProvider.dynamicRegistration`:
`{ endpoint?: string, allowedRedirectOrigins: ['https://client.example'] }`.
Origins must be explicit HTTPS origins. The native auth bundle mounts the endpoint
with bounded JSON, CSRF exemption for protocol clients and an IP quota. Custom
route registries can use `handleDynamicOAuthRegistration(provider, metadata)`
after the same bounded read and quota. Registration accepts only authorization
code / refresh grants, `none` or `client_secret_basic`, and exact validated
callback URIs. Anonymous clients have no account owner and no user access until
consent. It never fetches client-controlled URLs. CIMD and private_key_jwt are
not advertised.

Consent may include a `scope` form value containing a non-empty subset of the
requested scopes. `approvedScopes` on the native approval operation enforces
that subset within the authorization transaction. The native consent handler
can return `{ redirect_uri }` JSON for an authenticated first-party SPA that
explicitly sends `Accept: application/json`; ordinary forms still receive a 302.
The browser-bound opaque request, authenticated subject and CSRF policy still
apply. Never construct callback URLs or accept an identity from browser input.

Token and refresh requests retain RFC 8707 `resource` parameters. When supplied,
they must match the complete approved audience set; this provider does not
silently issue a broader token for a narrower resource request. Scope narrowing
continues to use the `scope` parameter. MCP resource servers use
`authorizeOAuthDelegatedToken` with their exact resource, audience, workspace,
required scopes and current subject eligibility. Delegated grants are not login
sessions. Real persistence and HTTP evidence lives in the OAuth code-store and
HTTP lifecycle fixtures, with discovery policy in `oauth-mcp-discovery.test.ts`.

For an application-rendered consent UI, use `createOAuthAuthorizationServer` from
`@stacksjs/auth`. Supply the resolved provider, local consent page, ordinary
server-authenticated identity callback and optional exact connection audience.
It owns bounded registration/token/revocation reads, opaque browser-bound consent,
selected permissions, discovery and subject-owned disconnect. Mount protocol
POST handlers with `parseBody(false)` and `skipCsrf()`; keep router login and CSRF
protection on consent and connection management. Do not duplicate these HTTP
boundaries in applications or accept a subject from client input.

Delegated OAuth bearers are not ordinary login credentials. `Auth.validateToken`,
`Auth.getUserFromToken`, `Auth.currentAccessToken` and `Auth.rotateToken` reject
them even while their grant is active. Generic `auth` middleware therefore does
not authenticate them. OAuth resource endpoints must explicitly use
`authorizeOAuthDelegatedToken` with the exact resource, audience, workspace and
required scopes. Ordinary refresh also refuses delegated refresh credentials;
use the OAuth token endpoint and the registered client's protocol authentication.

### Userinfo and pairwise subjects

The provider has no id_token. A relying party that signs people in with this
provider reads `oauthUserInfoResponse(request, { scopes, resource, audience,
workspaceId, isSubjectEligible, pairwiseSecret, claims })`: the same delegated
token checks as any protected resource, then `{ ...claims, sub }`. `sub` comes
from `pairwiseOAuthSubject(secret, clientId, subject)`, an HMAC that differs per
client so two relying parties cannot join records on it; keep its secret apart
from rotating app keys. `claims({ sub, subject, clientId, scopes })` releases
only what the granted scopes cover, and null answers 401. The socials
`StacksIssuerProvider` is the matching client.

## Token-only recovery endpoints

For high-entropy reset credentials, `mintPasswordResetToken()` returns `{ token, digest }`.
Store the digest in `password_resets.token`, never the plaintext.
Prefer `issuePasswordResetToken(email, { throttleMs?, expiresAt?, eligible? })` when
issuing for an existing account. It locks that account before checking its current
email, the synchronous application eligibility predicate and the saved throttle.
It considers all supported legacy email-case variants when throttling, and retires
them together when replacing the credential. `throttleMs: 0` disables throttling.
It atomically replaces the digest and returns `{ issued: true, token, userId, email }`
or `{ issued: false }`. The latter deliberately combines unknown, ineligible and
throttled accounts; recovery endpoints must keep their public response generic.
Only send the returned credential after issuance commits.
Treat its value as opaque. It is bound to the issuing account, so reassigning an
email address cannot let an old recovery reset the address's new account.
`consumePasswordResetToken(token, async claim => { ... })` locks the owner and token,
checks the stored expiry and consumes it in the same transaction as callback writes.
`claim` is `{ userId, email, hasExplicitExpiry }`; result is `{ consumed: false }` or
`{ consumed: true, value }`. Failures roll back the credential and account changes.
Use database work only in the callback, and send notifications after commit.
The credential is consumed before the callback, so it composes with
`revokeAccountCredentials(claim.userId)`. That sweep also removes any pending
password-reset links; changing a password must retire recovery credentials too.
The existing `passwordResets(email)` flow supports email-addressed bcrypt tokens.

## Enterprise relying-party identity

Use `@stacksjs/auth/enterprise-oidc` for signed OIDC callbacks with PKCE, state,
nonce, issuer, audience and JWKS verification. Use `@stacksjs/auth/enterprise-saml`
for signed SAML requests and strict signed Response + Assertion verification.
Keep each challenge in a native durable, browser-bound, one-use OAuth flow and
consume it before accepting a callback. These helpers return provider subject
identity only; they never assign roles or link a local account by email.

HQ.support uses operator-approved issuer/endpoint configuration. The OIDC helper
requires HTTPS endpoints on the issuer origin by default, plus client-secret-post
support. For a provider such as Amazon Cognito, set
`approvedEndpoints.authorizationEndpoint` and `approvedEndpoints.tokenEndpoint`
to the complete hosted URLs ending in `/oauth2/authorize` and `/oauth2/token`.
Discovery must match each configured URL exactly. Keep the pool's regional URL
as `issuer`. If the signing keys also use a separate origin, approve their exact
URL with `approvedEndpoints.jwksUri`. Leave approvals unset for endpoints that
follow the issuer-origin default.

For an application using the SAML subpath, install its optional peers directly:

```sh
bun add @node-saml/node-saml@^5.2.0 @xmldom/xmldom@^0.9.12 xml-crypto@^6.4.0
```

SAML requires persistent NameIDs, RSA-SHA256 and SHA256 digests, exact audience and
callback recipient, request correlation and bounded assertion lifetime. Provider
configuration and private keys belong to the operator, never login input.

Tests: `auth/tests/enterprise-oidc.test.ts` and `auth/tests/enterprise-saml.test.ts`.
They exercise signed fixtures and refusals, not live identity-provider readiness.
Deprovision workspace memberships and linked identities within that workspace;
a tenant administrator must not revoke another workspace's native credentials.
