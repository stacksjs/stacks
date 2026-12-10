---
title: Audit Logging
description: Stacks keeps its audit tables, security events included, as hash chains, so an edited or deleted audit row shows. Verify, export and prune them with the buddy audit-log commands.
---
# Audit Logging

SOC 2 (CC7.2) and HIPAA (164.312(b)) expect a record of who changed what, and an auditor will ask how you know nobody changed that record. Stacks writes three audit tables and keeps each one as a hash chain. Every row carries a hash of its own values and of the row before it. A row that is edited, deleted or slipped in afterwards breaks the chain at that row, and `buddy audit-log:verify` says which one.

```bash
./buddy audit-log:verify                                                   # check every chain in the database
./buddy audit-log:export --from 2026-10-01 --to 2027-01-01 --out audit-2026-q4.jsonl
./buddy audit-log:verify --file audit-2026-q4.jsonl                        # check an export, without the database
./buddy audit-log:prune                                                    # delete rows past the retention window now
```

```text
model_audits: ok, 18204 rows checked from 1 to 18204. Head 18204 9f2c...e41a
auth_privileged_audits: ok, 312 rows checked from 1 to 312. Head 312 07bd...c3f0
security_events: ok, 4410 rows checked from 1 to 4410. Head 4410 3b9e...a7d2

A chain proves its rows link up. Keep each head hash somewhere outside this database, so a rewrite of a whole chain shows too.
```

The real output prints each head hash in full: 64 hex characters.

## What is recorded

