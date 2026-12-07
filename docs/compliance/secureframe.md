---
title: Secureframe
description: Send Secureframe the accounts that can sign in to your app and the evidence files its tests keep asking for. buddy compliance:sync secureframe pushes both, and runs daily once it is set up.
---
# Secureframe

Secureframe checks most SOC 2 and HIPAA controls through its integrations with your cloud account and GitHub. Two things it cannot read from those: who can sign in to the app itself, and the tests it keeps manual (session timeout, encryption in transit, log retention, backups), which want a fresh upload every few months. `buddy compliance:sync secureframe` sends both:

- **Accounts.** Every account that can sign in, pushed to a Secureframe custom connection as personnel accounts. They feed its User Access Reviews and its check that people who left have no active account.
- **Evidence.** A fresh [evidence bundle](/compliance/evidence), with each file you map attached to its Secureframe test.

```bash
./buddy compliance:sync secureframe --dry-run   # what it would send, sending nothing
./buddy compliance:sync secureframe             # send it
./buddy compliance:sync secureframe --json      # step by step, for scripts
```

```text
Secureframe sync

  SENT  accounts             42 accounts to custom connection 0b5f6a3e-6f0e-4a8e-9a43-0d6c2b7e1f10, schema stacks_users.
  SENT  removed accounts     1 account deactivated: 17.
  SENT  authentication.json  as authentication-2026-12-07.json to test "Session timeout".
  SENT  transport.json       as transport-2026-12-07.json to test "Encryption in transit for web application(s)".

The evidence bundle this run collected is kept in storage/compliance/evidence/2026-12-07T05-30-00Z.
Done.
```

The API key needs API access on your Secureframe plan. Custom connections, which take the accounts, also need the Complete plan and Secureframe's early access program; evidence uploads work without them.

## Set it up

### 1. The API key

In Secureframe, open Company settings, API keys, and create a key for a user whose role can view tests, upload test evidence and push data to custom integrations. The secret is shown once. Put both in the production env file, encrypted, and read from standard input so the secret stays out of your shell history:

```bash
pbpaste | ./buddy env:set SECUREFRAME_API_KEY --stdin --file .env.production
pbpaste | ./buddy env:set SECUREFRAME_API_SECRET --stdin --file .env.production
```

`config/compliance.ts` reads them:

```ts
import type { ComplianceConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

export default {
  profile: 'soc2',

  secureframe: {
    apiKey: env.SECUREFRAME_API_KEY,
    apiSecret: env.SECUREFRAME_API_SECRET,
    connectionId: env.SECUREFRAME_CONNECTION_ID,
    vendorName: 'My App',
    // Each file to the key or id of your Secureframe test.
    tests: {
      'authentication': 'session_timeout',
      'transport': '5d0b6f5e-1c1a-4f0e-8f3e-2a9c1b7d4e02',
      'retention': 'audit_log_retention',
    },
  },
} satisfies ComplianceConfig
```

With only the key and secret set, a sync is a dry run: it reads the accounts and says what it would send, and makes no request. It starts sending once you map a connection or a test.

### 2. Accounts

Set up a custom connection in Secureframe for the app and put its ID in `SECUREFRAME_CONNECTION_ID`. The first sync creates the schema it sends under, `stacks_users` (set `schemaSlug` to change it). Secureframe then asks you to define that schema: choose personnel accounts and make `id` the primary ID. Until it is defined, Secureframe keeps the data without processing it.

Each account is sent as:

| Field | Value |
| --- | --- |
| `id` | The user's id in the app, as a string. |
| `email` | The user's email address. |
| `active` | `true` for every account that can sign in. |
| `admin` | Whether the account holds the app's administrator role, `auth.adminRole` (`admin` on the `web` guard by default). |
| `roles` | Its role names, comma-separated. |
| `two_factor_enabled` | Whether it has an authenticator app or a passkey, as [`buddy access:review`](/compliance/access-reviews) counts a second factor. |

Nothing else about an account is pushed: no names, passwords, sessions or two-factor secrets. (`access-review.json`, if you map it as evidence, holds names and email addresses, as the bundle on disk does.)

