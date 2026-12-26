---
title: Authentication
description: "Stacks provides token authentication, passkeys, two-factor authentication, authorization gates, policies, role-based access control, email verification, and password resets through @stacksjs/auth."
---
# Authentication

Stacks provides token authentication, passkeys, two-factor authentication, authorization gates, policies, role-based access control, email verification, and password resets through `@stacksjs/auth`.

## Configure authentication

The defaults live in `config/auth.ts`. Access tokens use the database-backed
`users` provider and expire after one hour unless you change `tokenExpiry`.
Refresh tokens default to 30 days and rotate when exchanged.

```ts
export default {
  default: 'api',
  guards: { api: { driver: 'token', provider: 'users' } },
  providers: { users: { driver: 'database', table: 'users' } },
  username: 'email',
  password: 'password',
  tokenExpiry: 60 * 60 * 1000,
  refreshTokenExpiry: 30 * 24 * 60 * 60 * 1000,
  browserSession: {
    baselineLifetime: 60 * 60 * 1000,
    rememberedLifetime: 60 * 60 * 1000,
    withRefreshToken: true,
  },
  defaultAbilities: ['*'],
}
```

Keep hashing settings in `config/hashing.ts` and firewall settings in `config/security.ts`.

## Log in and inspect the current user

```ts
import { Auth } from '@stacksjs/auth'

const result = await Auth.login({
  email: 'ada@example.com',
  password: 'correct-horse-battery-staple',
})

if (!result)
  throw new Error('Invalid credentials')

const user = await Auth.user()
const isAuthenticated = await Auth.check()
```

The built-in API routes include `POST /login`, `POST /register`, `POST /auth/refresh`, `GET /auth/tokens`, `GET /me`, and `POST /logout`.

## Expose delegated OAuth access

Stacks can act as an opt-in OAuth authorization server for integrations that
need user-approved API access. It is disabled unless `oauthProvider.enabled`
is `true`, and an enabled provider requires an explicit issuer, scope policy,
and resource policy:

```ts
export default {
  oauthProvider: {
    enabled: true,
    issuer: env.APP_URL,
    scopes: {
      'issues:read': {
        description: 'Read issues',
        resources: ['bughq'],
      },
      'issues:write': {
        description: 'Write issues',
        resources: ['bughq'],
      },
    },
    resources: {
      bughq: { audience: 'https://api.example.com/issues' },
    },
    // Keep machine grants and resource-server introspection opt-in too.
    clientCredentials: false,
    introspection: false,
    // Recheck account status before code exchange, refresh, and introspection.
    subjectEligibility: async subject => subject.type === 'users'
      ? await accountIsAllowed(subject.id)
      : true,
  },
}
```

The initial profile is authorization code with S256 PKCE and rotating refresh
tokens. Implicit and resource-owner-password grants are not accepted. The
issuer must be canonical and HTTPS outside loopback development. Redirect URIs
are exact matches, web redirects require HTTPS, and native loopback HTTP is
the only development exception.

The default route bundle provides:

| Endpoint | Purpose |
| --- | --- |
| `GET /oauth/authorize` | Validate the client request, then show login or consent |
| `POST /oauth/authorize` | Approve or deny consent with CSRF protection |
| `POST /oauth/token` | Exchange a code or rotate a refresh token |
| `POST /oauth/revoke` | Revoke a token owned by the calling client |
| `POST /oauth/introspect` | Return bounded token status to an authorized resource server |
| `GET /.well-known/oauth-authorization-server` | Publish RFC 8414 discovery metadata |
| `GET /auth/oauth/clients` | List the signed-in user's clients |
| `POST /auth/oauth/clients` | Register a public or confidential client |
| `PATCH /auth/oauth/clients/{id}` | Edit an owned client policy |
| `POST /auth/oauth/clients/{id}/rotate-secret` | Rotate a confidential secret |
| `POST /auth/oauth/clients/{id}/disable` | Disable a client and revoke its credentials |
| `GET /auth/oauth/connections` | List connected applications |
| `POST /auth/oauth/connections/{id}/disconnect` | Revoke a connected application |