| Table | Written by | One row for each |
| --- | --- | --- |
| `model_audits` | the `useAudit` model trait and the `audit.reads` model option | creates, updates and deletes with old and new values, or generated API and dashboard model show and index reads with record IDs. Both record the actor, client IP address, user agent and request ID. |
| `auth_privileged_audits` | support access (impersonation) and `recordPrivilegedAccess()` from `@stacksjs/auth` | start, access and end of a support session, and each platform operation recorded before protected data is released |
| `security_events` | the sign-in, account and access paths, while `auth.securityEvents` is on | sign-in, refused sign-in, sign-out, password and email change, second factor and passkey change, role and permission change, and token and API key created or revoked. See [Security events](#security-events) |

With a compliance profile, the default `User`, `PersonalAccessToken` and `ApiKey` models use `useAudit: { transactional: true }`. The framework's role and permission catalogue, personal access token and API key services write to the same trail. If the audit write fails, the corresponding identity write rolls back. `auth.identityAudit` in `config/auth.ts` overrides the profile default.

Add `useAudit: true` to the traits of other models whose changes an auditor will ask about. Choose `useAudit: { transactional: true }` when a failed audit must also fail the write. `buddy compliance:check` fails its `audit-trail` check when an account model has neither `useAudit` nor `useActivityLog`. See [Compliance Check](/guide/buddy/compliance).

Run `buddy migrate` to add the request context columns on an existing database. Audit rows written outside an HTTP request have empty context columns. Existing audit hashes remain valid after the migration. New request metadata is included in the hash.

The `activities` feed that `useActivityLog` writes is not a chain. It is a readable feed that the app itself changes: a GDPR erasure anonymizes its rows, for one. Use `useAudit` for evidence.

## Setting it up

`buddy migrate` adds the chain columns (`chain_seq` and `chain_hash`) to each audit table, creates `audit_chains`, which holds each chain's newest position, and adds every row written before the upgrade to its chain, oldest first. `buddy migrate:fresh`, `buddy deploy` and the test database setup do the same. Nothing else changes: the same writes now go into the chain.

Until `buddy migrate` has run, rows are written as before, and `audit-log:verify` reports the table as `not a hash chain yet` and exits 1.

## Security events

SOC 2 (CC7.2) asks you to watch for signs that an account is in the wrong hands, and HIPAA for a record of sign-in attempts (164.308(a)(5)(ii)(C)) and of access (164.312(b)). The framework announces each of these as an event where it happens, and records it in `security_events`:

| Event | Announced when |
| --- | --- |
| `user:logged-in` | someone signs in: with a password on either guard, a session sign-in, a password-grant token, a passkey, a magic link, a second factor, or by signing up |
| `user:login-failed` | a sign-in is refused. `details.reason` says why: `invalid-credentials` (a wrong password, or an address no account has), `invalid-two-factor-code` (a wrong second-factor or recovery code), `locked` (too many attempts), or `disabled` (a sign-in that would otherwise have succeeded, to a [disabled account](/security/authorization#offboarding)) |
| `user:logged-out` | someone signs out. Signing out of every device at once adds `details.everywhere` |
| `user:password-reset` | a password is reset from an emailed link |
| `user:password-changed`, `user:email-changed` | the account settings change the password, or confirm a new address |
| `user:two-factor-enabled`, `user:two-factor-disabled`, `user:recovery-codes-regenerated` | the second factor is turned on or off, or its recovery codes replaced |
| `user:passkey-added`, `user:passkey-removed` | a passkey is added or removed |
| `user:role-assigned`, `user:role-removed`, `user:permission-granted`, `user:permission-revoked` | the RBAC functions in `@stacksjs/auth` change what a user holds: `assignRole()`, `removeRole()`, `syncRoles()`, `givePermission()` and the rest. Granting what is already held, or revoking what is not, records nothing |
| `role:permission-granted`, `role:permission-revoked` | a role gains or loses a permission |
| `user:token-created`, `user:token-revoked` | someone makes a personal access token, or revokes one |
| `api-key:created`, `api-key:revoked` | `createApiKey()`, `revokeApiKey()` or `rotateApiKey()` makes or revokes a key, or disabling its owner revokes it |
| `user:disabled`, `user:enabled` | an account is [disabled](/security/authorization#offboarding), or enabled again, with `buddy user:disable` / `user:enable`, the dashboard, or `disableUser()` / `enableUser()` |

Each row holds:

| Column | What it holds |
| --- | --- |
| `event` | the event, from the table above |
| `user_id` | the account it is about. Empty when it is about none: a sign-in to an address no account has, a change to a role, a key a team owns |
| `actor_id` | who did it: the user signed in, the support agent working in the account (see [what is recorded](/security/authentication#what-is-recorded)), or the user a command or job names with `withTrailActor()` from `@stacksjs/orm/traits/actor`. Signing in, signing out and resetting a password are the account acting for itself. Empty when nobody was signed in, as for a refused sign-in |
| `ip_address` | the client's address, read through your trusted proxies as rate limiting reads it |
| `user_agent` | the client's user agent |
| `request_id` | the request's `X-Request-ID`, the id its response carried, to find it in your logs |
| `details` | the rest of the event as JSON: why a sign-in was refused, which role or permission, the token or key and its name. The account's address is in `users`, so it is left out, except the address a refused sign-in typed and the addresses of an email change |
| `created_at` | when it happened |

### On, off, and the table

A [compliance profile](/compliance/profile) turns recording on. Without one it is off, as before. Set it yourself in `config/auth.ts`, which wins over the profile either way:

```ts
export default {
  securityEvents: true,
} satisfies AuthConfig
```

The events are announced whether recording is on or not, so your own listeners hear them in every app.

`buddy migrate` creates `security_events` with the other auth tables and adds it to the chains. An app that upgrades and has not migrated yet signs in as before, and the log says once that the table is missing.

### Listening and announcing

Listen for any of them as for any other event:

```ts
import { listen } from '@stacksjs/events'

listen('user:login-failed', ({ id, email, reason }) => {
  // alert on a burst of refusals, notify the account holder, ...
})
```

A change your own code makes is recorded the same way. `announceSecurityEvent()` from `@stacksjs/auth` waits for the transaction it is in to commit, and announces nothing if it rolls back; a refused sign-in is announced either way, because it was refused either way. Anything dispatched under one of these names is recorded too:

```ts
import { announceSecurityEvent } from '@stacksjs/auth'

announceSecurityEvent('user:role-assigned', { id: user.id, role: 'billing', guard: 'web' })
```

The default actions announce the password, email, second-factor and passkey changes, and the personal tokens. The functions they call, such as `changePassword()` and `enableTwoFactor()`, announce nothing themselves, so an action of your own that calls one announces the change as the default action does.

Rows are written in the background, so a sign-in does not wait for its record. A script that calls `process.exit()` right after a change awaits `securityEventsSettled()` from `@stacksjs/auth` first.

### Reading them

The dashboard lists them under Operations, Audit, Application Audit Trail: choose **Security events**. Search for an IP address to see everything that came from it. `buddy audit-log:export --chain security_events` exports them for an auditor.

### What is not recorded

- A passkey that fails to verify.
- A wrong current password typed to change the password, and a wrong password given to `confirmPassword()`. They are answered on the form. A wrong password typed to turn off the second factor or to change the email address is recorded as a refused sign-in: it goes through the sign-in check, and counts toward the same lockout.
- Refreshing a token, and a token an OAuth client takes for itself.
- Deleting a role or permission. The accounts that held it are not recorded one by one.

## What verify reports

| Result | Meaning |
| --- | --- |
| `ok` | Every row from the start of the chain to its head matches its hash and links to the row before. |
| `Row N is missing.`, or `Rows N to M are missing.` | Rows were deleted. |
| `row N (id X) does not match its hash.` | The row was edited after it was written, or the hash of the row before it was. A forged hash moves the break to the next row, it does not hide it. |
| `row N is missing from the end of the chain.`, or `rows N to M are` | The newest rows were deleted. |
| `the newest row does not match the chain head.` | The newest row or the stored head was changed. |
| `rows are outside the chain` | A row was inserted directly into the table, around the chain. |
| `not in this database` | The table does not exist, so there is nothing to check. Not a failure. |

`audit-log:verify` exits 1 when any chain is broken, not set up yet, or still having old rows added to it, so a scheduled job or a deploy can gate on it. `--json` prints the reports for a script.

## Keep the head hash somewhere else

A chain catches an edit by someone who did not also rewrite every later row and the stored head. Someone with write access to the database could do that too. To catch it, record the head that `audit-log:verify` prints, the position and the hash, somewhere the database's users cannot write: a ticket, your compliance tool, or an object storage bucket with object lock.

Later, check that the chain still passes through the recorded head:

```bash
./buddy audit-log:export --chain model_audits --out now.jsonl
./buddy audit-log:verify --file now.jsonl      # the file links up, and ends at the current head
grep '"seq":18204,' now.jsonl                  # its hash must be the one you recorded
```

If that row's hash differs, the history up to the recorded head was rewritten. A recorded position older than the retention window has been pruned, so record a head at least as often as you prune.

## Exporting for an auditor

`audit-log:export` writes one JSON object per line, in chain order:

```json
{"chain":"model_audits","seq":3,"prev":"5d1e...","hash":"a07c...","row":{"id":"3","auditable_type":"Order","auditable_id":"3","event":"updated","old_values":"{\"total\":3}","new_values":"{\"total\":4}","user_id":"7","created_at":"2026-10-02T09:14:00.000Z"}}
```

- `--from` and `--to` select rows by when they were written. `--from` is inclusive and `--to` is not. The range is widened to every row between the first and last match, so the lines link up without a gap.
- `--chain model_audits`, `--chain auth_privileged_audits` or `--chain security_events` exports one table. Without it, every one is exported.
- Without `--out`, the lines go to standard output and nothing else does, so they can be piped.

`audit-log:verify --file` checks a file on its own: every row against its hash, and every hash against the `prev` of the next line. An edited or dropped line breaks it at that line. It proves the file is one unbroken piece of its chain. Whether that piece is the one in your database is what the head comparison above answers.

The check is plain SHA-256 with no secret key, so an auditor can repeat it without access to your app. `verifyAuditChainExport()` from `@stacksjs/database` does the same in code.

## Retention

Audit rows are kept until something deletes them. The retention says how long:

| Profile | Default retention |
| --- | --- |
| none | `0`: every row is kept |
| `soc2` | 366 days |
| `hipaa` | 2,192 days (6 years) |

Set your own with `auditRetentionDays` in `config/logging.ts`, or `AUDIT_RETENTION_DAYS`. A value you set wins over the profile, including `0`. See [Compliance Profile](/compliance/profile).

While the retention is above 0, the scheduler runs the `audit/prune` action daily at 04:00. `buddy audit-log:prune` runs it now, and `--days <n>` overrides the retention for that run. The prune deletes rows from the start of each chain, oldest first, checking each against its hash as it goes, and moves the chain's start (its anchor) so the remaining rows still verify. It stops in front of a row that does not verify, so pruning never removes the evidence of an edit. When it stops, it exits 1 and names the row.

`buddy compliance:check` reads the same retention in its `audit-retention` check and fails it when the retention is shorter than the standard asks.

### The activity feed and the request log

The `activities` feed (`useActivityLog`) and the `requests` log (written while `server.captureRequests` is on) are not chained, but an auditor reads them beside the audit tables, so a profile keeps them as long:

| Setting in `config/logging.ts` | Environment | No profile | `soc2` | `hipaa` |
| --- | --- | --- | --- | --- |
| `activityRetentionDays` | `ACTIVITY_RETENTION_DAYS` | `0`: every row is kept | 366 days | 2,192 days |
| `requestRetentionDays` | `REQUEST_RETENTION_DAYS` | `0`: every row is kept | 366 days | 2,192 days |

A value you set wins over the profile, including `0`. A `retention` declared on your own `Activity` or `Request` model in `app/Models/` wins over both. See [GDPR](/guide/gdpr#retention).

The scheduler applies them, with every other model's declared retention, in the `gdpr/prune` action daily at 03:30. It deletes the rows whose `created_at` is older than the retention, and each run that deletes something writes a `retention` row to `gdpr_requests`. `buddy gdpr:prune --dry-run` shows what a run would delete, and `buddy gdpr:register` lists both periods in the processing register.

Turning on a profile in an app that has captured requests for years makes the next run delete everything older than the retention at once. Run `buddy gdpr:prune --dry-run` first to see how many rows that is.

## In code

```ts
import { exportAuditChain, verifyAuditChains } from '@stacksjs/database'

for (const report of await verifyAuditChains()) {
  // { chain, status: 'ok' | 'broken' | 'absent' | 'unchained' | 'starting', checked, head, anchor, break, outside }
}

for await (const line of exportAuditChain('model_audits', { from: new Date('2026-10-01') })) {
  // { chain, seq, prev, hash, row }
}
```

`appendToAuditChain(table, values)` is how the framework writes a row. It takes a lock on the chain's head, so concurrent writers each get their own position, and it runs inside the caller's transaction, so a write that rolls back leaves neither a row nor a moved head. Write audit rows through it, or through `useAudit` and `recordPrivilegedAccess()`, never with a plain insert: a plain insert lands outside the chain and `audit-log:verify` reports it.

## What it does not cover

- It shows that a change happened, not who made it. Database access logs and restricted credentials answer that.
- A rewrite of a whole chain, head included, passes `audit-log:verify`. Only a head recorded elsewhere catches it.
- Daily log files, request logs and the `activities` feed are not chained. Daily log files have their own retention, `retentionDays`, checked by `log-retention`; the other two are kept for `requestRetentionDays` and `activityRetentionDays`, above.
