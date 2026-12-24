/**
 * Augmentation target: the ability names this application's own gates define.
 *
 * Declared in the package entry so `declare module '@stacksjs/auth'` merges
 * reliably into `GateName`, `Ability`, and `AbilityArgs`.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface AppGates {}

/**
 * Augmentation target: policy classes under `app/Policies/` and defaults.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface PolicyClasses {}

/**
 * Augmentation target: models a policy may be registered for.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface PolicyModels {}

/**
 * Augmentation target: role names registered by the application for RBAC.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface AppRoles {}

/**
 * Augmentation target: permission names registered by the application for RBAC.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface AppPermissions {}

/**
 * Augmentation target: custom authentication guards registered via `Auth.extend()`.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface AuthGuardRegistry {}

export * from './authentication'
export * from './guards'
export * from './remember-me'
export * from './impersonation'
export { requestImpersonation } from './impersonation-auth'
export * from './impersonation-store'
export * from './authenticator'
export * from './client'
export * from './credential-user'
export * from './disabled-accounts'
export * from './middleware'
export * from './oauth-authorization'
export * from './oauth-authorization-endpoint'
export * from './oauth-authorization-requests'
export * from './oauth-authorization-response'
export * from './oauth-authorization-codes'
export * from './oauth-browser-session'
export * from './oauth-client-registration'
export * from './oauth-consent'
export * from './oauth-delegated-access'
export * from './oauth-grants'
export * from './oauth-introspection'
export * from './oauth-metadata'
export * from './oauth-provider'
export * from './oauth-pruning'
export * from './auth-pruning'
export * from './oauth-pkce'
export * from './oauth-revocation'
export * from './oauth-token-exchange'
export * from './oauth-token-endpoint'
export * from './oauth-token-request'
export * from './oauth-token-response'
export * from './rate-limiter'

// WebAuthn/Passkey support (now using ts-auth - no external dependencies)
export * from './magic-link'
export * from './passkey'
export * from './passkeys'

export * from './password/reset'
export * from './password/reset-token'
export * from './password-confirm'

// The password policy: length, the breach check and the history, each
// following the compliance profile when the app left it unset (stacksjs/stacks#3604).
export * from './password-policy'
export * from './password-checks'

export * from './register'
export { recordSignIn } from './last-login'
export * from './display-name'

export * from './user'

// Token management (Laravel Passport-style)
export * from './tokens'

// Authorization Gates & Policies (Laravel-style)
export * from './gate'
export * from './policy'
export * from './authorizable'
export * from './permissions'

// Role-Based Access Control (RBAC)
export * from './rbac'
export { accessReview } from './access-review'
export type { AccessGrant, AccessReview, AccessReviewUser } from './access-review'
export { createBqbRbacStore } from './rbac-store-bqb'
export { DEFAULT_ROLE_PACKS, seedDefaultRoles } from './rbac-seed'
export { adminEmails, databaseAdminAccounts, nameFromEmail, provisionAdmins } from './admins'
export type { AdminAccountStore, AdminRole, ProvisionAdminsOptions, ProvisionedAdmin } from './admins'
export type { SeedDefaultRolesResult } from './rbac-seed'

// Email Verification
export * from './email-verification'
export * from './email-change'

// Session-based Authentication (SPA Cookie Auth)
export * from './session-auth'

// Automatic logoff: the idle timeout, the session lifetime and remember-me,
// each following the compliance profile when the app left it unset.
export * from './session-policy'

// Required MFA: who must have a second factor, and the refusal an account
// that has none gets everywhere but enrollment (stacksjs/stacks#3601).
export * from './mfa'

// Required password change: an account someone else set a password for
// chooses its own before it can do anything else.
export * from './password-change'

// Security events: sign-ins, refused sign-ins, sign-outs, MFA, roles,
// permissions, tokens and API keys, recorded in `security_events` when a
// compliance profile or `auth.securityEvents` asks for it.
export * from './security-events'

// Cookie-carried access tokens, for server-rendered pages.
export * from './cookie-auth'
export * from './browser-session'
export * from './browser-session-store'
export * from './request-token'
export * from './try-authenticate'

// The stx page gate (`middleware: ['auth' | 'guest']`), token-validating.
export * from './page-gate'

// Social sign-in: which local user a provider identity resolves to.
export * from './socials'
export * from './social-accounts'
export * from './complete-sign-in'
export * from './step-up'

// One-use, browser-bound codes that move a redirect flow's sign-in into a page.
export * from './session-handoff'

// TOTP (Two-Factor Authentication) - re-export from ts-auth
export {
  generateTOTP,
  verifyTOTP,
  generateTOTPSecret,
  totpKeyUri,
} from '@stacksjs/ts-auth'

// TOTP setup/enable/disable + login-challenge persistence
export * from './two-factor'
export * from './two-factor-recovery-codes'

// Team resolution from auth credentials (dashboard-form scoping)
export * from './team'
export * from './team-roles'
export * from './team-seats'
export * from './api-keys'
// The longest an API key may live, following the compliance profile when the
// app left it unset (stacksjs/stacks#3607).
export * from './api-key-policy'

// Referral codes, signup attribution, and server-verified conversions.
export * from './referrals'

export * from './oauth-dynamic-registration'
export * from './oauth-protected-resource'
export * from './oauth-userinfo'

export * from './oauth-oidc'
export * from './oauth-server'
