# Auth, Tokens, Gates, RBAC, and Account Helpers Reference

Disclosed reference for `stacks-auth`. Return to [SKILL.md](../SKILL.md) for the core workflow and rules.

## Contents

- Auth Class (authentication.ts) - Static Methods
- Token System (tokens.ts)
- Authorization Gates (gate.ts)
- RBAC System (rbac.ts)
- Email Verification (email-verification.ts)
- Password Reset (password/reset.ts)
- Registration (register.ts)
- User Helpers (user.ts)
- Passkey/WebAuthn
- Rate Limiter (rate-limiter.ts)
- Authorizable Mixin (authorizable.ts)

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

### First-party API keys (`api-keys.ts`, `api-key-policy.ts`)

Use the dedicated first-party API key system (`api_keys` table, created by `migrateAuthTables`) for server-to-server keys, browser publishable keys (`pk_`), service credentials, and team/project/user machine keys. Never add a hand-rolled `*_key` / `*_token` column, generate an ad-hoc secret string, or write a custom comparison function.

Only the SHA-256 digest is stored; the plaintext (`CreatedApiKey.plaintext`) is returned once on creation or rotation. Lookups are cached in process (`cacheTtlSeconds`, default 30 s; `negativeCacheTtlSeconds`, default 5 s) and `last_used_at` updates are flushed in batches (`usageFlushSeconds`, default 60 s).

```ts
import {
  apiKeysInUse,
  createApiKey,
  listApiKeys,
  revokeApiKey,
  rotateApiKey,
  suspendApiKey,
  unsuspendApiKey,
  updateApiKey,
  verifyApiKey,
  verifyApiKeyValue,
} from '@stacksjs/auth'

// Secret key for servers (default prefix `sk_`). Under a compliance profile,
// leaving `expiresAt` unset applies `config.auth.apiKeys.maxLifetime` (90 days).
const { plaintext, key } = await createApiKey({
  owner: { type: 'Team', id: team.id },
  name: 'Billing sync worker',
  kind: 'secret',
  scopes: ['invoices:read'],
  allowedIps: ['203.0.113.0/24'],
})

// Publishable key for browsers (default prefix `pk_`): requires `allowedOrigins`.
const pub = await createApiKey({
  owner: { type: 'Project', id: project.id },
  name: 'Web SDK',
  kind: 'publishable',
  scopes: ['events:ingest'],
  allowedOrigins: ['https://app.example.com', 'https://*.example.com'],
})

// Verify from a Request (`X-Api-Key` / `config.auth.apiKeys.header` or `Authorization: Bearer`)
const check = await verifyApiKey(request, { scopes: ['invoices:read'] })
// Or verify a key read outside standard headers:
const direct = await verifyApiKeyValue(plaintext, { scopes: ['invoices:read'], ip: '203.0.113.10' })

// Manage lifecycle: rotate with zero-downtime overlap, suspend, update, or revoke
const rotated = await rotateApiKey(key.id, { overlapSeconds: 3600 })
await updateApiKey(rotated.key.id, { scopes: ['invoices:read', 'invoices:write'] })
await suspendApiKey(rotated.key.id)
await unsuspendApiKey(rotated.key.id)
const keys = await listApiKeys({ type: 'Team', id: team.id })
await revokeApiKey(rotated.key.id)
const audit = await apiKeysInUse()
```

- **Route middleware (`api`):** Protect routes with `.middleware('api')` or scoped `.middleware('api:geocode.read,billing.write')` (`storage/framework/defaults/app/Middleware/Api.ts`). Verified keys are attached to `request._apiKey` and `request._apiKeyOwner` (`{ type, id }`). Missing/unknown/revoked/expired keys return `401`; suspended keys or IP/origin/scope mismatches return `403`.
- **Lifetime cap (`config.auth.apiKeys.maxLifetime`):** Read with `apiKeyMaxLifetimeMs()` / `apiKeyExpiryLimit(madeAt, maxLifetimeMs?)`. `createApiKey` and `updateApiKey` throw `ApiKeyLifetimeError` past the cap; `rotateApiKey` caps replacements at `now + maxLifetime`. `verifyApiKeyValue` continues accepting older keys while `buddy compliance:check` (`api-key-lifetime`) flags live keys via `apiKeysInUse()`.
- **CLI and account offboarding:** `buddy make:api-key` mints keys from the CLI. `disableUser()` revokes user-owned API keys (`revokeOwnerApiKeys({ type: 'User', id })`) and `verifyApiKeyValue` refuses keys whose `User` owner is disabled.
- **Additional helpers:** `apiKeyFromRequest(request)`, `apiKeyHasScopes(key, required)`, `originAllowed(origin, allowed)`, `ipAllowed(address, allowed)`, `flushApiKeyUsage()`, `clearApiKeyCache()`.

### Scoped personal access tokens for user-owned CLI and OAuth credentials

When a credential represents a user acting as themselves (a CLI login or a user-managed token on `/auth/tokens`) or must share the `oauth_access_tokens` table, use `createToken` / `findToken` rather than a custom column:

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

`buddy user:disable <id|email>` and `buddy user:enable <id|email>` run
`disableUser` / `enableUser` (`disabled-accounts.ts`): a disabled account
cannot sign in by any path, and disabling revokes its sessions, tokens and
API keys in one transaction. An account that does not exist exits 1.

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
- `beginEmailPasskeyAuthentication(email, party)` / `finishEmailPasskeyAuthentication(email,
  credentialJSON, party)` do the same for a form that asks for the address first.
  The options look alike whether or not the address has an account.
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
