---
name: stacks-auth
description: Use for authn/z - passkeys, 2FA, RBAC, gates, policies, sessions, tokens, CSRF, resets. Covers @stacksjs/auth, config/auth.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Authentication & Authorization

`@stacksjs/auth` provides authentication, sessions, tokens, passkeys, TOTP/2FA, RBAC, gates, and policies (built on `@stacksjs/ts-auth`).

## Disclosed References

Load only when your task touches that area:

- [API, Tokens, RBAC, Gates, Passkeys, and Rate Limiter Reference](references/api-reference.md) - full static method signatures across `Auth`, API keys, tokens, gates, RBAC, email verification, password reset, passkeys, and `RateLimiter`.
- [Session Hardening, Compliance Policies, and Security Events](references/session-and-compliance.md) - automatic logoff (`idleTimeout`/`sessionLifetime`), DB outage behavior, required MFA, password policy (`password_histories`, breach check), API key lifetime, access reviews, disabled accounts, `security_events` audit chain, durable DB browser sessions (`startBrowserSession`), and sealed 2FA secrets at rest.
- [Account Workflows](ACCOUNT-WORKFLOWS.md) - magic links, completed 2FA login, active teams, social account linking, role seeding, referrals, and cookie auth.
- [Enterprise Identity and Remote MCP Auth](references/enterprise-and-mcp.md) - remote MCP authorization, token-only recovery endpoints, and enterprise relying-party identity.

## Key Paths

- Core source: `storage/framework/core/auth/src/` (build: `cd storage/framework/core/auth && bun build.ts`)
- Configs: `config/auth.ts`, `config/security.ts`, `config/hashing.ts`
- App authorization: `app/Gates.ts`, `app/Policies/`, `app/Middleware/`, `app/Middleware.ts`
- Default site auth views: `storage/framework/defaults/resources/views/{login,register,forgot-password}.stx`, `password/reset/[token].stx`, `auth/magic/[token].stx`
- Default dashboard auth views: `storage/framework/defaults/views/dashboard/{login,register,forgot-password}.stx`

## Customizing Auth Flows (`buddy make:auth`)

Login, registration, 2FA, logout, and password reset work out of the box from `defaults/routes/auth.ts`. Run `buddy make:auth` only when customizing them (copies views, `resources/components/Dashboard/Auth/`, `app/Actions/Auth/`, `app/Actions/Password/`, and `app/password-policy.ts`, then refreshes the action registry). Pass `--api` for actions only, `--dry-run` to preview, or use `buddy publish:view|component|action` to copy a single file so the rest stay upgradeable.

## Auth Cookies and Session Auth

Always use `@stacksjs/auth/cookie` rather than hand-rolling cookie helpers:

```typescript
import { authCookie, authCookieToken, clearAuthCookie } from '@stacksjs/auth/cookie'

const setCookie = authCookie(token, { maxAge: 60 * 60 * 24 }) // HttpOnly, SameSite=Lax, Secure per APP_URL
const clearCookie = clearAuthCookie()
const tokenFromCookie = authCookieToken(request)
```

`SessionAuth` (`session-auth.ts`) stores database-backed `sessions` rows (`login`, `logout`, `user`, `check`, `refresh`) with timing-safe dummy-hash password checks. For durable browser sessions separated from short-lived API bearers (`startBrowserSession`, `browserSessionCookie`), see [references/session-and-compliance.md](references/session-and-compliance.md).

## Two-Factor Authentication

- `generateTwoFactorSecret()`, `generateTwoFactorToken(secret)`, `verifyTwoFactorCode(token, secret)`, `generateTwoFactorUri(user?, service?, secret?)`
- Re-exported from `@stacksjs/ts-auth`: `generateTOTP`, `verifyTOTP`, `generateTOTPSecret`, `totpKeyUri`
- Secrets at rest are sealed with `APP_KEY` via `sealTwoFactorSecret()` / `openTwoFactorSecret()` / `getTwoFactorState()` (see [references/session-and-compliance.md](references/session-and-compliance.md)).

## Configuration (`config/auth.ts`, `config/hashing.ts`, `config/security.ts`)