Secureframe keeps the last state it was sent for each account, so an account deleted from the app would stay active there. Set `vendorName` to the vendor name the connection was set up with, and each sync also lists the accounts Secureframe holds as active for that vendor and deactivates the ones the app no longer has. If the app reports no accounts at all while Secureframe holds some, nothing is deactivated and the step fails: that is far more likely the wrong database than everyone leaving at once.

### 3. Evidence

Map each bundle file you want sent to a Secureframe test, by the test's key or its id (`GET /tests` in the Secureframe API lists both). Each file fits the tests about:

| File | Attach it to the test for |
| --- | --- |
| `compliance-check.json` | Any test the report's checks cover, as supporting evidence. |
| `authentication.json` | Session timeout, password requirements, multi-factor authentication. |
| `transport.json` | Encryption in transit for web applications. |
| `access-review.json` | User access reviews, when you do not push accounts through a custom connection. |
| `backups.json` | Database backups and backup restore testing. |
| `audit-log.json` | Logging for web applications. |
| `retention.json` | Audit log retention. |

A sync collects a new bundle exactly as [`buddy compliance:evidence`](/compliance/evidence) does, keeps it in `storage/compliance/evidence/<time>/` with the same permissions, and attaches each mapped file named for the day it was collected, such as `transport-2026-12-07.json`, with that day as the activity's completion date. Every file in it says it was collected by `buddy compliance:sync secureframe`. A file that could not be collected, such as `transport.json` when the URL did not answer, is never attached: that step fails and says why.

`--url` and `--profile` work as they do for `buddy compliance:evidence`.

## Daily

Where the app is deployed (`APP_ENV` set to anything but `local`, `dev`, `development`, `test` or `testing`), the scheduler runs `buddy compliance:sync secureframe` every day at 05:30, after the night's backup and restore test, once the key and secret are set. A developer's machine never syncs on its own. Set `schedule: false` to turn the daily run off, or run the command from `app/Scheduler.ts` at a time of your own and the framework leaves it to you.

## Exit codes

| Code | When |
| --- | --- |
| `0` | Nothing failed: each step sent what it had to or was not set up, or it was a dry run. |
| `1` | A step failed. Each one says why; the others still ran. |
| `9` | The config cannot be acted on: a key without its secret, a region other than `us` or `uk`, an `apiUrl` that is not HTTPS, a file name that is not in the bundle, or a sync with something mapped and no key. |

## Settings

| Setting | Default | |
| --- | --- | --- |
| `apiKey`, `apiSecret` | unset | From `SECUREFRAME_API_KEY` and `SECUREFRAME_API_SECRET`. Nothing is sent without both. |
| `region` | `'us'` | `'uk'` for an account on `api-uk.secureframe.com`. |
| `apiUrl` | the region's | A proxy in front of the API. HTTPS only, unless it is on the same machine, because the key goes with every request. |
| `connectionId` | unset | From `SECUREFRAME_CONNECTION_ID`. Unset: accounts are not sent. |
| `schemaSlug` | `'stacks_users'` | The schema the accounts are sent under. |
| `vendorName` | unset | The connection's vendor name in Secureframe. Unset: removed accounts are not deactivated. |
| `tests` | `{}` | Bundle file (without `.json`) to Secureframe test key or id. |
| `schedule` | `true` | `false` stops the daily run. |

## How it talks to Secureframe

- Every request carries `Authorization: <key> <secret>` and goes to the region's API over HTTPS. The file bytes go straight to the storage URL Secureframe hands out for each upload, with only the headers it names, and that URL never sees the key.
- Secureframe allows 500 requests a minute. A `429` is waited out as its `Retry-After` asks, or with a backoff that doubles from one second, up to six tries.
- Accounts go 500 to a request. Listings are read 100 at a time, and Secureframe stops a listing at 10,000 records: with more active accounts than that for your vendor, the removed accounts step deactivates what it could compare and fails, saying so.

## What it does not cover

- It has been built and tested against a local stand-in made from Secureframe's published API reference (dated version 2023-10-18), not against a live Secureframe account. Run it with `--dry-run` first, then once by hand, and check the result in Secureframe before relying on the daily run.
- Custom connections are in Secureframe's early access program, and Secureframe says their details may change.
- Defining the `stacks_users` schema, and choosing which test each file goes to, are done in Secureframe by a person.
- Disabling an account without deleting it is not supported yet ([#3605](https://github.com/stacksjs/stacks/issues/3605)), so every account the app has is sent as active.
