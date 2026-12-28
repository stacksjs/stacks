---
title: Upgrade Guide
description: "This guide covers the June 2026 security and correctness batch (issues #1947 through #1956). These changes harden authentication, database integrity, and l..."
---
# Upgrade Guide

This guide covers the June 2026 security and correctness batch (issues #1947 through #1956). These changes harden authentication, database integrity, and logging. Several are breaking for apps that relied on the previous, looser behavior.

Each section below lists who is affected, how to detect whether the change impacts you, and how to remediate. If you only run one thing after upgrading, run `./buddy migrate` followed by `./buddy doctor` and skim the [Verifying the upgrade](#verifying-the-upgrade) checklist.

## Auto-CRUD writes now require authentication (#1949)

This is a breaking change for any app exposing anonymous writes.

### What changed

Models using the `useApi` trait now get the `auth` middleware on their `store`, `update`, and `destroy` routes by default. The read routes (`index` and `show`) stay public unless you declare otherwise. A model that explicitly declares a middleware list — including an empty one — has that list honored; an empty list logs a startup warning so the opt-out is never silent:

```
[orm] <Model>: registering UNAUTHENTICATED mutating routes at <path> (explicit `middleware: []` opt-out)
```

### Who is affected

Any app with bare `useApi: true` or `useApi: { uri }` models that accepted anonymous writes.

### Detect

```bash
grep -rn "useApi" app/Models/
curl -i -X POST http://localhost:3000/api/<model> -d '{}'
```

The `curl` now returns `401` where it previously created a record.

### Remediate

Pick one:

- Send a bearer token with mutating requests (the secure default).
- Opt out per model with `useApi: { middleware: [] }` (logs the warning above).
- Declare custom middleware, e.g. `useApi: { middleware: ['auth', 'throttle'] }`.

## Unique indexes are now enforced on SQLite (#1952)

### What changed

Nine unique-index migrations that the old SQLite preprocessing skipped now run. Each creates a single `CREATE UNIQUE INDEX IF NOT EXISTS` with a deliberately doubled `<table>_<table>_<col>` name (for example `users_users_email_unique` — do not "fix" this name, the detection queries depend on it):

| Migration | Table | Column |
| --- | --- | --- |
| 0000000086 | payments | transaction_id |
| 0000000087 | manufacturers | manufacturer |
| 0000000088 | customers | email |
| 0000000090 | authors | email |
| 0000000091 | subscribers | email |
| 0000000092 | gift_cards | code |
| 0000000093 | coupons | code |
| 0000000094 | subscriptions | provider_id |
| 0000000096 | users | email |

Databases that the old skip logic poisoned (it recorded these files as executed without ever creating the index) self-heal: on the next `./buddy migrate`, any recorded unique-index file whose index is missing from `sqlite_master` is un-recorded and replayed.

### Who is affected

Two groups:

- SQLite apps holding pre-existing duplicate values. `migrate` hard-fails with `SQLITE_CONSTRAINT` until the duplicates are removed.
- Apps scaffolded during the stub era, whose own `database/migrations/` copies contain `SELECT 1;` instead of the real SQL. The self-heal only replays files whose statements all match the `CREATE UNIQUE INDEX` pattern, so `SELECT 1;` stubs never replay and are already recorded as executed. Re-running `migrate` is not enough — the file content must be restored.

### Detect

Find duplicates per table before migrating (users/email shown; repeat for the other eight):

```bash
sqlite3 database/stacks.sqlite \
  "SELECT email, COUNT(*) c, GROUP_CONCAT(id) ids FROM users GROUP BY email HAVING c > 1;"
```

Find stub-era migration files that need restoring:

```bash
grep -l "SELECT 1" database/migrations/*unique-index*.sql
```

Confirm which unique indexes are actually live:

```bash
sqlite3 database/stacks.sqlite \
  "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE '%_unique';"
```

### Remediate

Back up `database/stacks.sqlite` before deduping — the next step is destructive and, with foreign keys now ON (see [#1951](#sqlite-now-enforces-foreign-keys-1951)), can cascade or fail against child rows.

Worked example for `users.email`:

1. Inspect the collisions with the `GROUP_CONCAT` query above to see every colliding `id`.
2. Repoint child rows at the survivor FIRST. For each table that references the duplicate user, update its foreign key to the `id` you intend to keep. Do this before deleting anything, or the delete will fail or orphan rows under the new FK regime.
3. Delete the losers, keeping the lowest id per group:

   ```bash
   sqlite3 database/stacks.sqlite \
     "DELETE FROM users WHERE id NOT IN (SELECT MIN(id) FROM users GROUP BY email);"
   ```

4. Restore any stub-era files the `grep` above flagged by copying the real `CREATE UNIQUE INDEX` statement from the framework repo into your app's matching `database/migrations/*.sql` file.
5. Re-run `./buddy migrate`.

### Behavior note

Duplicate writes now fail. The `register()` path maps unique violations to `409`, but other write paths currently surface `500` on a duplicate — that is a tracked follow-up, not a regression you introduced.

## SQLite now enforces foreign keys (#1951)

### What changed

Every SQLite connection bootstraps three pragmas at connect time:

```
PRAGMA journal_mode = WAL
PRAGMA foreign_keys = ON
PRAGMA busy_timeout = 5000
```

### Who is affected

Databases written while foreign keys were off may hold orphan rows. Deletes and inserts that previously succeeded can now fail with `FOREIGN KEY constraint failed`.

### Detect

```bash
sqlite3 database/stacks.sqlite "PRAGMA foreign_key_check;"
```

Empty output means the database is clean. You can also run `./buddy doctor` and read its `Database FKs` probe, which reports declared-but-missing foreign keys.

### Remediate

For each row `foreign_key_check` reports, either delete it or reattach it to a valid parent before resuming writes.

## A password reset signs out every device (#1947)

### What changed

Completing a password reset invalidates all existing access and refresh tokens and destroys all session rows for that user.

### Who is affected

Clients and support flows that assumed other sessions would survive a reset.

### Detect

Reset a test account, then confirm a token issued before the reset now returns `401`.

### Remediate

No server change is required. Update client UX to expect re-login everywhere after a reset. Note this is invalidation of all existing tokens and sessions, not race-free revocation: a refresh exchange interleaved with the post-reset sweep can still mint a pair (a documented follow-up), so do not rely on it as an atomic guarantee.

## /install and /test-error are local-only (#1955)

### What changed

The `/install` and `/test-error` routes register only when `APP_ENV` (falling back to `NODE_ENV`) is one of empty, `local`, `development`, `dev`, `test`, or `testing`.

### Who is affected

Staging or production probes and scripts that hit either path.

### Detect

```bash
curl -i https://yourapp.com/install
```

This returns `404` in production.

### Remediate

If you intentionally want either route in production, re-register the path against your own action in `routes/api.ts`. User routes load first, so your copy wins:

```ts
route.get('/install', 'Actions/InstallAction')
```

## Log contexts now serialize Errors (#1956)

### What changed

An `Error` anywhere in a log context now serializes as `{ name, message, stack, cause? }` instead of `{}`. The cause chain is followed to depth 8, and plain objects and arrays are walked to depth 4 so embedded errors survive.

### Who is affected

Log parsers and shippers keyed on the old empty-object shape.

### Detect

```ts
log.error('x', { error: new Error('y') })
```

Inspect the resulting line, or grep recent logs for `"stack":`.

### Remediate

Update parser schemas to read the new fields. Scrub stack paths if your logs leave the host.

## Auto-CRUD index responses are now flat (#1960)

### What changed

The generated auto-CRUD list endpoints (`GET /api/{model}`) now return pagination fields at the **top level**, matching the shape `Model.paginate()` already returned. The previous `meta` object is kept for this release but deprecated, and will be removed in a future release.

New top-level fields: `current_page`, `per_page`, `from`, `to`, `has_more_pages`, `prev_page_url`, `next_page_url`, plus (only with `?with_count=true`) `total`, `last_page`, `first_page_url`, `last_page_url`.

Field rename: `meta.page` is now `current_page` at the top level. The rest keep their names; they are simply lifted out of `meta`.

### Scope note

Applies only to generated auto-CRUD endpoints. Custom actions that return `Model.paginate()` / `simplePaginate()` / `cursorPaginate()` were always flat and are unchanged.

### Who is affected

Clients reading `response.meta.page` or other `response.meta._` fields from a generated list endpoint.

### Detect

```sh
curl -s http://localhost:3000/api/<model> | jq 'keys'
```

This now shows `current_page` and friends at the top level alongside `meta`.

### Remediate

Read the top-level fields. Replace `res.meta.page` with `res.current_page`, and `res.meta._` with `res.*`. The `total` / `last_page` fields remain opt-in behind `?with_count=true` (omitted otherwise, like a simple paginator). Stop depending on `meta`; it will be removed.

## The API server no longer serves pages (#2314)

### What changed

The API process used to mount a GET route for every `.stx` under
`resources/views`, because bun-router discovers that directory on its own. It
now serves `/api` and nothing else. Requests to any other path answer `404`
JSON.

Nothing was ever meant to read those pages. The API process has no static-asset
handling and no CSS pipeline, so the HTML it emitted carried no stylesheet and
every image 404'd: it only rendered correctly when fetched through a different
server. In dev the views server renders pages and proxies `/api/**` to the API
process, and in production `buddy serve` does the same, so the API process is
the proxy target in both.

Declared routes are unaffected. bun-router already skipped a discovered view
when a GET route existed at that path, so nothing that answers a route today
changes.

### Who is affected

Monitoring, scripts or bookmarks pointed at a non-`/api` path **on the API
port** (3008 by default) rather than at the site. Traffic through the site
itself is unchanged, because that never reached this process.

### Detect

```bash
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' http://127.0.0.1:3008/
```

`404 application/json` is the new behaviour. If you were relying on the page,
this used to be `200 text/html`.

### Remediate

Point the request at the site rather than the API port. If you genuinely want
pages from this process, ask for file routing before the server starts and it
is left alone:

```ts
// routes/api.ts, or anywhere that runs during route loading
route.bunRouter.views({ viewsPath: 'resources/views' })
```

Health probes should use `/api/health`, which reports `503` when the database
or cache is down.

## Deploys now dump the database before migrating (#2313)

### What changed

`buddy deploy` runs `migrate` against production on every release, and there was
nothing to go back to if a migration did something nobody meant. The site that
runs `migrate` now takes a dump immediately before it:

```bash
bun … cli.ts db:backup --before-migrations --out /var/www/<slug>-shared/backups
bun … cli.ts migrate
```

The dump lands beside the database, outside every release tree, so the release
pruner cannot delete it along with the release that took it. Seven are kept.

Three commands come with it: `db:backup`, `db:backups`, and `db:restore`.

### Who is affected

Every app that deploys with `preStart` running `migrate`, which the scaffold
does. Nothing to configure; it is on.

**If the dump fails, the deploy stops before migrating.** That is the point: the
alternative is changing the schema of a database you have no copy of. A first
deploy, with no database yet, succeeds quietly.

### Detect

```bash
./buddy db:backup            # does a dump of your database work at all?
./buddy doctor               # the "Database backups" probe
```

For Postgres and MySQL this shells out to `pg_dump` / `mysqldump`, so those must
be on the box and version-compatible with the server. A mismatch now fails the
deploy rather than being discovered during an incident.

### Remediate

Nothing, if `./buddy db:backup` succeeds. If your engine is one Stacks will not
dump (vitess, DynamoDB) the deploy is unchanged and `doctor` says so.

To place the dump yourself, run `db:backup` anywhere in that site's `preStart`
and the framework leaves your ordering alone.

**These dumps are not offsite.** They survive a bad migration, not the loss of
the instance. Copy them off the box on a schedule, and restore one into a
scratch database at least once. See
[Database Backups](/guide/buddy/db).

## `ignorePreferences` no longer texts numbers that replied STOP

### What changed

`notify(..., { ignorePreferences: true })` used to skip both the user's
notification preferences and the SMS STOP check. STOP is a legal opt-out, not a
preference, so the two are now separate: `ignorePreferences` skips preferences
only, and a new `ignoreOptOut: true` is the one way past STOP.

### Who is affected

Apps that send SMS through `notify()` with `ignorePreferences: true` to numbers
that may have replied STOP. Those sends now fail with
`[notify] sms recipient has opted out (STOP)` and the delivery log records it.

### Detect

```bash
grep -rn "ignorePreferences" app/
```

Look at each hit that includes the `'sms'` channel.

### Remediate

For a message the law requires you to send whatever the person's consent (a
mandated security or safety notice), add `ignoreOptOut: true`. For everything
else, including marketing and ordinary transactional texts, leave it failing:
carriers filter senders that keep texting after STOP. `ignoreOptOut` does not
skip preferences; keep `ignorePreferences` as well if you need both.

## Stripe webhook handlers run once per event id

### What changed

`processWebhook` and `handleWebhookEvent` now skip an event whose id already
ran its handlers, and answer `duplicate: true`. The id is recorded in
`payment_webhook_events` (provider `stripe:handlers`) only after every handler
succeeded, so a failed handler still gets Stripe's retry. The driver path
(`paymentDriver().verifyWebhook`) now honours `payment.stripe.webhookTolerance`
(or `payment.webhook.tolerance`); it used to verify with Stripe's default.

Connected-account creation keys its idempotency on the user, an optional
`reference` and the creation parameters instead of the user alone, so one user
can create a second account (a gym and a coach storefront) the same day.

### Who is affected

Apps that register Stripe handlers with `onWebhookEvent` / `Payment.on*` and
relied on a replayed event running them again, and apps whose users own more
than one connected account.

### Remediate

Run `./buddy migrate` so `payment_webhook_events` exists; until it does, ids
are remembered in memory only, with a warning. Pass `{ dedupe: false }` to
`processWebhook` to keep the old behaviour. Pass
`{ reference: 'gym:12' }` as the third argument of `createConnectedAccount`
wherever one user can own several accounts.

## Social sign-in checks OAuth `state` and hands over a one-use code

### What changed

The default social routes (`/auth/{provider}`, `/auth/{provider}/callback`)
now protect against login CSRF and keep tokens out of URLs:

- `GET /auth/{provider}` issues the OAuth `state` with `issueOAuthFlow()`
  (`@stacksjs/socials`): single use, ten minutes, stored as a SHA-256 digest
  in the auth-owned `oauth_flows` table, and bound to the browser with an
  HttpOnly `stacks_oauth_*` cookie. Apple's flow carries a nonce that must
  come back in the id_token; X's carries its PKCE verifier.
- The callback redeems that state with `consumeOAuthFlow()` before it
  exchanges the code. A callback whose state is unknown, spent, expired or
  from another browser lands on `/login?social_error=...` without contacting
  the provider.
- The callback no longer mints a session or puts `stx_auth` (bearer and
  refresh tokens) in the URL fragment. It redirects with
  `#stx_handoff=<code>`: a 60-second, single-use code from
  `createSessionHandoff()` (`@stacksjs/auth`), bound to a second HttpOnly
  cookie. `useAuth().completeSocialLogin()` POSTs the code to the new
  `POST /auth/handoff` route (`SessionHandoffAction`), which answers with the
  session and the auth cookie.
- `?redirect_to=/path` on `/auth/{provider}` picks the landing page (a
  same-origin path only).
- The POST callback (Apple's `form_post`) skips CSRF: the browser-bound
  state is the CSRF defence there.

### Who is affected

- Apps on the default routes: run `./buddy migrate` so `oauth_flows`
  exists, and make sure the landing page calls
  `useAuth().completeSocialLogin()` (it already had to). A sign-in that
  started before the deploy fails once with "expired" and works on retry.
- Apps that read the `stx_auth` fragment themselves after the default
  callback: read `stx_handoff` and redeem it at `/auth/handoff` instead, or
  call `completeSocialLogin()`.
- Apps with their own callback actions: nothing changes, but use the same
  primitives (`issueOAuthFlow`, `consumeOAuthFlow`, `createSessionHandoff`,
  `redeemSessionHandoff`, `socialHandoffCodeRedirect`) rather than
  exchanging any code you are given.

### Detect

```bash
grep -rn "stx_auth\|socialHandoffRedirect\|readSessionHandoff" app/ resources/
```

## Social sign-in no longer links onto an unverified local account

### What changed

`resolveSocialSignIn()` already refused to link a provider identity whose
email the provider did not verify. It now also refuses when the matching
local account never verified its own address (`users.email_verified_at` is
null), with the new reason `'unverified-local-email'`. Otherwise an attacker
could register the victim's address locally with a password they know and
inherit the victim's first "Sign in with Google".

A user created from a provider-verified address now starts with
`email_verified_at` set. Store methods receive the `tx` passed as
`resolveSocialSignIn(provider, identity, store, { tx })`, and a store may
implement `isUserEmailVerified(userId, tx)`; one that does not gets the
default, which reads `users.email_verified_at`.

### Who is affected

Apps whose users registered with a password, never verified, and now sign in
with a provider using the same address. They see the refusal message and
must sign in with their password and verify first (or connect the provider
from their settings). Apps rendering `SocialSignInRefusedError.reason`
should handle `'unverified-local-email'`.

Custom stores: `createUser` receives `emailVerified`; stamp
`email_verified_at` from it if your store writes users itself.

## Social sign-in asks for the second factor (#3596)

### What changed

`POST /auth/handoff` (`SessionHandoffAction`) used to start a session for
whoever the handoff named. A user who had turned on 2FA could therefore sign
in through a linked provider without their code. For such an account the
handoff now answers the challenge `/login` returns, and the session begins at
`POST /verify-two-factor-login`, as it does for password and magic-link
sign-in:

```json
{ "requires_two_factor": true, "challenge_token": "..." }
```

`useAuth().completeSocialLogin()` resolves that challenge instead of `null`,
and stores nothing until `verifyTwoFactorLogin(challenge_token, code)`
accepts a code. Its return type is now
`UserData | TwoFactorLoginChallenge | null`.

### Who is affected

Apps that offer social sign-in and 2FA. A landing page that only checks
`if (user)` now sees a truthy challenge for a 2FA account and must ask for
the code first:

```ts
const { completeSocialLogin, verifyTwoFactorLogin } = useAuth()
const result = await completeSocialLogin()
if (result && 'requires_two_factor' in result) {
  // show the code prompt, then:
  await verifyTwoFactorLogin(result.challenge_token, code)
}
```

Native apps that redeem a handoff with a verifier get the same challenge and
finish it the same way.

## Two-factor secrets are encrypted at rest (#3598)

### What changed

`users.two_factor_secret` and `two_factor_pending_secrets.secret` held the raw
TOTP secret, so anyone who could read the database, a replica or a backup
could mint valid codes for every 2FA account. Both are now sealed with the app
key: the stored value is `sealed:v1:` followed by `encrypt()` ciphertext.

- New and pending secrets are sealed when they are written.
- A secret stored in plaintext before the upgrade keeps working, and is
  sealed the next time it verifies a code.
- `./buddy migrate` seals the rest (accounts nobody signs in to) with the
  other `users` guarantees, and logs how many it sealed.
- `getTwoFactorState(userId)` still returns the plaintext secret. A sealed
  value that does not decrypt now throws, so a 2FA account never reads as
  having no secret.

### Who is affected

Every app with 2FA accounts. Turning on 2FA now needs `APP_KEY`: without it,
setup throws `APP_KEY is not defined`. Existing plaintext secrets still verify
without a key, and migrate warns that they could not be sealed.

Keep `APP_KEY` stable. A sealed secret opens only with the key that sealed it,
so changing the key locks every 2FA account out until rotation with previous
keys lands (#3614).

Code that read `two_factor_secret` straight from the database and passed it to
`verifyTOTP` must open it first:

```ts
import { openTwoFactorSecret } from '@stacksjs/auth'

const secret = await openTwoFactorSecret(row.two_factor_secret)
```

Code that writes the column itself seals with `sealTwoFactorSecret(secret)`.
Tests that enable 2FA need a key; CI has no `.env`, so set `config.app.key` or
pass `APP_KEY` to the process.

## One credential sweep for password changes, and `revokeOtherTokens` fails closed

### What changed

- `revokeAccountCredentials(userId, { exceptTokenId?, exceptSessionId?, tx? })`
  is the sweep a password reset always ran, exported: it stamps
  `password_changed_at` and revokes two-factor challenges, magic links, OAuth
  grants and codes, tokens and sessions in one transaction.
  `changePassword(userId, current, next, { keepTokenId?, keepSessionId?, notify? })`
  verifies the current password and runs it.
- `Auth.revokeOtherTokens()` did nothing when no current token resolved (a
  cookie-session request). It now revokes every token, like the
  `revokeOtherTokens()` function export, and both return
  `{ keptTokenId }`. Pass `{ exceptTokenId }` to name the token to keep.
- `passwordResets(email).sendEmail()` takes `{ purpose: 'reset' | 'setup',
  expiresAt, deliver }`.

### Who is affected

Apps that call `Auth.revokeOtherTokens()` from a session-authenticated
request: the caller's own tokens are now revoked too. Pass `exceptTokenId`
if you know which one to keep. Apps with their own change-password actions
should call `changePassword()` (or `revokeAccountCredentials()` after their
own update) so the change signs out other devices.

## Rate limits are shared across processes when Redis is configured

### What changed

Route `.rateLimit()`, the `rateLimit()` helper and the login lockout count in
the configured Redis cache (`config/cache.ts` driver `redis`) and fall back
to process memory only while Redis is unreachable. They previously counted
per process. `config.security.rateLimit.scale` (or
`STACKS_RATE_LIMIT_SCALE`) multiplies every application limit and the
lockout threshold, for test suites. `config.security.trustedProxies` sets the
proxies whose forwarding headers `clientAddress()` from `@stacksjs/router`
believes; unset keeps the default of loopback and private networks.

### Who is affected

Apps running several workers or instances on Redis: limits now hold across
them, so a limit tuned to "N per worker" is effectively N per app. Test
suites that hit limits can set `STACKS_RATE_LIMIT_SCALE=100` instead of
disabling them.

## A value that does not decrypt is reported, and fails the read under a profile (#3615)

### What changed

A value of an attribute marked `encrypted` that does not decrypt (no app key, another app key, or a stored value that was changed) used to read as `null`, with a warning in the log and nothing else. Now:

- Every such failure also goes to the error reporter as an `EncryptedAttributeError`, at most once a minute for each attribute.
- Under a compliance profile the read throws it, and the generated API answers 500.
- Without a profile the value still reads as `null`.

### Who is affected

Apps with a compliance profile and encrypted values that no longer decrypt, most often because `APP_KEY` was replaced. Reads of those rows now fail.

### Detect

Search the log for `encrypted attribute: decrypt failed` from before the upgrade, or `could not be decrypted` from after it.

### Remediate

Run the app with the key the values were encrypted with. To keep reading them as `null` meanwhile, set `throwOnDecryptFailure: false` under `encryptedAttributes` in `config/database.ts`. See [Encryption](/security/encryption#when-a-value-does-not-decrypt).

## Sessions end on their own under a compliance profile (#3602)

### What changed

Three settings in `config/auth.ts` decide how a session ends on its own. A compliance profile now sets each one the app leaves unset, and a value the app sets still wins:

| Setting | Under a profile | Without one |
| --- | --- | --- |
| `idleTimeout` | 15 minutes | off |
| `sessionLifetime` (new) | 12 hours | off |
| `rememberMe` (new) | off | on |

- **An idle session can no longer be refreshed back.** `/refresh` used to issue a new pair for a session whose access token had sat unused past `idleTimeout`. It now refuses it and revokes the pair. This applies to every app that sets `idleTimeout`, with or without a profile.
- **`sessionLifetime` ends a session a fixed time after sign-in**, however often it is refreshed. Refresh tokens, the access tokens beside them, browser sessions and database sessions all end by then.
- **`rememberMe: false` stops remember-me cookies.** They no longer sign anyone in, and a sign-in that asks to be remembered does not set one.
- **A refusal says why.** The 401 for a session that ended this way has `details.sessionEnded` set to `idle` or `lifetime` and a message for the person, where `/refresh` used to answer "Invalid or expired refresh token".
- **`oauth_refresh_tokens` has a new column**, `session_started_at`, carried over each refresh.

### Who is affected

- Apps with a compliance profile: people are signed out after 15 minutes unused and 12 hours after sign-in, and remember-me cookies stop working.
- Apps that set `idleTimeout`: a browser that slept through it now has to sign in again instead of refreshing.
- Every app: sign-in writes the new column, so it fails until `./buddy migrate` adds it. A deploy runs that step for you.
- Client code that matched the text of the `/refresh` refusal.

### Detect

`./buddy compliance:check` names the idle timeout and session lifetime that apply, the profile's included.

### Remediate

Run `./buddy migrate`. To give people longer under a profile, set `idleTimeout` and `sessionLifetime` in `config/auth.ts`; `compliance:check` passes up to 60 minutes idle for SOC 2, 30 for HIPAA, and 24 hours from sign-in. To tell the person why they were signed out, read `ended` and `message` in `useAuth`'s `onSessionExpired`, or `details.sessionEnded` in your own client. See [Authentication](/security/authentication#automatic-logoff).

## TLS to the database and the security headers are required under a profile (#3616)

### What changed

- **Read replicas and the backup tools follow `DB_SSL`.** One rule now decides TLS for every connection the framework opens to MySQL, Postgres, SingleStore or Vitess: the app's own, its read replicas, the migration runner, the connection that creates the database, and `buddy db:backup`, `db:restore` and `db:restore-test`. Replicas used to connect without TLS even with `DB_SSL=true`. When the connection uses TLS, the dump tools now require it (`PGSSLMODE=require`, `--ssl-mode=REQUIRED`) instead of falling back to plaintext.
- **Under a compliance profile, wherever the app is deployed:**
  - A database on another host gets TLS with `DB_SSL` unset.
  - A `DB_SSL` other than `true` or `1` is refused with the reason: `buddy serve` and the server image do not start, and the first query fails.
  - `STACKS_SECURITY_HEADERS_DISABLE` is ignored, with a warning in the log.
- **Under a compliance profile, everywhere:**
  - JSON responses, errors included, carry `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, unless `STACKS_CSP` or `STACKS_CSP_REPORT_ONLY` sets a policy.
  - Pages send the default Content-Security-Policy report-only when `server.security.csp` is unset. A page under a policy is sent with `Cache-Control: private, no-store`, because its nonce belongs to that one response.
- **Where the app is deployed now reads `APP_URL`.** `APP_ENV` of `production`, `prod`, `staging` or `stage` is deployed. For any other name a set `APP_URL` decides: a public host is deployed, and `localhost`, a `*.localhost` or `.test` name, or a loopback address is not. The profile's daily backup and monthly restore test follow the same rule. `isDeployedEnvironment()` moved to `@stacksjs/config`, and `@stacksjs/scheduler` still exports it.

### Who is affected

- Apps with a profile that set `DB_SSL=false` for a database on another host, or whose database server or replicas do not accept TLS: they no longer start where they are deployed.
- Apps with read replicas and `DB_SSL=true`: every replica now has to accept TLS.
- Apps with a profile behind a proxy that injects its own headers under `STACKS_SECURITY_HEADERS_DISABLE=true`: the app's headers come back.
- Apps with a profile that kept `APP_ENV=development` from `.env.example` and serve a public `APP_URL`: the profile's production rules, its scheduled backups included, now apply to them.

### Detect

Run `./buddy compliance:check` with the production env. `database-tls` fails on a `DB_SSL` the app would refuse, and `security-headers` names the policy JSON responses carry and says when `STACKS_SECURITY_HEADERS_DISABLE` is ignored.

### Remediate

Remove `DB_SSL` from the production env, or set it to `true`, and turn TLS on at the database server and its replicas. Remove `STACKS_SECURITY_HEADERS_DISABLE`, and have the proxy replace the app's headers rather than add its own beside them. Watch the page CSP reports, then set `csp: true` to enforce the policy, or `csp: false` to send none. See [Encryption](/security/encryption#to-the-database) and [Compliance Profile](/compliance/profile#where-the-app-is-deployed).

## A database's password is generated, and the database is private (#3623)

### What changed

`buddy deploy` creates a Postgres or MySQL database under `infrastructure.databases` in a serverless app's stack. It is now set up the way the CIS AWS Foundations benchmark asks. See [Infrastructure](/compliance/infrastructure#databases).

- **The password is generated.** AWS Secrets Manager generates the master password, and the instance reads it from there. A `password` in the entry stops the deploy, with the setting named.
- **The Postgres master user is `postgres`.** It was `admin`. MySQL keeps `admin`, and `username` still names another.
- **The instance is private.** It sits in two private subnets of the stack's network, with no public address, and admits only the stack's own containers, servers and functions.
- **Backups, encryption and upgrades.** Backups are kept 7 days, or 7 to 35 with `backupRetentionDays`. Storage is encrypted, under `kmsKeyId` when it is set. Minor versions are applied automatically, deletion protection is on, and a final snapshot is taken when the instance is deleted or replaced.
- **Under `hipaa`, a standby.** A database that leaves `multiAZ` unset runs Multi-AZ, with a standby in a second availability zone.
- **The app is connected.** With one Postgres or MySQL database, each container is given `DB_CONNECTION`, `DB_HOST`, `DB_PORT`, `DB_DATABASE` and `DB_SSL=true`, and `DB_USERNAME` and `DB_PASSWORD` from the secret. The stack outputs each database's endpoint, port and secret.
- **Newer engines by default.** Postgres 16 and MySQL 8.4, unless `version` names one.

### Who is affected

Serverless apps with a Postgres or MySQL entry under `infrastructure.databases`. A server-mode deploy creates no database, and DynamoDB tables are as they were.

### Detect

```bash
git grep -n -E "engine: '(postgres|mysql)'" -- config/cloud.ts
```

### Remediate

- Remove `password` from the entry. The stack output `<name>DatabaseSecretArn` names the secret that holds the generated one.
- Under `hipaa`, set `multiAZ: false` on a database that need not fail over, such as staging's. A standby about doubles the instance's cost.
- If the stack already has a database that an earlier version created, the next deploy gives the entry a new, empty instance under a new name. Snapshot the old instance first, and move its data across before the app depends on the new one.

## Security events are recorded under a compliance profile (#3608)

### What changed

- **The auth paths announce security events.** `user:logged-in`, `user:logged-out` and `user:password-reset` were declared and never dispatched. They now fire, with a new `user:login-failed` for each refused sign-in and events for role, permission, token and API key changes. Each fires once, after the change commits; a refused sign-in fires either way. See [Security events](/compliance/audit-logging#security-events) for the list.
- **Under a compliance profile they are recorded** in `security_events`, a hash chain, with who did it, the account, the address, the user agent and the request id. `securityEvents` in `config/auth.ts` turns recording on without a profile, or off under one.
- **The dashboard lists them** in the application audit trail, under **Security events**.
- **`signedIn(user)`** from `@stacksjs/auth` stamps `last_login_at` and announces the sign-in. `recordSignIn()` still only stamps.
- **`RateLimiter.validateAttempt(key, refused?)`** runs `refused` before it throws the 429, so a caller can record the refusal.

### Who is affected

- Apps with a profile: each sign-in, refusal and sign-out writes a row. The daily audit prune keeps them for `logging.auditRetentionDays`.
- Apps with listeners for `user:logged-in`, `user:logged-out` or `user:password-reset`: they run now.
- Every app: `./buddy migrate` creates the table. Until it has, sign-in works as before and the log says once that the table is missing.

### Detect

```bash
git grep -n -E "listen\('(user|role|api-key):" -- app
```

### Remediate

Run `./buddy migrate`, then `./buddy audit-log:verify`, which lists `security_events` with the other chains.

## Generated writes on shared tables now need an admin

### What changed

Some built-in models hold rows that belong to nobody in particular: the product catalog, prices, tax and shipping rates, discounts, auctions, tags and email lists. Their generated `store`, `update` and `destroy` routes asked only for a signed-in user, so any customer could change a price. They now ask for `['auth', 'role:admin']`.

| Models | Reads | Writes |
| --- | --- | --- |
| `Product`, `ProductVariant`, `ProductUnit`, `Category`, `Manufacturer`, `Tag` | unchanged | admin |
| `TaxRate`, `ShippingRate`, `ShippingZone`, `ShippingMethod`, `Discount`, `LoyaltyReward`, `PostPurchaseOffer`, `DigitalDelivery` | unchanged | admin |
| `Auction`, `AuctionItem`, `EmailList` | unchanged | admin |
| `EmailSuppression`, `EmailIdempotency`, `EmailWebhookEvent`, `Request`, `PrintDevice`, `Receipt`, `Websocket` | admin | admin |

### Who is affected

Apps that call these generated routes as a signed-in user without the `admin` role, and apps that read the operational tables in the last row from a non-admin page.

### Detect

A request that used to succeed answers `403`:

```bash
curl -i -X PATCH http://localhost:3000/api/products/1 -H "Authorization: Bearer <a customer's token>" -d '{}'
```

### Remediate

Give the people who manage these records the `admin` role. If another role should have access, override the model in `app/Models/` with `extendModel()` and declare the middleware you want in `useApi`.

## Rollback refuses migrations it cannot undo

### What changed

`buddy migrate:rollback` works out how to reverse each statement. For one it could not reverse, such as a data change or a dropped column, it removed the migration from the ledger and left the change in place, so the next `buddy migrate` ran it a second time. It now stops before changing anything and names those migrations.

### Remediate

Add a `-- down` section that reverses the change to the migration it names. If the change can stay and you only want the ledger entry gone, pass `--allow-irreversible`.

## Orders become refunded only by a refund

### What changed

`orders.update()` and `orders.updateStatus()` throw `InvalidOrderTransitionError` for `REFUNDED` and `PARTIALLY_REFUNDED`. Setting the status alone closed the order with no refund on its payments.

Cancelling an order now returns its stock, and `orders.softDelete()` writes `CANCELLED` rather than `CANCELED`. It throws for an order that was delivered or refunded.

### Remediate

Call `orders.refundOrder()`, or `payments.recordRefund()` for money you returned outside the app. Remove code of your own that puts stock back after cancelling, or the units are counted twice. `{ force: true }` still skips the checks for a deliberate correction.

## Commerce recovery jobs run on their own

### What changed

While commerce is enabled, the scheduler now runs three jobs that an app used to have to schedule itself:

- `Commerce/RetryUnconfirmedRefundsJob`, every ten minutes, asks the payment provider again about refunds it never answered for.
- `Commerce/ReleaseStaleUpsellsJob`, every ten minutes, gives up on post-purchase offers unpaid for an hour and puts their stock back.
- `Commerce/CleanupAbandonedCartsJob`, daily at 04:15, **deletes carts nobody has touched for 90 days**, with their lines and whatever their status.

An error about a used idempotency key no longer counts as a refused refund or charge, and neither does a rejected credential or a rate limit on a repeated refund. Those amounts used to become refundable again although the first request might have gone through.

### Who is affected

Apps with `enabled: true` in `config/commerce.ts` that run the scheduler. Two cases need a look before you deploy:

- You read old carts, for reports or for recovery emails sent after 90 days.
- You pass your own `refundPayment` to `orders.refundOrder()`. The job repeats a lost refund through your payment driver, under the `idempotencyKey` your function was given. If your function did not send that key to the provider, the repeat is a second refund.

### Detect

```bash
grep -rn "refundPayment\|cleanupAbandonedCarts\|releaseStalePending\|retryUnconfirmedRefunds" app routes
```

```sql
SELECT COUNT(*) FROM carts WHERE COALESCE(updated_at, created_at) < '2026-09-27';
```

Use the date 90 days before you deploy.

### Remediate

- Set `cartRetentionDays` in `config/commerce.ts` to the number of days you need, or to `false` to keep every cart.
- Refund with `refundPayment: orders.refundWith(paymentDriver())`, or send `idempotencyKey` to the provider unchanged.
- To turn a job off, add `app/Jobs/Commerce/<name>.ts` with `enabled: false`. See [Commerce Jobs](/guide/commerce/orders#commerce-jobs).
- Remove your own schedule for the same work. One named after the job, or `CleanupAbandonedCarts`, keeps its timing and replaces the framework's. Under any other name both run, which is harmless but redundant.

## Scheduled pages, expired holds and other default jobs now run

### What changed

The framework ships jobs that were listed in a scheduler file nothing loaded, so none ever ran unless your app scheduled it. The scheduler now runs each one while its feature is in use:

- `PublishScheduledPagesJob`, every minute while the CMS is enabled, **publishes pages and posts whose scheduled time has come**, including those overdue today.
- `Commerce/ReleaseExpiredHoldsJob`, every five minutes while commerce is enabled, marks checkout stock holds whose time is up as expired. They already stopped counting against stock.
- `Workflows/ResumeSleepingWorkflowsJob`, every minute, resumes the workflows you registered with `registerScheduledWorkflow()`.
- `Analytics/RollupDailyAnalyticsJob`, daily while `analytics.capturePageviews` is on, sums the day up in `analytics_daily_rollups` and creates that table.

Three more stay off until you ask, because they could hurt an app that is not expecting them:

| Job | Turned on by | Why you have to ask |
|---|---|---|
| `Commerce/DispatchAbandonedCartRecoveryJob` | `commerce.cartRecovery: true` | A listener of yours may email shoppers |
| `Analytics/PruneAnalyticsEventsJob` | `analytics.retentionDays` | It deletes events |
| `Database/RelayOutboxJob` | `database.outbox.relay: true` | It would take messages from a relay of your own |

`storage/framework/defaults/app/Scheduler.ts`, the file nothing loaded, is gone.

### Who is affected

Apps that run the scheduler and have the CMS or commerce enabled, capture pageviews, or register workflows. Check two things before you deploy:

- Pages and posts left on `scheduled` with a time in the past go live within a minute.
- `config/analytics.ts` already sets `retentionDays`. It did nothing on its own, and now deletes older events.

### Detect

```sql
SELECT id, title, scheduled_at FROM pages WHERE status = 'scheduled';
SELECT id, title, published_at FROM posts WHERE status = 'scheduled';
```

With `tablePrefix` set in `config/cms.ts`, put it before both table names.

```bash
grep -n "retentionDays" config/analytics.ts
grep -rn "defaults/app/Scheduler" app config routes
```

### Remediate

- Set content that must not go live back to `draft`.
- If `posts` is a table of your own, set `posts: false` in `config/cms.ts`. The job then leaves it alone.
- To turn a job off, add it at the same path under `app/Jobs` with `enabled: false`. See [Default Jobs](/packages/scheduler#default-jobs).
- Remove your own schedule for the same work. One named after the job keeps its timing and replaces the framework's.

## Deploys start the scheduler for default jobs, rated jobs and notifications

### What changed

`buddy deploy` used to start the scheduler only when `app/Scheduler.ts` scheduled something or scheduled backups were on. An app with commerce or the CMS enabled and an empty `app/Scheduler.ts` ran none of the framework's default jobs in production. The deploy now starts the scheduler for those jobs too.

It also missed two kinds of work your app declares itself, and now starts the scheduler for both:

- Jobs in `app/Jobs` that declare a `rate`.
- `schedule.notification()` in `app/Scheduler.ts`.

### Who is affected

Apps deployed to a server (Hetzner, SSH, or AWS in server mode) gain a scheduler at their next deploy when no site in `config/cloud.ts` sets `scheduler`, nothing started one before, and at least one of these is true in the environment being deployed:

- `commerce.enabled` is `true`.
- `cms.enabled` is `true`, with `pages` or `posts` on, which is the default.
- `analytics.capturePageviews` is `true`, or `analytics.retentionDays` is set.
- `database.outbox.relay` is `true`.
- `app/Scheduler.ts` only registers workflows with `registerScheduledWorkflow()`, or only schedules notifications with `schedule.notification()`.
- A job directly in `app/Jobs`, not in a folder below it, declares a `rate` and is not `enabled: false`.
- A job directly in `app/Jobs` cannot be loaded on the machine you deploy from, for example because it imports something only the server has. The deploy cannot tell whether it declares a `rate`.

A new app is not affected: the job it starts with declares no `rate`.

Check these before you deploy:

- **Memory.** The scheduler is a separate process that stays up and holds about 170 MB while idle. On a server that several apps share, each app that gains one adds that much.
- **Your own jobs and notifications.** Jobs in `app/Jobs` that declare a `rate` start running, and notifications scheduled in `app/Scheduler.ts` start going out. If they never ran in production, check that they still should.
- **Nightly prunes.** Expired auth tokens, webhook deliveries older than 30 days and data past a retention you declared start being deleted.
- **Overdue content.** Pages and posts left on `scheduled` with a time in the past go live. See [the section above](#scheduled-pages-expired-holds-and-other-default-jobs-now-run).

Previews are unaffected, except that one whose `app/Scheduler.ts` registers a workflow or schedules a notification is now refused, like any other app with scheduled work, unless its site sets `scheduler: false`.

### Detect

```bash
grep -n "scheduler" config/cloud.ts
grep -n "enabled\|capturePageviews\|retentionDays\|relay" config/commerce.ts config/cms.ts config/analytics.ts config/database.ts
grep -n "rate:" app/Jobs/*.ts
grep -n "schedule.notification" app/Scheduler.ts
```

The deploy prints which site runs the scheduler and for which jobs, and names any job it could not load.

### Remediate

- To refuse it, set `scheduler: false` on a site in `config/cloud.ts`. Doing so later removes the process at the next deploy.
- To limit its memory, set `scheduler: { memoryHigh: '512M' }` on the site instead.
- To turn off a default job, add it at the same path under `app/Jobs` with `enabled: false`. For a job of your own, set `enabled: false` in it or remove its `rate`. With all of them off, no scheduler is started.

## Abandoned carts are announced once

### What changed

`Commerce/DispatchAbandonedCartRecoveryJob` and `dispatchAbandonedCartRecovery()` announced the same cart on every run, about 70 times on an hourly schedule. They now announce it once, and again only when the shopper has changed the cart and left it once more. A cart whose listener fails is still retried on the next run.

What was announced is kept in a new nullable column, `carts.recovery_announced_for`.

### Who is affected

Apps that set `commerce.cartRecovery`, schedule the job or call `dispatchAbandonedCartRecovery()`. Until the column exists, the job announces nothing and logs a warning, and the function throws `CartRecoveryNotMigratedError`.

### Detect

```bash
grep -rn "cartRecovery\|AbandonedCartRecovery\|commerce:cart.abandoned" app config routes
```

### Remediate

- Run `./buddy migrate`. A deploy runs that step for you.
- If your listener relied on the repeat, for example to send a second reminder a day later, schedule that reminder yourself.
- A record of your own of whom you wrote to can go. Keep it if you want at most one email per shopper, since a second abandonment is announced again.

## Serverless environments have stacks of their own

### What changed

Every environment used to share the CloudFormation stack `<project.name>-cloud`, so deploying staging replaced production. Production keeps that name, and the others get `<project.name>-<environment>-cloud`.

### Who is affected

Apps that deploy more than one environment in serverless mode. A stack last deployed for staging under the shared name is recognised by its `Environment` tag and stays in use for staging.

### Detect

```bash
aws cloudformation describe-stacks --stack-name <project.name>-cloud --query 'Stacks[0].Tags'
```

If the tag names an environment other than production, that environment owns the shared stack, and a production deploy would still update it. Remove or migrate that environment's stack before you deploy production.

## Deletes run the model's hooks everywhere

### What changed

`Model.delete(id)`, `Model.softDelete(id)`, `Model.restore(id)` and the generated delete routes now run the same hooks, events and cascades as deleting an instance. Before, some of them skipped all three.

- `Model.delete(id)` and `Model.softDelete(id)` return `false` for a row that is missing or already deleted, and `Model.restore(id)` returns `false` for one that is not deleted.
- A generated delete answers `409` when a listener cancels it.
- A generated bulk delete stays inside the active tenant, answers `403` when the model needs a tenant and there is none, and counts only the rows it deleted.

### Remediate

Remove code of your own that repeats a delete hook after `Model.delete(id)`, or it runs twice.

## Generated creates and updates run the model's hooks

### What changed

The generated `POST /api/<model>` and `PUT` / `PATCH /api/<model>/{id}` routes wrote straight to the table. They now run what `Model.create()` and `row.update()` run, once per request:

- `beforeCreate`, `afterCreate`, `beforeUpdate` and `afterUpdate` hooks, and class observers.
- `<model>:saving`, `:creating`, `:created`, `:updating`, `:updated` and `:saved` listeners on a model with `observe`, and its broadcasts.
- The audit trail, the activity log, the search index and `touches`, where the model declares them.

Validation, fillable and guarded filtering, `set:` hooks, casts, ownership and tenancy apply as before, and come first: a request they turn down reaches no hook. Hooks read encrypted attributes in plain text, and what they change is encrypted before it is stored.

Some answers are new:

| When | Answer |
| --- | --- |
| A listener or an observer answers `false` | `409`, nothing is written |
| A before-hook throws an error with a `status` | That status and message, nothing is written |
| A before-hook throws any other error | `500`, nothing is written |
| A create names a state the model's state machine does not know | `422` |
| The row changes owner, tenant or version between the check and the write | `404`, or `409` for a version. It could answer `200` without writing |

A create also fills in the declared defaults, the initial state and version `1` before the hooks run, so they see the row `Model.create()` gives them.

### Who is affected

Apps that serve generated `store` or `update` routes for a model with hooks, observers, listeners, `useAudit`, `useActivityLog`, `useSearch` or `touches`. Mail, webhooks and jobs that a `created` or `updated` listener sends now go out for API writes too.

### Detect

```bash
git grep -n -E "before(Create|Update)|after(Create|Update)|\.observe\(|observe: (true|\[)" -- app
git grep -n -E "listen\('[a-z]+:(saving|creating|created|updating|updated|saved)'" -- app
```

### Remediate

Remove code of your own that repeats a hook after an API write, such as a client that calls a second endpoint to send the welcome mail, or it runs twice.

To refuse a write with a status of your choice, throw an `HttpError` from the hook:

```ts
import { HttpError } from '@stacksjs/error-handling'

hooks: {
  beforeCreate(data) {
    if (overQuota(data.team_id))
      throw new HttpError(403, 'This team has reached its project limit')
  },
}
```

## Saving a row casts its attributes once

### What changed

`row.update()`, `row.save()` and `row.replicate()` lost track of which attributes were cast already. On a model with `casts`:

- `row.update({ settings: {...} })` on a `json` attribute threw `Binding expected string` once the model had a class observer. So did `row.settings = {...}` followed by `row.save()`, on every model.
- With a class observer, other casts could store the value as it is read: a `datetime` in another format, or a custom cast's read value.
- A new value was skipped when its stored form equals the old value as it is read, such as a price in cents going from `1` to `0.01`.

Each attribute is now cast for its column right before the statement, and the row is readable again after it: `row.settings` is an object and `row.active` a boolean, where they were the JSON text and `0` or `1` until the row was loaded again.

### Who is affected

Apps with `casts` on a model whose rows they save. A model that has both a class observer and a custom or `datetime` cast may hold rows that were stored in the wrong form.

### Detect

```bash
git grep -n -E "casts: \{" -- app/Models
git grep -n -E "observe\(" -- app
```

### Remediate

Remove code that parses a cast attribute after a save, such as `JSON.parse(row.settings)`, and code that casts it by hand before `save()`. For a model in both lists above, look for columns that hold the read form, and correct them with SQL: reading such a row and saving it does not.

## Signing out leaves other devices signed in

### What changed

`Auth.logout()` ended "remember me" on every device. It now ends it only on the device that signs out.

### Remediate

To sign out everywhere, `POST` to `/auth/logout-all`, or call `Auth.logoutOtherDevices(currentPassword)` before `Auth.logout()`.

## `backoffConfig` decides when a job is retried

### What changed

A job's `backoffConfig` was stored and never read, so its retries waited for `backoff`, or for the default without one. Now every driver waits as `backoffConfig` says, and it is used when a job sets both.

On Redis, a job with more than three `tries` was moved to the dead letter queue after its third failure when `defaultDeadLetterOptions` was enabled. It now gets all of its tries.

### Who is affected

Jobs with a `backoffConfig`, and Redis jobs with more tries than the connection's `defaultDeadLetterOptions.maxRetries` (3 by default).

### Detect

```bash
grep -rn "backoffConfig" app/Jobs
```

### Remediate

Check that the values are what you want: `initialDelay` and `maxDelay` are in milliseconds, while `backoff` is in seconds. Remove `backoffConfig` to keep waiting for `backoff`. [Job Retries with Backoff](/packages/queue#job-retries-with-backoff) lists the strategies and defaults.

## Every declared queue event is raised

### What changed

- `job:retrying`, `job:stalled`, `job:progress`, `queue:paused`, `queue:resumed`, `queue:error`, `worker:started` and `worker:stopped` could be listened for and were never raised. They are now.
- The SQS worker raises `job:processing`, `job:completed` and `job:failed`, like the other drivers.
- `batch:failed` is raised once, when the batch ends as failed. It was raised for every job of the batch that failed for good. A batch with `allowFailures()` whose last job failed now raises `batch:completed`, which it never did.
- `attemptsMade` counts the tries a job used. A run that only held the job back, by a rate limit for example, no longer counts.

### Remediate

Use `job:failed` to hear about each failing job of a batch. Check listeners on `*`, which now receive more events.

## A paused queue is paused on every connection

### What changed

`pauseQueue()`, `buddy queue:pause` and the circuit breaker stopped only database workers. Redis, SQS and memory workers went on taking jobs from the paused queue, and their jobs did not count for the breaker. Now all of them stop until the queue is resumed, and all of them count.

### Who is affected

Apps with Redis, SQS or memory workers and a `queue_circuit_state` table. A queue on which at least half of the jobs fail for good, ten or more within five minutes, is now paused for five minutes there too.

### Remediate

Listen for `queue:paused` to hear about it, and run `buddy queue:resume --queue=<name>` to go on sooner. [Pausing a Queue](/packages/queue#pausing-a-queue) has the details.

## Verifying the upgrade

Run through this checklist after upgrading:

- `./buddy migrate` — now fails loud on duplicate rows; resolve them as above.
- `./buddy doctor` — runs the `Database`, `Database FKs`, and `Unique indexes` probes, so it now surfaces both orphaned rows and model-declared unique attributes missing their index. The SQL in the [#1952 section](#unique-indexes-are-now-enforced-on-sqlite-1952) remains useful for cleaning up whatever it finds.
- `sqlite3 database/stacks.sqlite "PRAGMA foreign_key_check;"` — expect empty output on a clean, freshly migrated database.
- Anonymous-write spot check: `curl -i -X POST http://localhost:3000/api/<model> -d '{}'` should return `401`.
- Generated list endpoint: `curl -s http://localhost:3000/api/<model> | jq 'keys'` now exposes `current_page` at the top level.