```typescript
// config/auth.ts
const tokenExpiry = 60 * 60 * 1000
export default {
  default: 'api',
  guards: { api: { driver: 'token', provider: 'users' } },
  providers: { users: { driver: 'database', table: 'users' } },
  username: 'email',
  password: 'password',
  tokenExpiry,
  refreshTokenExpiry: 30 * 24 * 60 * 60 * 1000,
  browserSession: {
    baselineLifetime: tokenExpiry,
    rememberedLifetime: tokenExpiry,
    withRefreshToken: false,
    logoutRedirect: '/login?logged_out=1',
  },
  defaultAbilities: ['*'],
  defaultTokenName: 'auth-token',
  passwordReset: { expire: 60, throttle: 60 },
}
```

- `config/hashing.ts`: `driver: 'bcrypt' | 'argon2' | 'argon2id' | 'argon2i' | 'argon2d'` (bcrypt 12 rounds default, `rehashOnLogin: true`).
- `config/security.ts`: `rateLimit: { scale: 1 }` (raise in test suites rather than disabling limits), `api: { rowScoping: 'deny' }`.

## Application Gates (`app/Gates.ts`) and Middleware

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
  policies: { Post: 'PostPolicy' }, // explicit mapping wins over <Model>Policy convention
})
```

- Decide authorization by role, never by email domain (anyone can register an unverified address).
- Gates are registered at boot by `initializeAuthorization()` inside `injectGlobalAutoImports()`.
- Middleware aliases: `auth`, `auth:enrolling`, `guest`, `verified`, `abilities`, `can`, `role`, `permission`, `team`, `signed`, `throttle`, and `env:local|development|staging|production` (colon, never dot). See `stacks-middleware`.

## Default API Routes and User Traits

- Flat auth URLs: `POST /login`, `POST /register`, `POST /logout` (`auth:enrolling`), `GET /me` (`auth:enrolling`), `POST /auth/refresh`, `POST /auth/token`, `GET /auth/tokens`, `DELETE /auth/tokens/{id}`.
- Social bundle: `GET /auth/{provider}` -> `GET|POST /auth/{provider}/callback` (redirects with `#stx_handoff=<code>`) -> `POST /auth/handoff`.
- User model traits: `useAuth: { usePasskey: true }`, `useUuid: true`, `useTimestamps: true`, `useSocials: ['github']`.

## Gotchas

- **Double-submit CSRF:** cookie-authenticated `POST`/`PUT`/`PATCH`/`DELETE` requests require `X-CSRF-Token` matching the CSRF cookie. Bare `fetch()` in `<script client>` gets 403; use STX `useMutation` / `useFetch` (auto-echoes `X-CSRF-Token`) or read the token helper from `@stacksjs/browser/composables/csrf`.
- **Generated `useApi` routes fail closed (`rowScoping: 'deny'`):** if a generated `store`/`update`/`destroy` route 404s, the model lacks an owner (`team_id`/`user_id`, an `ownership` resolver from `@stacksjs/orm`, or explicit `ownership: false`). That 404 is policy, not a router bug.
- **Default auth pages follow route bundles:** site auth views (`/login`, `/register`, `/forgot-password`, `/password/reset/[token]`, `/auth/magic/[token]`) are served only when the `auth` default route bundle mounts (unless `ui.defaultViews: true` or the app ships its own `resources/views/login.stx`). `feature('auth')` controls models, not default auth routes (`STACKS_DEFAULT_ROUTES`).
- **Auth resolution order:** parsed `Authorization: Bearer <token>` first, then the configured HttpOnly token cookie (`auth-token`), then database browser session (`session_id`). New access tokens are opaque 40-byte hex hashed at rest; never log or parse raw bearers.
- **Unknown abilities deny by default:** an unregistered gate/policy denies silently; verify `initializeAuthorization()` ran in tests (`bootTestEnvironment()`).
- **RBAC cache:** call `Rbac.flushCache()` after direct SQL role/permission edits. `syncRoles()` / `syncPermissions()` are guard-scoped.
- **Multi-worker rate limiting:** defaults to process-local memory; configure Redis in `config/cache.ts` for shared limits across workers.
- **Request-scoped identity:** never cache the authenticated user in module globals; revocation-sensitive reads use the primary DB path.
- **Compliance profile defaults:** read `idleTimeoutMs()`, `sessionLifetimeMs()`, `rememberMeAllowed()`, `mfaRequirement()`, `passwordPolicy()`, and `apiKeyMaxLifetimeMs()` instead of raw `config.auth.*` fields so `config/compliance.ts` profile defaults apply.