The browser flow is: generate a verifier and state, send the public client's
exact redirect URI and S256 challenge to `/oauth/authorize`, verify `state` on
the callback, and exchange the one-time code at `/oauth/token`. A confidential
client authenticates with HTTP Basic. A public client proves possession of the
verifier instead. Request only the scopes and resources the integration needs.

Access and refresh tokens, authorization codes, browser request handles, and
confidential secrets are stored as hashes. Plaintext confidential secrets are
returned only at registration or rotation. Token responses use `no-store` and
`no-cache` headers. Client disablement, disconnect, password reset, and logout-all
revoke the associated delegated credentials according to their owner and grant
boundaries. Resource servers may opt into protected `POST /oauth/introspect`
when they need authoritative status for opaque tokens.

### Client integration sketches

A public client keeps its verifier and state in its own browser session, then
opens the authorization endpoint with the exact registered callback:

```ts
const authorize = new URL('https://id.example.com/oauth/authorize')
authorize.search = new URLSearchParams({
  response_type: 'code',
  client_id: 'PUBLIC_CLIENT_ID',
  redirect_uri: 'https://app.example/callback',
  scope: 'issues:read',
  resource: 'https://api.example.com/issues',
  state,
  code_challenge: challenge,
  code_challenge_method: 'S256',
}).toString()
window.location.assign(authorize)
```

After verifying `state` on the callback, exchange the one-time code without a
client secret:

```ts
const tokenResponse = await fetch('https://id.example.com/oauth/token', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: 'PUBLIC_CLIENT_ID',
    code,
    redirect_uri: 'https://app.example/callback',
    code_verifier: verifier,
  }),
})
```

A confidential service client uses HTTP Basic authentication and never puts
its secret in browser code:

```bash
curl --user 'CLIENT_ID:CLIENT_SECRET' \\
  --data grant_type=client_credentials \\
  --data scope=issues:read \\
  https://id.example.com/oauth/token
```

Only enable `clientCredentials` for clients that need machine access. A
resource server can authenticate its own confidential client at
`/oauth/introspect` to check an opaque access or refresh token without
receiving the token's secret claims from an untrusted caller.

Use `subjectEligibility` when an application has account states that the
framework cannot infer from the existence of a row, such as disabled or
suspended users. The callback receives the subject, client, grant, and
workspace binding. Returning `false` rejects authorization-code and refresh
exchanges, refuses a consent approval, revokes the affected grant when a
refresh arrives, and makes introspection return `{ active: false }`. Service
subjects must be handled explicitly by the application callback.

Client credentials are a separate opt-in for confidential service clients. Set
`clientCredentials: true`, register a confidential client with the
`client_credentials` grant, and authenticate with its rotated secret. These
tokens have no refresh token and do not represent a logged-in end user. OpenID
Connect, implicit grants, dynamic registration, and device authorization are
not part of this profile.

## Configure browser sessions

