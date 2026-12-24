# Session Hardening, Compliance Policies, and Security Events

Deep reference for `stacks-auth`. Load when configuring or modifying automatic logoff, DB outage behavior, required MFA, password policies, API key lifetimes, access reviews, account offboarding, security-event audit chains, or durable database browser sessions.

## Table of Contents

- [Automatic logoff (session-policy.ts)](#automatic-logoff-session-policyts)
- [When the database fails](#when-the-database-fails)
- [Required MFA (mfa-policy.ts, mfa.ts)](#required-mfa-mfa-policyts-mfats)
- [Required password change (password-change.ts)](#required-password-change-password-changets)
- [Password policy (password-policy.ts, password-checks.ts)](#password-policy-password-policyts-password-checksts)
- [API key lifetime (api-key-policy.ts, api-keys.ts)](#api-key-lifetime-api-key-policyts-api-keysts)
- [Last sign-in and access reviews](#last-sign-in-and-access-reviews)
- [Disabled accounts](#disabled-accounts)
- [Security events](#security-events)
- [Durable database browser sessions](#durable-database-browser-sessions)
- [Two-factor secrets at rest (two-factor.ts)](#two-factor-secrets-at-rest-two-factorts)
- [Lower-level session helpers](#lower-level-session-helpers)

## Automatic logoff (session-policy.ts)

`idleTimeout`, `sessionLifetime`, and `rememberMe` in `config/auth.ts` end a session on its own. Unset, each follows the compliance profile (15 minutes, 12 hours, off) and is off without one; an explicit app setting wins (`0` and `true` included). Read them through `idleTimeoutMs()`, `sessionLifetimeMs()`, and `rememberMeAllowed()`: `config.auth.idleTimeout` is `undefined` under a profile, so reading it directly skips the profile's value.

- **Idle:** every validated request touches the access token's `updated_at`. `refreshToken()` is not activity: it refuses a pair whose access token sat unused past the timeout and revokes it.
- **Lifetime:** `oauth_refresh_tokens.session_started_at` carries the sign-in time across rotations. Access/refresh expiries, browser sessions, and `databaseSessionLifetimeMs()` are capped at the session end. `SessionAuth.refresh` never extends a database session past its first expiry. A token issued without a refresh token is not a session and is left alone.
- **Remember-me rotation:** the first request to use a cookie replaces it; `graceSeconds` (30 when authenticated) keeps the old cookie valid for concurrent requests. `rotate: false` verifies without spending. With remember-me disabled, `verifyRememberCookie` returns `{ valid: false, reason: 'disabled' }` and `login(user, { remember: true })` sets no cookie.
- **Password confirmation:** `POST /confirm-password` and `confirmPassword()` share `passwordConfirmationKey` keyed by user and credential.
- **SessionEndedError:** HTTP 401 with `details: { sessionEnded: 'idle' | 'lifetime' }`. `sessionEndOf(token)` reports it for unrevoked, non-delegated sessions ended by automatic logoff; the stx page gate redirects with `?signed_out=idle|lifetime` and browser `onSessionExpired` receives `ended` and `message`.
- Evidence: `auth/tests/automatic-logoff.test.ts`.

## When the database fails

A brief database outage does not sign users out:

- **Bookkeeping writes are best-effort:** `touchAccessToken`, `touchSessionActivity`, idle revoke, and `forgetRefusedSession` log a warning on failure and let the request finish.
- **Lookups that cannot read throw:** `getUserFromToken`, `validateToken`, `sessionUser`, and `sessionCheck` throw (only a missing `sessions` table means unauthenticated). The stx page gate returns 503 on `auth` and renders the page on `guest`; the production dashboard gate returns 503 (`uncheckedSignInResponse()`); route `auth` middleware surfaces 500 so `useAuth` rides out the outage.
- Evidence: `auth/tests/sign-in-database-failure.test.ts`, `auth/tests/page-gate.test.ts`, `actions/tests/dashboard-gate.test.ts`.

## Required MFA (mfa-policy.ts, mfa.ts)

`auth.mfa.required` is `true` or `{ roles: [...] }`. Unset, it follows the compliance profile (every account) and is off without one; `false` wins over a profile. Read through `mfaRequirement()`, which throws on invalid shapes. Either TOTP (`two_factor_enabled`) or a passkey satisfies the requirement.

- `mfaEnrollmentPending(account)` checks whether the user requires a factor (`mfaRequiredFor` via `getUserRoles`) and has none (`secondFactors` on primary). Route `auth` middleware, `optionalRequestUser()`, stx page gate (redirects to `MFA_ENROLLMENT_PATH`), and dashboard gate (redirects with `?next=`) enforce it; API routes return 403 `MfaEnrollmentRequiredError` with `details: { mfaEnrollmentRequired: true, enroll }`.
- `.middleware('auth:enrolling')` (`MFA_ENROLLING`) allows enrollment endpoints (TOTP/passkey setup, `/me`, sign-outs, impersonation status/stop).
- Sign-in actions return `mfa_enrollment_required: true`; `afterSignIn(result, next)` routes the browser to enrollment. Passkey-only accounts are refused password/link/social sign-in (`passkeySignInRequired()`, 403 `requires_passkey: true`).
- `mfaStatuses(accounts)` batch-reads second factors in two queries for dashboard listings.
- Evidence: `auth/tests/mfa-required.test.ts`.

## Required password change (password-change.ts)

`requirePasswordChange(id)` stamps `users.password_change_required_at` for an account whose password someone else set. `passwordChangePending(account)` reads it (primary); the same places that enforce required MFA enforce it, and it comes first when both are due.

- `.middleware('auth:changing-password')` (`CHANGING_PASSWORD`) lets such an account through, and one that has to enroll MFA: `/me`, `PUT /me/password`, sign-outs, impersonation status/stop. Everything else is 403 `PasswordChangeRequiredError` with `details: { passwordChangeRequired: true, change }`; pages redirect to `PASSWORD_CHANGE_PATH`.
- Sign-in actions return `password_change_required: true`; `afterSignIn(result, next)` routes the browser. A custom sign-in reads `passwordChangeRequired` from `completeSignInForUser()`.
- `changePassword()` and `resetPassword()` clear it in their transaction and refuse the old password. Code that writes `users.password` itself must clear it.
- CLI: `buddy user:add <email> --verified --must-change-password`, `buddy user:require-password-change <id|email>`.
- Evidence: `auth/tests/password-change.test.ts`.

## Password policy (password-policy.ts, password-checks.ts)

`auth.passwordPolicy` is `{ minLength, breached, history }`. Unset, it follows the compliance profile (12, `true`, 5) and defaults to (8, `false`, 0). Read via `passwordPolicy()` (throws on unknown keys, `minLength` outside 8..255, `history` outside 0..24, or non-HTTPS `breached.endpoint` off localhost).

- Enforced in `register()`, `resetPassword()`, and `changePassword()`. Length and breach check (`passwordProblem()`) run before history (`reusesRecentPassword()`), which runs only after verifying the current password or reset link so it is never an oracle.
- Refusals: `PasswordPolicyError` (422, `details.rule`) on register; `{ reason: 'password-policy', rule }` on reset (keeps link); `{ reason: 'invalid-new-password', rule, message }` on change.
- `breachedPassword()` sends the 5-char SHA-1 prefix with `Add-Padding: true`, refuses redirects, and fails open (`null`, logged) on timeout. Point `breached.endpoint` at a local fake in tests.
- `password_histories` stores `history - 1` replaced hashes (`rememberReplacedPassword()`, cleared by `forgetPasswordHistory()` on GDPR erasure).
- Evidence: `auth/tests/password-policy.test.ts`, `password-policy-paths.test.ts`.

## API key lifetime (api-key-policy.ts, api-keys.ts)

`auth.apiKeys.maxLifetime` sets max key lifetime in ms (compliance profile: 90 days; unset without profile: 0 / no max; `false` or `0` overrides profile). Read via `apiKeyMaxLifetimeMs()`.

- `createApiKey()` defaults omitted expiry to the max and throws `ApiKeyLifetimeError` past it. `updateApiKey()` rejects `expiresAt: null` or past `createdAt + max`. `rotateApiKey()` caps replacement at `now + max`.
- `verifyApiKeyValue()` keeps existing legacy keys working; `apiKeysInUse()` counts live keys for compliance checks.
- Evidence: `auth/tests/api-key-lifetime.test.ts`.

## Last sign-in and access reviews

- Every session-issuing sign-in calls `signedIn(user)` (`last-login.ts`), stamping `users.last_login_at` inside the transaction and announcing `user:logged-in`. Pass `{ recordSignIn: false }` to `Auth.loginUsingId` for impersonation ("Sign in as"). Token refreshes do not stamp it.
- `accessReview()` lists non-soft-deleted accounts with roles, direct permissions (`getUserDirectPermissions`), TOTP/passkey counts, last sign-in, `disabled`, and `disabledAt`. Run `buddy access:review [--json|--csv]`. See `docs/compliance/access-reviews.md`.

## Disabled accounts

`users.disabled_at` marks an account offboarded (`isDisabledAccount(row)` or `isUserDisabled(id)`).

- `disableUser(id)` / `enableUser(id)` return `{ changed, disabledAt, revokedApiKeys }` or `null`. Runs in one transaction: locks row (`FOR UPDATE` off SQLite), sets `disabled_at`, announces `user:disabled`, revokes all account credentials (`revokeAccountCredentials`) and API keys (`revokeOwnerApiKeys`). Enabling does not restore revoked credentials. Throws `DisabledAtMissingError` if `users.disabled_at` has not been migrated.
- Refused while disabled: `Auth.verifyCredentials` (returns like bad password + `user:login-failed` reason `disabled`), `Auth.loginUsingId`, `SessionAuth.login`, password grant, magic links, password resets, `createApiKey`, and existing tokens/sessions/API keys at verification time.
- CLI: `buddy user:disable <id|email>` and `buddy user:enable <id|email>`; dashboard actions refuse disabling the operator's own account.
- Evidence: `auth/tests/disabled-accounts.test.ts`, `disabled-accounts-drivers.test.ts`.

## Security events

`SECURITY_EVENTS` in `security-events.ts` (payload types in `core/events/src/index.ts`).

- `announceSecurityEvent(event, payload)` dispatches after transaction commit (`enqueueAfterCommit`), except `user:login-failed` which fires on commit or rollback (`enqueueAfterTransaction`).
- When `securityEventsEnabled()` is true (`auth.securityEvents` or compliance profile), the singleton recorder appends to `security_events` via `appendToAuditChain()`, capturing actor (`resolveTrailActorId()`), `clientAddress()`, user agent, and `getTraceId()`. Await `securityEventsSettled()` in tests.
- Announced on: sign-ins, credential refusals/lockouts, sign-outs, password resets, RBAC grant changes, API key lifecycle, account disable/enable, personal token create/revoke, and default password/email/2FA/passkey actions. Not announced on: token refresh, failed passkey assertion, deleting a role.
- Evidence: `auth/tests/security-events.test.ts`.

## Durable database browser sessions

Keep browser authority separate from short-lived API bearer credentials. After completed password/MFA, registration, or verified SSO/social sign-in, exchange the freshly issued full-scope sign-in token server-side:

```typescript
const session = await startBrowserSession(issued.token, {
  previousSession: request.cookie('session_id'),
})
if (!session) throw new Error('Sign-in is no longer valid')
headers.append('Set-Cookie', browserSessionCookie(session))
```

- Never expose a public bearer-to-browser-session exchange endpoint; limited/delegated tokens cannot acquire browser authority.
- The exchange atomically locks the owner, revalidates the token, saves the hash-backed `auth_browser_sessions` row (created by `buddy migrate --auth`), revokes the consumed access/refresh pair, and retires the previous browser cookie.
- Configure `auth.session.lifetime` in ms (default 24h, capped at `sessionLifetimeMs()`, must be >= 1000 ms), independent of `auth.tokenExpiry`.
- Cookie `session_id` is HttpOnly, SameSite, and Secure per canonical `APP_URL`. Normal reads do not rotate cookies or extend absolute expiry. Keep CSRF protection on sign-in, logout, and session-management mutations.
- `browserSessions(userId, currentCredential?)` returns owner-scoped metadata and safe identifiers (never replayable as cookies/bearers). `revokeBrowserSession(userId, identifier)` revokes one; `SessionAuth.logout(credential)` and `clearedBrowserSessionCookie()` end the active session; `revokeAccountCredentials(id, { exceptSessionId })` revokes the rest.
- Evidence: `auth/tests/browser-session-store.test.ts`.

## Two-factor secrets at rest (two-factor.ts)

`users.two_factor_secret` and `two_factor_pending_secrets.secret` are sealed with `APP_KEY` (`sealed:v1:` + `encrypt()`). Never store or compare raw secrets:

- `sealTwoFactorSecret(secret)` before writing (throws without `APP_KEY`).
- `openTwoFactorSecret(stored)` before `verifyTOTP` (legacy plaintext passes through; undecryptable sealed values throw).
- `getTwoFactorState(userId)` returns the opened secret and throws if undecryptable.
- Plaintext secrets reseal on next valid code, and `buddy migrate` seals remaining rows (`sealTwoFactorSecrets()`). Tests enabling 2FA must supply `APP_KEY` / `config.app.key`.

## Lower-level session helpers

All from `@stacksjs/auth`. Prefer `Auth` and the shipped actions; use these when a custom action needs one step of them.

- `confirmUserPassword(userId, password)` returns whether it is the user's current password: the re-check before a sensitive change (ownership transfer, account deletion). It is `false` for an account with no password (social or passkey only), so offer those another factor.
- `sessionLogin(email, password, { ip?, userAgent?, previousSession? }?)` checks the credentials with the per-email lockout and returns `{ user, sessionId }`.
- `tryAuthenticateRequest(req)` returns the user or `null` without refusing the request, for a public route that shows more to a signed-in visitor.
- `authCookieForBrowserSession(token, expiresIn)` serializes the browser cookie from the issued token's lifetime in seconds. Do not build that cookie by hand: a cookie that outlives its token looks signed in and is not.
- `AUTH_USERNAME_FIELD` and `AUTH_PASSWORD_FIELD` (or `config/auth.ts` `username` / `password`) rename the credential fields.
