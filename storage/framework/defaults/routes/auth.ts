/**
 * Framework Default Routes - Auth
 *
 * Login, registration, logout, token refresh and revocation, passkeys, TOTP
 * 2FA, and password reset.
 *
 * Split out of `dashboard.ts` for stacksjs/stacks#2229. That file bundles the
 * auth surface together with storefront cart/checkout, reviews, sitemap, AI
 * and voice, and the only gate over the whole thing is `feature('dashboard')`
 * - so an app that wanted `/login` and 2FA but ships no `Product` or `Coupon`
 * had to either mount the commerce demo surface or set
 * `STACKS_SKIP_DEFAULT_ROUTES=1` and re-declare every auth route by hand, rate
 * limits included. One reporting app did the latter and permanently gave up
 * 2FA, sign-out-everywhere and API token management, because re-registering
 * those was not worth the maintenance.
 *
 * Mounted by `defaults/bootstrap.ts` as the `auth` bundle; see
 * `resolveDefaultRouteBundles` in `core/router/src/route-loader.ts` for how an
 * app selects bundles.
 *
 * Users should NOT edit this file. To override any route here, define the same
 * method + path in your `routes/api.ts`: bun-router is first-registration-wins
 * and user routes load first, so your handler always takes priority.
 */

import { handleDynamicOAuthRegistration, oauthAuthorizationServerMetadataPath, openidConfigurationMetadataPath, resolveOAuthProviderConfig } from '@stacksjs/auth'
import { config, feature as isFeatureEnabled } from '@stacksjs/config'
import { route } from '@stacksjs/router'
import { readJsonBody, RequestBodyError } from '@stacksjs/router/body'

const oauthProvider = resolveOAuthProviderConfig(config.auth.oauthProvider)
const oauthAuthorizationPath = oauthProvider ? new URL(oauthProvider.endpoints.authorization).pathname : '/oauth/authorize'
const oauthTokenPath = oauthProvider ? new URL(oauthProvider.endpoints.token).pathname : '/oauth/token'
const oauthRevocationPath = oauthProvider ? new URL(oauthProvider.endpoints.revocation).pathname : '/oauth/revoke'
const oauthIntrospectionPath = oauthProvider ? new URL(oauthProvider.endpoints.introspection).pathname : '/oauth/introspect'
const oauthMetadataPath = oauthProvider
  ? oauthAuthorizationServerMetadataPath(oauthProvider.issuer)
  : '/.well-known/oauth-authorization-server'
const openidMetadataPath = oauthProvider
  ? openidConfigurationMetadataPath(oauthProvider.issuer)
  : '/.well-known/openid-configuration'
const jwksPath = '/.well-known/jwks.json'

// Rate limits on token-issuance + password-reset endpoints
// (stacksjs/stacks#1921). `Auth.attempt()` already has a per-email
// lockout but it doesn't stop credential-stuffing across many emails
// from one IP, and the token endpoints have no upstream brake at all
// — a leaked refresh token could be hammered for unlimited access
// tokens until the row TTL. Userland that overrides any of these in
// `routes/api.ts` (user routes win) gets to pick its own limits.
route.post('/login', 'Actions/Auth/LoginAction').rateLimit(5, 'minute')
// Registration is the one route here an anonymous visitor writes through, so
// it carries the honeypot (a no-op for clients that send neither field) and,
// inside the action, hourly limits per address and per email on top of this
// burst limit.
route.post('/register', 'Actions/Auth/RegisterAction').middleware('honeypot').rateLimit(3, 'minute')

// The setup link carries its own one-time operator credential. Both calls
// keep browser CSRF protection, and only completion consumes the link.
// Only mounted when the dashboard feature is enabled.
if (isFeatureEnabled('dashboard')) {
  route.post('/api/dashboard/setup/validate', 'Actions/Auth/ValidateDashboardSetupAction').rateLimit(10, 'minute')
  route.post('/api/dashboard/setup', 'Actions/Auth/CompleteDashboardSetupAction').rateLimit(5, 'minute')
}

