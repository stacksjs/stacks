---
title: Authentication
description: What protects sign-in in a Stacks app - how passwords are stored and what a new one must meet, the lockout after failed attempts, how long tokens and sessions last, passkeys and two-factor sign-in and who must have one, and what ends a session.
---
# Authentication

This page is about what protects sign-in: how a password is stored and what a new one must meet, what stops guessing, how long a token works, what a second factor adds and who must have one, and what signs an account out. To build sign-in into an app, see the [Authentication guide](/guide/auth) and the [auth package](/packages/auth).

## Passwords

A password is stored as a hash, never as text. The default is bcrypt at cost 12:

```ts
// config/hashing.ts
import type { HashingConfig } from '@stacksjs/types'

export default {
  driver: 'bcrypt', // or 'argon2id'
  rehashOnLogin: true,
  bcrypt: { rounds: 12 },
  argon2: { memory: 65536, time: 2 },
} satisfies HashingConfig
```

- **Raising the cost reaches every account.** With `rehashOnLogin` on, a sign-in with the right password stores it again when the old hash does not match the configured driver and cost. So each account moves to the new settings the next time it signs in.
- **Registration hashes with bcrypt**, whatever the driver. Under `argon2id`, a new account's hash is replaced at its first sign-in. A password change and a password reset use the configured driver straight away.
- **Every password has 8 to 255 characters.** The default actions declare that range for the field with `PASSWORD_MIN_LENGTH` and `PASSWORD_MAX_LENGTH` in `app/password-policy.ts`, a file `buddy make:auth` copies into the app. The [password policy](#password-policy) can ask for more. A password change also refuses a new password equal to the current one, with or without a history.

### Password policy

What a new password must meet, at registration, a reset and a change:

```ts
// config/auth.ts
export default {
  passwordPolicy: {
    minLength: 12,  // characters, 8 to 255
    breached: true, // not a password from a known data breach
    history: 5,     // and none of the account's last 5, the current one included
  },
}
```

Left unset, each setting follows the [compliance profile](/compliance/profile): 12 characters, the breach check and a history of 5 under `soc2` and `hipaa`, and 8 characters, no check and no history without a profile. A value set here wins, `false` and `0` included. A setting that cannot be read, such as `minLength: 6` or a misspelt `minLenght`, throws where it is read rather than weaken the policy, and `buddy compliance:check` says why.

- **Length** is counted in characters as a person counts them, so an emoji is one, as NIST SP 800-63B asks.
- **The breach check** asks a range service whether the password has appeared in a known data breach. It sends the first 5 characters of the password's SHA-1 hash, and nothing else: not the password, not the rest of its hash, not the account. The service answers with every hash it knows under that prefix, padded so the answer's size gives nothing away, and the app makes the match itself. `breached: true` asks `api.pwnedpasswords.com`, the free Pwned Passwords service. `breached: { endpoint, timeout }` asks a range service of your own (HTTPS, or HTTP on the same machine) and sets how many milliseconds to wait, 3000 by default.
- **When the range service cannot answer** in time, answers with an error or answers with something else, the password is accepted and a warning is logged. A breach list that cannot be reached does not stop sign-ups and resets.
- **The history** refuses the account's last `history` passwords, the current one included. The hashes a change or a reset replaced are kept in `password_histories`, only as many as the history needs, and deleted when the history shrinks or the account is erased. `buddy migrate` creates the table.
- **The history is compared only after the person has shown they may set the password**: the current password for a change, a working link for a reset. Compared earlier, the answer would tell anyone whether a guess was one of the account's passwords.

A refused password answers `422` with the rule's own message, such as *Password must be at least 12 characters.*, in `message` and `errors.password`. A refused reset does not use the link up and does not count toward the reset limit: the person chooses another password and sends the form again. The sign-up and reset pages ask for the policy's length before the form is sent.

`register()`, the reset link and `changePassword()` in `@stacksjs/auth` enforce the policy, so an action of your own that calls them is held to it too. `passwordPolicy()` returns the policy in force, and `passwordProblem(password)` checks a password's length and the breach check without an account.

There is no rule that a password mix letters, digits and symbols. NIST SP 800-63B advises against one: a longer password and the breach check do more.

### Reset links

A reset link works for 60 minutes and once. Its token is 32 random bytes, stored as a hash, and deleted when it is used. An address has one outstanding link at a time and can ask for another after 60 seconds.

```ts
// config/auth.ts
passwordReset: {
  expire: 60,   // minutes a link works
  throttle: 60, // seconds between requests for one address
},
```

An unknown address gets the same answer as a known one, so the form does not say who has an account.

## Failed sign-ins

Five failed sign-ins for an address lock it for 15 minutes. While it is locked, the right password is refused too, and a successful sign-in before the lock resets the count. The same rule guards the two-factor step and the current-password prompt of a password change.

On top of that, each of the framework's auth routes has a request limit of its own for each IP address: 5 a minute for `/login`, 3 a minute for `/register`, and so on.

The count is kept in Redis when `config/cache.ts` uses the Redis driver, and in the memory of each server process otherwise. With several servers and no Redis, each one counts on its own, so an attacker gets five attempts on every server. Use Redis for the cache when the app runs on more than one.

`rateLimit.scale` in `config/security.ts` multiplies every one of these limits, the lockout's five included, and `STACKS_RATE_LIMIT_SCALE` overrides it. It is there for a test suite that signs in often. Keep it at 1 in production.

## Tokens and sessions

A sign-in issues an access token and a refresh token.

| | Default | Setting in `config/auth.ts` | Environment |
| --- | --- | --- | --- |
| Access token | 1 hour | `tokenExpiry`, in milliseconds | `AUTH_TOKEN_EXPIRY` |
| Refresh token | 30 days | `refreshTokenExpiry`, in milliseconds | `AUTH_REFRESH_TOKEN_EXPIRY` |
| Idle timeout | none, 15 minutes under a [compliance profile](/compliance/profile) | `idleTimeout`, in milliseconds | |
| Session lifetime | none, 12 hours under a compliance profile | `sessionLifetime`, in milliseconds | |

- **Tokens are stored as SHA-256 hashes.** The database holds nothing that can be presented as a token.
- **A refresh token works once.** Using it revokes it and the access token it came with, and issues a new pair.
- **In a browser the access token is a cookie**, `auth-token`, sent with `HttpOnly` and `SameSite=Lax`. It is `Secure` whenever `APP_URL` is HTTPS or names a host other than the local machine.
- **A token can be limited to abilities.** A token made without any gets `['*']`, every ability. See [Authorization](/security/authorization#token-abilities).
- **The `useAuth` helper keeps a copy in the browser.** `useAuth` from `@stacksjs/browser` also stores the access and refresh tokens in `localStorage`, where a script injected into the page could read them ([#3603](https://github.com/stacksjs/stacks/issues/3603)). A Content-Security-Policy narrows what an injected script can do: see [Encryption](/security/encryption#to-the-browser).

### Automatic logoff

Without settings, a session works until its tokens expire, and a browser that keeps refreshing stays signed in for good. Two limits end a session on its own:

- **The idle timeout** ends a session nobody has used for that long. Every request the access token signs in counts as use. A refresh does not, so a browser that slept through the timeout cannot refresh its way back in: the refresh is refused and the pair is revoked.
- **The session lifetime** ends a session that long after sign-in, however busy it is. The start of the session carries over each refresh, every refresh issues tokens that expire by its end, and a refresh after the end is refused. It also caps browser sessions and database sessions. A token issued without a refresh token, such as an API token with an expiry of its own, is not a session, so the lifetime leaves it alone.

A remember-me cookie signs a person back in without a password, which would undo both limits. `rememberMe: false` stops it: the cookie no longer signs anyone in, and a sign-in that asks to be remembered does not set one.

All three are off without a [compliance profile](/compliance/profile). With one, a session ends after 15 minutes unused or 12 hours after sign-in, and remember-me cookies are off. A value set in `config/auth.ts` wins either way, `0` and `true` included:

```ts
// config/auth.ts
idleTimeout: 15 * 60_000,          // a session unused for 15 minutes ends
sessionLifetime: 12 * 60 * 60_000, // every session ends 12 hours after sign-in
rememberMe: false,                 // and no cookie signs the person back in
```

Sessions from before an upgrade start counting their lifetime at their next refresh. That needs the `session_started_at` column on `oauth_refresh_tokens`, which `buddy migrate` adds.

#### What the person sees

The API answers a request from a session that ended this way with a 401 that says why. Its `details.sessionEnded` is `idle` or `lifetime`, and its message reads like "You were signed out after 15 minutes without activity. Sign in again to continue."

- The `useAuth` helper passes `ended` and `message` to `onSessionExpired`, and its guard sends the browser to `/login?signed_out=idle` or `/login?signed_out=lifetime`.
- A page behind the `auth` page middleware sends the visitor to the sign-in page with the same `signed_out` value.
- The dashboard's sign-in page reads `signed_out` and says why the person has to sign in again.

Any other refusal, such as a wrong token or one revoked by signing out, gets the plain 401.

#### What `compliance:check` holds an app to

`buddy compliance:check` reports the values that apply, the profile's included:

- `idle-timeout` fails when no idle timeout applies, and also when it is longer than 60 minutes under SOC 2 or 30 minutes under HIPAA.
- `session-lifetime` fails when no session lifetime applies, and also when it is longer than 24 hours, the limit NIST SP 800-63B-4 recommends for its middle assurance level.

Neither SOC 2 nor HIPAA names a number. The profile's 15 minutes and 12 hours are what NIST SP 800-63B-4 asks of its highest assurance level.

### What signs an account out

- **Signing out** revokes the token pair it was made with.
- **Changing the password** signs out every other session and token, keeps the one that made the change, and emails the account holder.
- **Resetting the password** signs out all of them.
- Both also cancel what was pending for the account: reset links, magic links and two-factor challenges. A token issued before the password changed is refused even if a revocation was missed.
- **Disabling the account** signs out all of them, revokes its API keys, and refuses every sign-in until it is enabled again. See [Offboarding](/security/authorization#offboarding).

### When the database fails

A database that fails for a moment, such as a locked SQLite file or a database server that is restarting, signs nobody out:

- **Recording use is best effort.** A token records its last use, and a database session its activity, as requests come in. When that write fails, the request goes on signed in, the old value stays, and the log gets a warning. The idle timeout counts from the last use that was written, so a database that never takes the write ends the session at the timeout rather than keeping it open.
- **A refusal does not wait for its cleanup.** An idle token is refused when revoking it fails, and an idle or expired database session when deleting it fails. The next request that presents it tries again.
- **A lookup that cannot read is not an answer.** A page behind the `auth` page middleware, and a page of the production dashboard, answers 503 with a page that asks for a reload, instead of sending a visitor who may be signed in to the sign-in page. A `guest` page is shown. An API request gets a 500 instead of a 401, so the `useAuth` helper keeps its session. A page server of your own can answer the same way with `uncheckedSignInResponse()` from `@stacksjs/auth`. Without a `sessions` table, nobody is signed in by a database session.

### API keys

An API key is a long-lived credential for a server or a script. Only its SHA-256 hash is stored. A key can be scoped, rotated with an overlap, and revoked.

`apiKeys.maxLifetime` in `config/auth.ts` sets the longest a key may live from when it is made, in milliseconds. It is 90 days under a compliance profile and unset without one, so a key made without an expiry never expires.

```ts
// config/auth.ts
export default {
  apiKeys: { maxLifetime: 30 * 24 * 60 * 60_000 }, // 30 days
  // apiKeys: { maxLifetime: false }, // no maximum, under a profile too
}
```

Under a maximum:

- **A key made without an expiry is given one**, the maximum after it is made. `buddy make:api-key` prints it.
- **A later expiry is refused.** `createApiKey()` throws an `ApiKeyLifetimeError`, and no key is made.
- **An expiry can be brought forward**, but `updateApiKey()` will not remove it or move it past the maximum.
- **A rotation keeps within it.** The replacement keeps the old key's expiry, or expires the maximum from now if that is sooner. With `overlapSeconds`, the old key works for the overlap as before.
- **Keys made earlier keep working.** `buddy compliance:check` counts them and fails `api-key-lifetime` while any never expires or outlives the maximum. Rotate each one to bring it within the maximum, and revoke any that nothing uses.

A key made by `buddy make:hq-service` expires too, so rotate it before it does.

A value that is not a whole number of milliseconds up to 100 years, or `false`, throws where it is read. No key is made under a maximum nobody meant.

## Second factors

An account can add either kind, and both at once.

**Two-factor sign-in** asks for a code from an authenticator app after the password.

- The secret is encrypted with the app key before it is stored.
- A code works once: the step it belongs to is recorded, and the same code is refused a second time.
- Turning it on gives the account 10 recovery codes. Each works once, and only their hashes are stored.

**Passkeys** replace the password with a key held by the device.

- Every ceremony requires user verification, so the device asks for a fingerprint, a face or its PIN.
- The signature counter must increase, which catches a copied authenticator.

### Requiring a second factor

`mfa.required` in `config/auth.ts` says who must have one:

```ts
// config/auth.ts
export default {
  mfa: { required: true }, // every account
  // mfa: { required: { roles: ['admin'] } }, // the holders of these roles
}
```

Left unset, it follows the [compliance profile](/compliance/profile): every account under `soc2` and `hipaa`, and none without a profile. `false` turns it off, under a profile too. Any other value, such as `'yes'` or `{ role: 'admin' }`, throws where it is read rather than require nothing: signed-in requests fail until it is fixed, and `buddy compliance:check` says why.

Either kind counts: an authenticator app or a passkey.

An account that must have one and has none still signs in, and is sent to set one up:

- A sign-in with a password, a sign-in link or a provider answers with `mfa_enrollment_required: true`, and so does `/register`. The default pages then open `/two-factor/setup`, and go on to where they were headed once a factor is set up.
- Until then the account reaches only setting up a factor, `/me` and signing out. Any other route answers `403` with `details: { mfaEnrollmentRequired: true, enroll: '/two-factor/setup' }`, and a page behind the `auth` middleware redirects to `/two-factor/setup`.
- A route of your own that such an account must reach names `auth:enrolling` in place of `auth`. It still needs a signed-in account.
- Roles are read on each request, so an account given a role that must have a second factor is sent to set one up on its next request.

An account whose only second factor is a passkey signs in with the passkey. A password, sign-in link or provider sign-in for it answers `403` with `requires_passkey: true` and the message *This account signs in with its passkey.*, which the sign-in page shows above its **Sign in with a passkey** button. A password proves one factor; a passkey sign-in, which has the device ask for a fingerprint, a face or its PIN, proves two.

The dashboard's list of users has a **Two-Factor** column: what each account has set up, and **Required, Not Set Up** for an account that must have a factor and has none.

`buddy compliance:check` reports this as `mfa`. It passes when every account must have a second factor, is a check for a person when only some roles must, and fails when no account must or the setting cannot be read. [`buddy access:review`](/compliance/access-reviews) lists each account with its second factors.

## Requiring a new password

A password someone else set, for a colleague's new account or after a support call, is known to two people. Ask the account for its own:

```bash
./buddy user:add colleague@example.com --role admin --verified --must-change-password
./buddy user:require-password-change colleague@example.com   # an account that exists
```

```ts
import { passwordChangePending, requirePasswordChange } from '@stacksjs/auth'

await requirePasswordChange(user.id) // false when there is no such account
await passwordChangePending(user.id) // true until it has chosen one
```

The password it has still signs in, and then:

- The sign-in answers with `password_change_required: true`, and the default pages open `/password/change`, which goes on to where they were headed afterwards.
- Until it has a new password the account reaches only `PUT /me/password`, `/me` and signing out. Any other route answers `403` with `details: { passwordChangeRequired: true, change: '/password/change' }`, and a page behind the `auth` middleware redirects there. A session that is already open is held from its next request.
- A route of your own that such an account must reach names `auth:changing-password` in place of `auth`.
- `changePassword()` and a password reset lift it, in the transaction that stores the new password. The old password is refused as the new one.
- When a second factor is due as well, the password comes first.

`users.password_change_required_at` holds it, added by `buddy migrate`. API keys the account owns are not affected.

## Other ways to sign in

- **Magic links** are off by default. When on, a link works for 15 minutes and once, and an address has one outstanding link at a time.
- **Social sign-in** ends by handing the browser a code that lives 60 seconds and works once, which it exchanges for a session. The tokens never appear in a URL.
- **Email verification** links work for 60 minutes and once. A route that names the `verified` middleware answers 403 until the address is verified.

## What is recorded

| What | Where | Notes |
| --- | --- | --- |
| The last sign-in of each account | `users.last_login_at` | Shown by `buddy access:review`. See [what counts as a sign-in](/compliance/access-reviews#what-counts-as-a-sign-in). |
| Changes a person makes to their own account | the `activities` feed | Password and email changes, two-factor turned on or off, recovery codes regenerated, passkeys added or removed, sessions revoked, social accounts linked or unlinked. |
| Support access to an account | `auth_privileged_audits`, a hash chain | The start, each request and the end of an impersonation session, with the reason given. See [Audit Logging](/compliance/audit-logging). |
| Sign-ins, refused sign-ins and sign-outs, and changes to passwords, second factors, passkeys, roles, permissions, tokens and API keys | `security_events`, a hash chain | Who, the account, the address and user agent, and the request. On under a compliance profile, or with `securityEvents: true` in `config/auth.ts`. See [Security events](/compliance/audit-logging#security-events). |

The `requests` log, kept while `server.captureRequests` is on, has the requests themselves.

## What an audit asks

| Requirement | SOC 2 | HIPAA | What does it in Stacks |
| --- | --- | --- | --- |
| Each person signs in as themselves | CC6.1 | 164.312(a)(2)(i), 164.312(d) | one account for each email address, and a password, passkey or link that proves it |
| Passwords are protected and have rules | CC6.1 | 164.308(a)(5)(ii)(D) | bcrypt or argon2id hashes, the lockout, and the [password policy](#password-policy): 12 characters, the breach check and none of the last 5 under a compliance profile |
| An unused session ends | CC6.1 | 164.312(a)(2)(iii) | `idleTimeout`, 15 minutes under a compliance profile |
| A session ends a fixed time after sign-in | CC6.1 | 164.312(a)(2)(iii) | `sessionLifetime`, 12 hours under a compliance profile, with remember-me cookies off |
| Sign-in needs more than a password | CC6.1 | 164.312(d) | `mfa.required`, every account under a compliance profile: an authenticator app or a passkey |
| A credential for a program does not live forever | CC6.1, CC6.2 | 164.312(a)(1) | [`apiKeys.maxLifetime`](#api-keys), 90 days under a compliance profile |
| Sign-in attempts are watched | CC7.2 | 164.308(a)(5)(ii)(C) | the lockout, and `security_events` |

`buddy compliance:evidence` writes these settings to `authentication.json`: the idle timeout, the session lifetime, whether remember-me cookies work, the session and token lifetimes, the session cookie's flags, the sign-in methods and who must have a second factor, the reset link's lifetime, the password policy and what its breach check sends, how a password is hashed, and the longest an API key may live with the keys in use. `buddy compliance:check` reports the policy as `password-policy` and the API keys as `api-key-lifetime`. See [Compliance Evidence](/compliance/evidence).
