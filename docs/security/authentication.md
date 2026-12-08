---
title: Authentication
description: What protects sign-in in a Stacks app - how passwords are stored, the lockout after failed attempts, how long tokens and sessions last, passkeys and two-factor sign-in, and what ends a session.
---
# Authentication

This page is about what protects sign-in: how a password is stored, what stops guessing, how long a token works, what a second factor adds, and what signs an account out. To build sign-in into an app, see the [Authentication guide](/guide/auth) and the [auth package](/packages/auth).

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
- **The length rule is 8 to 255 characters.** It is `PASSWORD_MIN_LENGTH` and `PASSWORD_MAX_LENGTH` in `app/password-policy.ts`, a file `buddy make:auth` copies into the app. Registration, a password change and a reset all enforce it, and the change also refuses a new password equal to the current one.

There is no complexity rule and no check against breached passwords yet ([#3604](https://github.com/stacksjs/stacks/issues/3604)).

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
| Idle timeout | none | `idleTimeout`, in milliseconds | |

- **Tokens are stored as SHA-256 hashes.** The database holds nothing that can be presented as a token.
- **A refresh token works once.** Using it revokes it and the access token it came with, and issues a new pair.
- **In a browser the access token is a cookie**, `auth-token`, sent with `HttpOnly` and `SameSite=Lax`. It is `Secure` whenever `APP_URL` is HTTPS or names a host other than the local machine.
- **A token can be limited to abilities.** A token made without any gets `['*']`, every ability. See [Authorization](/security/authorization#token-abilities).
- **The `useAuth` helper keeps a copy in the browser.** `useAuth` from `@stacksjs/browser` also stores the access and refresh tokens in `localStorage`, where a script injected into the page could read them ([#3603](https://github.com/stacksjs/stacks/issues/3603)). A Content-Security-Policy narrows what an injected script can do: see [Encryption](/security/encryption#to-the-browser).

### Idle timeout

By default a session works until its token expires, however long it sits unused. `idleTimeout` ends a session that has not been used for that long:

```ts
// config/auth.ts
idleTimeout: 15 * 60_000, // 15 minutes
```

`buddy compliance:check` fails its `idle-timeout` check when this is not set, and also when it is longer than 60 minutes under SOC 2 or 30 minutes under HIPAA. Neither standard names a number. Those are the limits the check holds an app to. The compliance profile does not set an idle timeout for you yet ([#3602](https://github.com/stacksjs/stacks/issues/3602)).

### What signs an account out

- **Signing out** revokes the token pair it was made with.
- **Changing the password** signs out every other session and token, keeps the one that made the change, and emails the account holder.
- **Resetting the password** signs out all of them.
- Both also cancel what was pending for the account: reset links, magic links and two-factor challenges. A token issued before the password changed is refused even if a revocation was missed.

An account cannot be disabled yet ([#3605](https://github.com/stacksjs/stacks/issues/3605)).

### API keys

An API key is a long-lived credential for a server or a script. Only its SHA-256 hash is stored. A key does not expire unless it was given an expiry, and it can be scoped, rotated with an overlap, and revoked. A maximum lifetime for every key is not enforced yet ([#3607](https://github.com/stacksjs/stacks/issues/3607)).

## Second factors

An account can add either kind, and both at once.

**Two-factor sign-in** asks for a code from an authenticator app after the password.

- The secret is encrypted with the app key before it is stored.
- A code works once: the step it belongs to is recorded, and the same code is refused a second time.
- Turning it on gives the account 10 recovery codes. Each works once, and only their hashes are stored.

**Passkeys** replace the password with a key held by the device.

- Every ceremony requires user verification, so the device asks for a fingerprint, a face or its PIN.
- The signature counter must increase, which catches a copied authenticator.

A second factor is each account's choice today. Nothing in `config/auth.ts` can require one, for everyone or for a role ([#3601](https://github.com/stacksjs/stacks/issues/3601)), so `buddy compliance:check` reports `mfa` as a check for a person. Until then, [`buddy access:review`](/compliance/access-reviews) lists each account with its second factors, and names the ones that have none.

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

Sign-ins, failed sign-ins and lockouts are not written as events yet ([#3608](https://github.com/stacksjs/stacks/issues/3608)). The `requests` log, kept while `server.captureRequests` is on, has the requests themselves.

## What an audit asks

| Requirement | SOC 2 | HIPAA | What does it in Stacks |
| --- | --- | --- | --- |
| Each person signs in as themselves | CC6.1 | 164.312(a)(2)(i), 164.312(d) | one account for each email address, and a password, passkey or link that proves it |
| Passwords are protected and have rules | CC6.1 | 164.308(a)(5)(ii)(D) | bcrypt or argon2id hashes, the length rule, the lockout |
| An unused session ends | CC6.1 | 164.312(a)(2)(iii) | `idleTimeout` |
| Sign-in needs more than a password | CC6.1 | 164.312(d) | two-factor sign-in and passkeys, not yet enforceable |
| Sign-in attempts are watched | CC7.2 | 164.308(a)(5)(ii)(C) | the lockout; events are not recorded yet |

`buddy compliance:evidence` writes these settings to `authentication.json`: the idle timeout, the session and token lifetimes, the session cookie's flags, the sign-in methods, the reset link's lifetime, the length rule and how a password is hashed. See [Compliance Evidence](/compliance/evidence).
