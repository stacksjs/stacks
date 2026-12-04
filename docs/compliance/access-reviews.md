---
title: Access Reviews
description: Check who can sign in to your app and what each account can do. buddy access:review lists every account with its roles, permissions, second factors and last sign-in.
---
# Access Reviews

SOC 2 and HIPAA both expect a person to check, on a schedule, that everyone who can sign in still should, with no more access than they need. Auditors usually ask for a review every quarter and for evidence that it happened. `buddy access:review` gives the reviewer the list.

```bash
./buddy access:review                                       # a table, and the accounts to look at first
./buddy access:review --csv > access-review-2026-q4.csv     # for a spreadsheet and the evidence folder
./buddy access:review --json                                # for scripts
```

```text
Access review of 4 accounts, 2026-12-04T17:00:00.000Z

  ID  EMAIL                   ROLES    DIRECT PERMISSIONS  MFA              LAST SIGN-IN
   1  ada@example.com         admin    -                   totp, 1 passkey  2026-12-03
   2  grace@example.com       editor   billing.refund      2 passkeys       2026-11-28
   3  contractor@example.com  support  -                   none             2026-07-01
   4  new.hire@example.com    -        -                   none             never

2 accounts have no second factor.
1 account has never signed in.
1 account has not signed in for more than 90 days.
```

The command only reads. Removing a role or an account is the reviewer's decision.

## What each column means

| Column | What it shows |
| --- | --- |
| `id`, `email`, `name` | The account. A soft-deleted account is left out, because it cannot sign in. |
| `roles` | Roles given with `assignRole`. A role on a guard other than `web` is shown with its guard, as `support (api)`. |
| `direct_permissions` | Permissions given to the account itself with `givePermission`. Permissions that come from a role are not repeated here. Each one is an exception a reviewer should be able to explain. |
| `totp` | Two-factor sign-in with an authenticator app is on. |
| `passkeys` | How many passkeys the account has registered. |
| `last_login_at` | The last time the account signed in. See below for what counts. Empty, or `never` in the table, when it has not signed in since the column was added. |
| `disabled` | `false` for every account for now. Stacks cannot disable an account yet ([#3605](https://github.com/stacksjs/stacks/issues/3605)). |
| `created_at` | When the account was created. |

In a CSV, a value that starts with `=`, `+`, `-` or `@` gets a leading `'`. A display name is typed by the account holder, and the file is opened by a reviewer, so a spreadsheet shows such a name instead of running it as a formula.

## What counts as a sign-in

Stacks stamps `users.last_login_at` each time a sign-in gives someone a session:

- a password, or the second factor after it when two-factor sign-in is on (the password step alone does not count)
- a passkey, by either passkey route
- a magic link
- a social sign-in, once the browser redeems its handoff code
- registration, which signs the new account in
- `Auth.login`, `Auth.loginUsingId` and `SessionAuth.login` called from your own code

These do not count: refreshing a token, a request that carries an existing session, impersonation, API keys, OAuth tokens issued to other apps, and the debugbar's "Sign in as", where a developer acts as the user.

A sign-in that fails or is rolled back leaves no stamp. The column is one of the `users` columns Stacks adds itself when `buddy migrate` runs. An app that has not migrated since upgrading still signs people in, logs one warning that the column is missing, and records nothing until it is there.

If your app has its own sign-in route, either sign the user in with `Auth.loginUsingId(id)`, which records the sign-in, or call `recordSignIn(userId)` from `@stacksjs/auth` once you have issued the credential. When the person signing in is not the user, pass `{ recordSignIn: false }` to `loginUsingId`.

## Running a review

1. Export the production list. `NODE_ENV` picks the env file, so this reads the production database:

   ```bash
   NODE_ENV=production ./buddy access:review --csv > access-review-2026-q4.csv
   ```

2. Start with the accounts in the findings: no second factor, never signed in, or not signed in for more than 90 days.
3. For every account, confirm the person still needs access, and that each role and direct permission fits what they do. Remove what is not needed.
4. Keep the CSV with the reviewer's name, the date and the changes made. That record is the evidence an auditor asks for.

`buddy compliance:check` lists this as a manual check, `access-review`, mapped to SOC 2 CC6.2 and CC6.3 and HIPAA 164.308(a)(4)(ii)(C). See [Compliance Check](/guide/buddy/compliance).

## In code

The command prints what `accessReview()` returns, so a script or another tool gets the same data:

```ts
import { accessReview } from '@stacksjs/auth'

const review = await accessReview()
// {
//   version: 1,
//   generatedAt: '2026-12-04T17:00:00.000Z',
//   users: [{ id, email, name, roles, directPermissions, mfa: { totp, passkeys }, lastLoginAt, disabled, createdAt }],
// }
```

- Roles and permissions are read through the RBAC store, so an app that replaced it with `setRbacStore` is reviewed against its own store.
- Only the columns above are read from `users`. A password hash or a two-factor secret is never loaded.
- `version` changes only when a field changes meaning or goes away.

## What it does not cover

- Team roles from `config.auth.teams` are per team and are not in the list yet.
- Sign-ins from before `last_login_at` existed are not known.
- It lists the app's own accounts. Access to your AWS account, GitHub organization, database servers and other vendors needs its own review.