`browserSession` controls credentials issued by the default `/login`,
`/register`, and `/verify-two-factor-login` actions. Dedicated personal access
token and OAuth issuance keep using their existing token settings. Every
lifetime in this block is an absolute duration in milliseconds. Two separate
limits sit on top: `idleTimeout` ends a session that goes unused for that long,
and `sessionLifetime` ends it that long after sign-in, which caps both tiers
below. A compliance profile sets them to 15 minutes and 12 hours when they are
unset. See [Automatic logoff](/security/authentication#automatic-logoff).

This example gives ordinary browser sessions seven days, remembered sessions
30 days, and does not mint a refresh credential the browser will never use:

```ts
const day = 24 * 60 * 60 * 1000

export default {
  browserSession: {
    baselineLifetime: 7 * day,
    rememberedLifetime: 30 * day,
    withRefreshToken: false,
    logoutRedirect: '/login?logged_out=1',
  },
}
```

The default login form sends its checkbox as `remember`. Registration uses the
baseline tier unless a custom client submits `remember`. When two-factor
authentication is enabled, `/login` returns a single-use challenge instead of
a session. The selected tier is stored with that challenge and applied only
after `POST /verify-two-factor-login` succeeds. Failed, expired, and replayed
challenges do not issue a cookie or token.

The framework serializes the issued access token into an HttpOnly cookie whose
Max-Age matches the token's actual lifetime. Server-rendered requests therefore
authenticate after login, registration, or completed two-factor verification
without copying the token into JavaScript storage. Cookie-authenticated writes
still require the normal CSRF token. SameSite is an additional browser defense,
not a replacement for CSRF validation.

`POST /logout` revokes every credential the request carried, its remember-me
token included, before clearing the cookies. Other devices stay signed in;
`POST /auth/logout-all` and `Auth.logoutOtherDevices()` sign those out. JSON
clients keep receiving JSON. An HTML form receives the configured local
`logoutRedirect`; external and protocol-relative destinations are rejected.
Configure `config.auth.cookie` to set the cookie name, path, domain, SameSite,
or an explicit Secure override. Issuance and logout use the same configured
identity attributes, so clearing removes the cookie the browser received.
Without overrides it uses Path `/`, SameSite `Lax`, an app-URL-derived Secure
flag, and unconditional HttpOnly. Framework browser sessions always override a
configured `maxAge` with the lifetime of the token that was actually issued.

Browser sign-in uses this cookie by default. Replace reads of
`localStorage.getItem('token')` with `useAuth().authFetch()` for requests and
`useAuth().fetchAuthUser()` for identity. The browser client removes the old
`token`, `refresh_token`, and `auth_token` keys from Web Storage. It tells other
tabs about sign-out with a notification that carries no credentials.

`getToken()` is empty for cookie-backed sign-in. An application that needs an
explicit bearer credential can hand `useAuth()` a custom token pack through
`completeSocialLogin(pack)`, or configure `AUTH_BEARER: true` for a custom
same-origin sign-in API that does not issue cookies. The bearer credential
stays in memory, as does the credential for a configured cross-origin API.
Browser token pairs can still refresh while the page holds the refresh token.
After a full reload only the cookie remains. It authenticates the new page
until the server's session lifetime ends, when the browser asks the person to
sign in again. The JSON response contract for non-browser API clients is
unchanged.

On the client, `useAuth()` from `@stacksjs/browser` ends a session only when the
server answers 401. If `/api/me` fails because of the network, a 5xx, or a 403,
the token and user are kept. A 403 means the user is known but not allowed, so
show a forbidden state instead of sending them back to log in. Concurrent
`fetchAuthUser()` calls share one request. If `/api/me` returns the same user,
the `user` object is not replaced. A 401 on another same-origin `authFetch`
request that the refresh token cannot fix triggers one `/api/me` check. When
many requests fail together, that means one sign-out, one `onSessionExpired`
callback, and one `authGuard` redirect to `/login`, not one per request.

```ts
const { onSessionExpired } = useAuth()
onSessionExpired(({ reason }) => toast(`Signed out (${reason})`))
```

The server keeps sessions through a database failure too: a page behind the
`auth` page middleware answers 503 and an API request 500, never a 401. See
[When the database fails](/security/authentication#when-the-database-fails).

When the server's automatic logoff ended the session, the event also carries
`ended`, `'idle'` or `'lifetime'`, and the server's `message` for the person.
`authGuard` then sends the browser to `/login?signed_out=idle` or
`/login?signed_out=lifetime`, and the default sign-in page says why:

```ts
onSessionExpired(({ ended, message }) => {
  if (ended && message)
    toast(message)
})
```

After upgrading an app that copied the default login, registration, two-factor,
logout actions, or cookie serializer, remove only those framework-equivalent
overrides. The API server warns at boot when an `app/` file shadows a framework
security default, and `buddy doctor` lists them. Keep application hooks such as onboarding, team creation, mailing
list subscriptions, and notifications in app events or app-owned actions.

## The pages that come with it

Every app serves a working set of auth pages by default, so nothing has to be
built before someone can sign in:

| Page | What it does |
| --- | --- |
| `/login` | Sign in, plus buttons for whichever social providers `config/services.ts` has credentials for |
| `/register` | Create an account, with the same social buttons |
| `/forgot-password` | Request a reset link |
| `/password/reset/{token}` | Where that emailed link lands. Change the address with `config.auth.passwordReset.url` |
| `/confirm-password` | Asks a signed-in person for their password again, then returns to the page that needed it. See [asking for the password again](#ask-for-the-password-again) |
| `/auth/magic/{token}` | Where a magic link lands. It posts the token rather than consuming it on GET, because mail scanners prefetch links |

`GET /login` renders the page while `POST /login` reaches the API, because the
views server forwards every mutating verb to the router.

On the deployed dashboard, signed-out visitors can request a password reset
and open `/password/reset/{token}`. Reset emails use the application URL by
default. To send visitors to a dashboard on a separate host, set an absolute
`config.auth.passwordReset.url` such as
`https://admin.example.com/password/reset/{token}?email={email}`.

Set `selfRegistration: true` in `config/dashboard.ts` to show the dashboard's
sign-up link and accept registration through the dashboard. This setting is
off by default. Dashboard access still follows the configured role policy.

### Create the first dashboard administrator

On the deployed server, run the database migrations and then create a setup
link. Supply the dashboard origin if it uses a different host.

```bash
buddy migrate
buddy admin:setup --url https://admin.example.com
```

Open the link within one hour. Issuing a new link replaces the old one. Stacks
prints the link to the terminal and stores only a hash of its token. The setup
form creates the account, grants the configured `auth.adminRole`, and starts
a session. Accounts that require a second factor complete enrollment before
continuing to the dashboard.

If the person already has an account, grant the role directly with
`buddy admin:setup --email operator@example.com`. Setup is unavailable
once an administrator exists. Use the normal role management workflow after
that. For a customized dashboard, the configured admin role must match its
access policy.


Each page is a thin view over a component in
`resources/components/Dashboard/Auth/`. Override any of them by creating the
same path under your own `resources/views/` - yours wins. To replace only the
markup, keep the container and pass your own component, or use the `social`
slot on the sign-in and sign-up cards to change what sits under the form.

## Protect a route

Register middleware by name instead of implementing authentication again:

```ts
route.get('/account', 'Actions/AccountAction').middleware('auth')
```

The available aliases include `auth`, `guest`, `abilities`, `role`, `permission`, `verified`, and `throttle`.

## Ask for the password again

Put `password.confirm` after `auth` on a route that should need more than an
open session, such as billing or API keys:

```ts
route.get('/settings/keys', 'Actions/KeysAction').middleware('auth').middleware('password.confirm')
```

A browser is sent to `/confirm-password` and back to the page it asked for. An
API client gets `423`, sends `POST /confirm-password` `{ password }`, and
repeats its request. The confirmation lasts three hours
(`auth.passwordConfirmTimeout`, in seconds; `password.confirm:600` sets it for
one route) and covers only the session or token that made it, so confirming on
one device does not open the page on another.

Confirmations are kept in the application's cache, so every process sees them,
unless the cache driver is `memory`, when each process keeps its own. Pass
another store to `setPasswordConfirmationStore()` to keep them elsewhere.

## Verify email addresses

The framework mounts the verification routes in `routes/auth.ts`:

- `GET /verify-email/{id}/{token}` is the link the verification email carries.
  A browser is redirected (303) to `auth.emailVerification.redirectTo`
  (default `/`) with `?verified=1`, or `?verified=0&reason=invalid`; an API
  caller asking for JSON gets a JSON answer.
- `POST /email/verification-notification` sends a fresh link to the signed-in
  user. It needs `auth` and is rate limited.

Send the link at sign-up with `sendOnRegister`, and gate routes on a verified
address with the `verified` middleware:

```ts
// config/auth.ts
export default {
  emailVerification: {
    sendOnRegister: true,
    redirectTo: '/welcome',
  },
}
```

A failed send is logged and does not fail the registration; the user can ask
for another link.

## Ask for agreement to your terms

Set `registration.terms` and sign-up asks for it: the register form shows a
checkbox linking your terms (and privacy policy), and `RegisterAction` refuses
a sign-up that did not tick it with a 422, whatever client sent it. A form
opened before you raised `version` is refused too, so nobody agrees to terms
they were not shown.

```ts
// config/auth.ts
export default {
  registration: {
    terms: {
      url: '/legal/terms',
      privacyUrl: '/legal/privacy',
      version: '2026-12-01',
    },
  },
}
```

`user:registered` then carries `termsVersion` and `termsAcceptedAt`, for a
listener that records what was agreed to:

```ts
// app/Listeners/RecordTermsAcceptance.ts
import { defineListener } from '@stacksjs/events'

export default defineListener({
  listensTo: 'user:registered',
  async handle({ id, termsVersion, termsAcceptedAt }) {
    if (id && termsVersion)
      await recordAcceptance(Number(id), termsVersion, termsAcceptedAt)
  },
})
```

Without `terms` the checkbox links the dashboard's own `/terms` and `/privacy`
pages and the server checks nothing. Sign-ups through a social provider
do not pass through the form, so an app that must hold every account to its
terms also asks for them after sign-in.

## Authorize an action

Define application abilities in `app/Gates.ts`:

```ts
import { Gate } from '@stacksjs/auth'

Gate.define('edit-settings', user => Boolean(user))
```

Then inspect or enforce the result:

```ts
const allowed = await Gate.can('edit-settings', user)
await Gate.authorize('edit-settings', user)
```

Use policies when authorization belongs to a model. Use `Rbac` when access is driven by persistent roles and permissions.

Gate registrations, policies and before/after callbacks are shared across native
module copies in the same process, including independently bundled Actions.
`Gate.flush()` clears registrations across those copies. Request identity and
permission decisions remain with each caller. A native `AuthorizationResponse`
can cross bundles; arbitrary objects and accessor fields are rejected. This
sharing does not extend to other processes or Workers.

## Teams

Users belong to teams through `TeamMember` (a role and a status per membership) and join through `TeamInvitation`. A team's own owners and admins manage its people, and every member can accept, leave and (as owner) transfer, through these API routes:

| Route | What it does |
|---|---|
| `GET /api/teams/{id}/people` | The team's members and pending invitations. Managers only |
| `POST /api/teams/{id}/invitations` `{ email, role }` | Invite someone by email, within the seat limit. Managers only |
| `POST /api/teams/{id}/invitations/{invitationId}/resend` | Send a pending invitation again. Managers only |
| `DELETE /api/teams/{id}/invitations/{invitationId}` | Revoke a pending invitation. Managers only |
| `PATCH /api/teams/{id}/members/{memberId}` `{ role?, status? }` | Change a member's role or suspend them. Managers only; never the owner |
| `DELETE /api/teams/{id}/members/{memberId}` | Remove a member. Managers only; never the owner |
| `POST /api/team-invitations/{token}/accept` | Join with an invitation sent to the signed-in user's email |
| `POST /api/teams/{id}/leave` | Leave a team. The last owner cannot leave (409) |
| `POST /api/teams/{id}/transfer-ownership` | Make another active member the owner. Needs the owner's re-authentication |
| `GET /api/me/teams` | The signed-in user's teams, their role in each, and which is current (the switcher's list) |
| `POST /api/teams/{id}/switch` | Make a team current for this browser |
| `PATCH /api/teams/{id}` `{ name }` | Rename the team. Managers only |
| `DELETE /api/teams/{id}` `{ name, password }` | Delete the team for good. Owner only, who types its name and confirms their password |

Deleting a team removes its invitations, memberships and row together, files `team.deleted`, dispatches the `team:deleted` event with the team's row, and clears the switcher's cookie. Before any of that, `teams.beforeDelete(teamId)` in `config/auth.ts` runs, so the application can revoke what it keeps for the team or refuse. An `HttpError` it throws becomes the response:

```ts
import { HttpError } from '@stacksjs/error-handling'

teams: {
  beforeDelete: async (teamId) => {
    if (await hasActiveSubscription(teamId))
      throw new HttpError(409, 'Cancel the subscription before deleting the team.')
    await revokeApiKeys(teamId)
  },
},
```

The managers are `teams.managers` in `config/auth.ts`, `['owner', 'admin']` by default; `owner` always manages. Someone outside the team gets 404 and a member whose role does not manage it gets 403. Nobody grants or takes `owner` through these routes: that is a transfer. The `TeamMember`, `TeamInvitation` and `Team` model APIs (`/api/team-members`, `/api/team-invitations`, `GET /api/teams`) are read-only, because their row scoping knows which team a caller is in but not what their role allows. The dashboard's team pages, for the app's own administrators, use the same actions under `/api/dashboard/teams/...`.

### Roles

Declare the roles in `config/auth.ts`, highest priority first. `owner` is always a role and always first:

```ts
export default {
  teams: {
    roles: ['owner', 'admin', 'developer', 'billing', 'viewer'],
  },
} satisfies AuthConfig
```

The list drives `TeamMember` and `TeamInvitation` validation, the role options in the dashboard, which team is current for someone in several (`selectActiveTeam`), and `team:<role>` route middleware. The default is `owner`, `admin`, `member`, `viewer`.

The role columns are enums in the database, so after changing the list run `buddy generate:migrations` and `buddy migrate`. On Postgres the new values are added to the column's type; on SQLite the table is rebuilt with the wider `CHECK`.

### Read-only roles

By default every member of a team may write through routes behind the `team` middleware, whatever their role is called. List the roles that may only look in `config/auth.ts`:

```ts
teams: {
  readOnly: ['viewer'],
},
```

A member with one of those roles gets 403 for anything but `GET`, `HEAD` and `OPTIONS`, on your own routes and on generated model APIs that declare the `team` middleware. A route that names the role lets it in, so `.middleware('team:member,viewer')` is how a viewer may still post a comment. `owner` is never read-only.

`isReadOnlyTeamRole(role)` from `@stacksjs/auth` answers the same question for a page deciding whether to show an edit button.

### Transferring ownership

Only the owner can transfer, and only to an active member. The two swap roles in one transaction and the outgoing owner stays on as `admin`. The request must re-authenticate, with either the password:

```json
{ "user_id": 42, "password": "..." }
```

or, when passkeys are enabled, a passkey. Fetch options from `POST /auth/passkeys/confirmation/options`, run them through `navigator.credentials.get()`, and send both back:

```json
{ "user_id": 42, "ceremony": "<from the options>", "credential": { "...": "the assertion" } }
```

The confirmation ceremony is tied to the signed-in user, works once, expires after five minutes, and is separate from sign-in, so a login challenge cannot stand in for it. A request that carries a passkey assertion is never checked against the password, even if it includes one. Use `beginPasskeyConfirmation(userId, party)` and `finishPasskeyConfirmation(userId, ceremony, credential, party)` from `@stacksjs/auth` to protect your own sensitive actions the same way.

### Seat limits

`teams.seatLimit(teamId)` returns how many seats a team has, or `null` for no limit. It is typically read from the team's plan:

```ts
teams: {
  seatLimit: async teamId => (await planFor(teamId)).seats,
},
```

It is checked when someone is invited and again when the invitation is accepted. Active members and pending, unexpired invitations each take a seat, and a full team answers 402 with the current usage. `teamSeatUsage(teamId)` and `assertTeamSeatAvailable(teamId)` expose the same count.

### The activity feed

Each change to a team's people is filed in the `activities` feed with the team's `team_id` (see [Activity Feed](../basics/models.md#activity-feed)):

| Type | When |
|---|---|
| `team.member_invited` | Someone is invited (with the email and role) |
| `team.invitation_revoked` | A pending invitation is revoked |
| `team.member_joined` | An invitation is accepted |
| `team.member_updated` | A role or status changes, with `changes` |
| `team.member_removed` | A manager removes a member |
| `team.member_left` | A member leaves |
| `team.ownership_transferred` | The owner hands the team over |
| `team.renamed` | A manager renames the team, with `changes` |
| `team.deleted` | The owner deletes the team (with its name) |

The account's own changes are filed without a team, in the person's own feed: `account.two_factor_enabled`, `account.two_factor_disabled`, `account.passkey_added`, `account.passkey_removed`, `account.oauth_app_disconnected`, `account.profile_updated`, `account.password_changed`, `account.email_change_requested`, `account.email_changed`, `account.session_revoked`, `account.social_linked` and `account.social_unlinked`. Refusals file nothing, and no row carries a token, its hash or a password.

## Account settings

A signed-in person manages their own account through these routes. Each refuses a scoped API token, so only a full sign-in (a browser session or an unscoped token) can change the account.

| Route | What it does |
|---|---|
| `PATCH /api/me` `{ name }` | Change the display name, under the registration rules |
| `PUT /api/me/password` `{ current_password, password, password_confirmation }` | Change the password. Every other session and token is signed out; this one stays. The person is emailed, and `user:password-changed` is dispatched. A new password the [password policy](/security/authentication#password-policy) refuses answers 422 with the policy's message |
| `POST /api/me/email` `{ email, password }` | Send a confirmation link to a new address (202). Nothing changes until it is followed |
| `GET /email/change/{token}` | The link itself. Applies the change, marks the new address verified, and tells the old address |
| `GET /api/me/sessions` | Signed-in browsers, with this one marked `current` |
| `DELETE /api/me/sessions/{id}` | Sign another browser out. Not this one (422) |
| `GET /api/me/social-accounts` | Connected provider accounts, and which providers can be connected |
| `DELETE /api/me/social-accounts/{id}` | Disconnect one, unless it is the only way left to sign in |

An email-change link is signed with `APP_KEY`, names the account and both addresses, and expires after `auth.emailChange.expire` minutes (else `auth.emailVerification.expire`, else 60). Using any link changes the address, which spends every other link sent for it. Opened in a browser, the link lands on `auth.emailChange.redirectTo` (default `/`) with `?email_changed=1`, or `?email_changed=0&reason=` saying why it did not work. `requestEmailChange(userId, email)` and `confirmEmailChange(token)` in `@stacksjs/auth` do the same from your own actions, and the `user:email-changed` event carries `{ id, email, previousEmail }`.

To connect a provider account, send the signed-in browser to `/auth/{provider}?intent=link&redirect_to=/settings`. The provider's callback links that identity to the same person who started it (an identity linked to another account is refused, not moved) and lands back on `redirect_to` with `?social_linked=<provider>` or `?social_error=<message>`. Disconnecting is refused when it would leave no way back in: no other provider, no passkey, and an unverified email address that a password reset could not reach.

## Delete your account

In the dashboard, open **Settings → Account** and select **Delete account**.
API clients can send `DELETE /api/me` with `{ "password": "…" }` in the JSON
body. An account without a password can send an authenticator or unused
recovery `code`, or a fresh `ceremony` and passkey `credential` from
`POST /auth/passkeys/confirmation/options`.

The request returns `409` while the account is the sole owner of a team with
other members or has a running subscription. Transfer or delete the team and
cancel the subscription before trying again. An application can define
`auth.beforeUserDelete(userId)` in `config/auth.ts` to clean up its records or
throw an `HttpError` to refuse deletion. Database changes in the hook roll back
if erasure fails.

Storing the erasure in `gdpr_requests`, applying each model's data policy, and
revoking the account's credentials happen in one transaction. When a policy
keeps an anonymized account row for records that still reference it, that row
remains disabled.

## Passkeys and two-factor authentication

Enable passkeys on the user model with `useAuth: { usePasskey: true }`. The package exports WebAuthn registration and authentication helpers plus TOTP secret, URI, token, and verification functions.

Two-factor secrets are encrypted at rest with `APP_KEY`, so set one before anyone turns 2FA on (`./buddy key:generate`). `users.two_factor_secret` and pending setup secrets are stored sealed; `getTwoFactorState()` and the verify functions open them for you. A secret written before sealing existed keeps working, is sealed on its next use, and `./buddy migrate` seals any left over. Keep the key stable: a sealed secret only opens with the key that sealed it.

If you read or write the column yourself, use `openTwoFactorSecret(stored)` and `sealTwoFactorSecret(secret)` from `@stacksjs/auth` rather than the raw value.

### Routes for a security settings page

| Route | What it does |
|---|---|
| `POST /generate-two-factor-secret` | Starts setup: a secret, its `otpauth://` URI and a QR code |
| `POST /enable-two-factor` `{ code }` | Confirms setup and answers ten recovery codes, shown once |
| `GET /two-factor` | `{ enabled, recovery_codes_remaining }`, never the codes |
| `POST /two-factor/recovery-codes` `{ code }` | Ten new recovery codes, behind a current authenticator code or an unused recovery code |
| `POST /disable-two-factor` `{ password }` | Turns it off after the password is confirmed |
| `POST /verify-two-factor-login` `{ challenge_token, code }` | The second sign-in step; takes an authenticator code or a recovery code, which works once |

### Signing in with a passkey

Turn passkeys on in `config/auth.ts`:

```ts
passkeys: { enabled: true, origin: 'https://example.com', name: 'Example' },
```

The `/login` page then shows **Sign in with a passkey** under the form, in browsers that support WebAuthn. It runs a discoverable ceremony, so the person picks their passkey without typing an email first, and signs them in the way a password does, honouring "Remember me" and `?redirect=`. A passkey stands in for both the password and the two-factor code.

On a page of your own, call it from the auth composable:

```ts
const result = await useAuth().loginWithPasskey(remember)
```

It answers the session, or the server's `{ error }`, and rejects with `NotAllowedError` when the person dismisses the browser's prompt. Passkeys are added from a signed-in page with `POST /auth/passkeys/registration/options`, `startRegistration()` from `@stacksjs/auth/passkeys-browser`, and `POST /auth/passkeys/registration`, which takes an optional `name` ("Work laptop", up to 100 characters). `GET /auth/passkeys` lists them as `{ id, name, device, synced, created_at, last_used_at }`, calling an unnamed one "Passkey" or "Synced passkey". `PATCH /auth/passkeys/{id}` `{ name }` renames one, and `DELETE /auth/passkeys/{id}` removes one: the last passkey of an account goes only with its `password`.

### Requiring a second factor

To require an authenticator app or a passkey, set `mfa.required` in `config/auth.ts`:

```ts
mfa: { required: true }, // or { roles: ['admin'] } for the holders of those roles
```

A compliance profile requires one of every account unless you set `false`. An account that must have one and has none is sent to `/two-factor/setup` after it signs in, and reaches nothing else but `/me` and signing out until it has one: other routes answer `403` with `details.mfaEnrollmentRequired`. Mark a route of your own it must reach with `.middleware('auth:enrolling')`. See [Requiring a second factor](/security/authentication#requiring-a-second-factor).

An account you set a password for should not keep it. `buddy user:add colleague@example.com --must-change-password` creates one that is asked for a new password at its first sign-in, before it can do anything else. See [Requiring a new password](/security/authentication#requiring-a-new-password).

Every change to how an account signs in dispatches an event after it is stored, so a listener can email the account holder, who then hears of a change they did not make: `user:two-factor-enabled`, `user:two-factor-disabled`, `user:recovery-codes-regenerated`, `user:passkey-added` and `user:passkey-removed`, each with `{ id, email }`. Under a compliance profile these, every sign-in and refused sign-in, and each role, permission, token and API key change are recorded in `security_events`. See [Security events](/compliance/audit-logging#security-events).

Never log tokens, passkey challenges, reset tokens, or two-factor secrets.