// Email verification (stacksjs/stacks#3577). The link `sendVerificationEmail()`
// mails is `config.auth.emailVerification.url`, `/verify-email/{id}/{token}`
// by default, and nothing served it: every verification link was a 404. The
// token in the path is the credential, single-use and expiring. Resending
// needs the signed-in user and is limited, since each one sends a mail.
route.get('/verify-email/{id}/{token}', 'Actions/Auth/VerifyEmailAction').name('email.verify').rateLimit(10, 'minute')
route.post('/email/verification-notification', 'Actions/Auth/ResendVerificationAction').name('email.resend').middleware('auth').rateLimit(3, 'minute')
// OAuth authorization-server token exchange. The action remains a 404 unless
// config.auth.oauthProvider.enabled is explicitly true. PKCE or HTTP Basic is
// the endpoint's credential boundary, so the action opts out of browser CSRF.
route.post(oauthTokenPath, 'Actions/Auth/OAuthTokenAction').rateLimit(30, 'minute')
route.post(oauthRevocationPath, 'Actions/Auth/OAuthRevocationAction').rateLimit(30, 'minute')
route.post(oauthIntrospectionPath, 'Actions/Auth/OAuthIntrospectionAction').rateLimit(30, 'minute')
route.get(oauthAuthorizationPath, 'Actions/Auth/OAuthAuthorizationAction').rateLimit(60, 'minute')
route.post(oauthAuthorizationPath, 'Actions/Auth/OAuthConsentAction').middleware('auth').rateLimit(30, 'minute')
route.get(oauthMetadataPath, 'Actions/Auth/OAuthMetadataAction')
// Discovery documents answer 404 while the provider is off, so StatusHQ only
// checks them when it is on, and then they must be served.
const discoveryMonitor = oauthProvider ? { expect: ['2xx'] as const } : false
route.get(openidMetadataPath, 'Actions/Auth/OpenIdConfigurationAction').monitor(discoveryMonitor)
route.get(jwksPath, 'Actions/Auth/JwksAction').monitor(discoveryMonitor)

if (oauthProvider?.dynamicRegistration) {
  route.post(new URL(oauthProvider.dynamicRegistration.endpoint).pathname, async (request) => {
    try { return await handleDynamicOAuthRegistration(oauthProvider, await readJsonBody(request, 16_384)) }
    catch (error) {
      if (!(error instanceof RequestBodyError)) throw error

      return Response.json({ error: 'invalid_client_metadata' }, { status: error.status, headers: { 'Cache-Control': 'no-store' } })
    }
  }).parseBody(false).skipCsrf().rateLimit(10, 'minute')
}

// Magic links (config.auth.magicLink.enabled gates both, 404 when off).
// The send endpoint answers a uniform 202 either way (anti-enumeration
// lives in sendMagicLink); the consume endpoint is a POST because email
// scanners prefetch GETs and would burn single-use tokens - the GET page
// at /auth/magic/{token} is an interstitial that posts here.
route.post('/auth/magic-link', 'Actions/Auth/MagicLinkSendAction').rateLimit(3, 'minute')
route.post('/auth/magic-link/consume', 'Actions/Auth/MagicLinkConsumeAction').rateLimit(10, 'minute')
// Passkey ENROLLMENT (attaching a new credential to an account) must be
// auth-gated — it's not a login flow, it's a logged-in user adding a
// second factor to their own account. Previously unauthenticated and
// keyed off a client-supplied `email` field: anyone who knew a victim's
// email could register a passkey against that account and log in as
// them, no password required. GenerateRegistrationAction/
// VerifyRegistrationAction now derive identity from request.user().
//
// `auth:enrolling` is the same `auth` middleware, minus one check: an account
// that must have a second factor and has none (`auth.mfa.required`,
// stacksjs/stacks#3601) is refused everywhere else, and reaches these. They
// are what such an account needs: enrolling a factor, who it is, signing out.
route.get('/generate-registration-options', 'Actions/Auth/GenerateRegistrationAction').middleware('auth:enrolling').rateLimit(10, 'minute')
route.post('/verify-registration', 'Actions/Auth/VerifyRegistrationAction').middleware('auth:enrolling').rateLimit(5, 'minute')
// Passkey AUTHENTICATION (logging in) is correctly unauthenticated —
// the caller doesn't have a session yet, that's the point. A monitor probe
// sends no email, which the action refuses with 422: that is the route alive.
route.get('/generate-authentication-options', 'Actions/Auth/GenerateAuthenticationAction').rateLimit(10, 'minute').monitor({ expect: [422] })
route.post('/verify-authentication', 'Actions/Auth/VerifyAuthenticationAction').rateLimit(10, 'minute')

// TOTP 2FA. Setup/enable/disable act on the caller's own authenticated
// account (auth-gated, same identity rule as passkey enrollment above).
// verify-two-factor-login is the second step of LoginAction's flow and
// is correctly unauthenticated — the caller only has a short-lived
// challenge token at that point, not a session yet.
route.post('/generate-two-factor-secret', 'Actions/Auth/GenerateTwoFactorSecretAction').middleware('auth:enrolling').rateLimit(10, 'minute')
route.post('/enable-two-factor', 'Actions/Auth/EnableTwoFactorAction').middleware('auth:enrolling').rateLimit(10, 'minute')
route.post('/disable-two-factor', 'Actions/Auth/DisableTwoFactorAction').middleware('auth').rateLimit(10, 'minute')
route.post('/verify-two-factor-login', 'Actions/Auth/VerifyTwoFactorLoginAction').rateLimit(10, 'minute')
// Status for a settings page, and new recovery codes behind a fresh factor.
route.get('/two-factor', 'Actions/Auth/TwoFactorStatusAction').middleware('auth:enrolling')
route.post('/two-factor/recovery-codes', 'Actions/Auth/RegenerateTwoFactorRecoveryCodesAction').middleware('auth').rateLimit(5, 'minute')

route.group({ prefix: '/auth' }, () => {
  route.post('/refresh', 'Actions/Auth/RefreshTokenAction').rateLimit(10, 'minute')
  route.get('/oauth/clients', 'Actions/Auth/OAuthClientsAction').middleware('auth')
  route.post('/oauth/clients', 'Actions/Auth/OAuthClientStoreAction').middleware('auth').rateLimit(10, 'minute')
  route.patch('/oauth/clients/{id}', 'Actions/Auth/OAuthClientUpdateAction').middleware('auth').rateLimit(20, 'minute')
  route.post('/oauth/clients/{id}/disable', 'Actions/Auth/OAuthClientDisableAction').middleware('auth').rateLimit(10, 'minute')
  route.post('/oauth/clients/{id}/rotate-secret', 'Actions/Auth/OAuthClientSecretRotateAction').middleware('auth').rateLimit(5, 'minute')
  route.get('/oauth/connections', 'Actions/Auth/OAuthConnectionsAction').middleware('auth')
  route.post('/oauth/connections/{id}/disconnect', 'Actions/Auth/OAuthDisconnectAction').middleware('auth').rateLimit(10, 'minute')
  route.get('/tokens', 'Actions/Auth/ListTokensAction').middleware('auth')
  route.post('/token', 'Actions/Auth/CreateTokenAction').middleware('auth').rateLimit(10, 'minute')
  route.delete('/tokens/{id}', 'Actions/Auth/RevokeTokenAction').middleware('auth')
  route.get('/abilities', 'Actions/Auth/TestAbilitiesAction').middleware('auth')
})

// Who is signed in, and signing out: reachable by an account that still has
// to enroll a second factor or to choose a new password, so that page can say
// who it is for and offer a way out (stacksjs/stacks#3601).
// `auth:changing-password` lets both through.
route.get('/me', 'Actions/Auth/AuthUserAction').middleware('auth:changing-password')
// Changing the password: the way out for an account that must.
route.put('/me/password', 'Actions/Account/UpdatePasswordAction').middleware('auth:changing-password').rateLimit(5, 'minute')
// Signing out revokes tokens and writes a row per session, so it is limited
// like every other auth route; no person signs out thirty times a minute.
route.post('/logout', 'Actions/Auth/LogoutAction').middleware('auth:changing-password').rateLimit(30, 'minute')
// Sign out everywhere: revoke every access/refresh token AND destroy
// every session for the authenticated user (stacksjs/stacks#1957).
route.post('/logout-all', 'Actions/Auth/LogoutAllAction').middleware('auth:changing-password').rateLimit(10, 'minute')

route.group({ middleware: 'auth' }, () => {
  route.get('/referrals', 'Actions/Auth/ReferralSummaryAction').rateLimit(60, 'minute')
  route.post('/referrals/code', 'Actions/Auth/CreateReferralCodeAction').rateLimit(10, 'minute')
  // The caller's own personal data as a JSON download (GDPR access and
  // portability, stacksjs/stacks#365). Reads every table the user touches,
  // so it is held to a few an hour; each one is recorded in gdpr_requests.
  // `throttle` rather than `.rateLimit()`: it runs after `auth`, so the hour's
  // three are each person's own, not shared by everyone behind one address or
  // spent by signed-out requests, a StatusHQ route check's included.
  route.get('/me/data-export', 'Actions/Auth/DataExportAction').middleware('throttle:3,1h')
  route.delete('/api/me', 'Actions/Auth/DeleteAccountAction').rateLimit(5, 'minute')

  // Account settings: the signed-in person's own name, password, email
  // address, sessions and connected provider accounts. A scoped token is
  // refused by each action; changes are filed in the activity feed.
  route.patch('/me', 'Actions/Account/UpdateProfileAction').rateLimit(20, 'minute')
  route.post('/me/email', 'Actions/Account/RequestEmailChangeAction').rateLimit(3, 'minute')
  route.get('/me/sessions', 'Actions/Account/ListSessionsAction').rateLimit(60, 'minute')
  route.delete('/me/sessions/{id}', 'Actions/Account/RevokeSessionAction').rateLimit(30, 'minute')
  route.get('/me/social-accounts', 'Actions/Account/ListSocialAccountsAction').rateLimit(60, 'minute')
  route.delete('/me/social-accounts/{id}', 'Actions/Account/UnlinkSocialAccountAction').rateLimit(10, 'minute')
  // The signed-in person's teams, their role in each and which is current:
  // the team switcher's list. Switching is POST /api/teams/{id}/switch.
  route.get('/me/teams', 'Actions/Teams/ListTeamsAction').rateLimit(60, 'minute')
})

// The link sent to a new email address (POST /me/email). Opened in a mail
// client's browser, which may not be signed in: the token names the account.
route.get('/email/change/{token}', 'Actions/Account/ConfirmEmailChangeAction').name('email.change').rateLimit(10, 'minute')

// Password Reset. `/forgot` triggers a mailer hop so it's the most
// abuse-prone — keep that tighter than the verification endpoints.
route.group({ prefix: '/password' }, () => {
  route.post('/forgot', 'Actions/Password/SendPasswordResetEmailAction').rateLimit(3, 'minute')
  route.post('/reset', 'Actions/Password/PasswordResetAction').rateLimit(5, 'minute')
  route.post('/verify-token', 'Actions/Password/VerifyResetTokenAction').rateLimit(10, 'minute')
})

// Where `password.confirm` sends a signed-in person to type their password again.
route.post('/confirm-password', 'Actions/Password/ConfirmPasswordAction').middleware('auth').rateLimit(5, 'minute')

// Discoverable passkeys: canonical JSON ceremonies, independent concurrent browser attempts.
// Public flows carry a one-use ceremony capability; enrollment and removal also require auth/CSRF.
route.post('/auth/passkeys/authentication/options', 'Actions/Auth/PasskeyAuthenticationOptionsAction').skipCsrf().rateLimit(10, 'minute')
route.post('/auth/passkeys/authentication', 'Actions/Auth/PasskeyAuthenticationAction').skipCsrf().rateLimit(10, 'minute')
route.post('/auth/passkeys/registration/options', 'Actions/Auth/PasskeyRegistrationOptionsAction').middleware('auth:enrolling').rateLimit(5, 'minute')
route.post('/auth/passkeys/registration', 'Actions/Auth/PasskeyRegistrationAction').middleware('auth:enrolling').rateLimit(5, 'minute')
route.post('/auth/passkeys/confirmation/options', 'Actions/Auth/PasskeyConfirmationOptionsAction').middleware('auth').rateLimit(10, 'minute')
route.get('/auth/passkeys', 'Actions/Auth/PasskeyIndexAction').middleware('auth')
route.patch('/auth/passkeys/{id}', 'Actions/Auth/PasskeyUpdateAction').middleware('auth').rateLimit(20, 'minute')
route.delete('/auth/passkeys/{id}', 'Actions/Auth/PasskeyDestroyAction').middleware('auth').rateLimit(10, 'minute')

// Impersonation (support-view) status and termination endpoints for `<ImpersonationBanner />`.
// Reachable while the account being viewed has a second factor to enroll, or
// support could not stop viewing it.
route.get('/api/auth/impersonation/status', 'Actions/Auth/ImpersonationStatusAction').middleware('auth:changing-password')
route.post('/api/auth/impersonation/stop', 'Actions/Auth/StopImpersonationAction').middleware('auth:changing-password').rateLimit(10, 'minute')
