---
name: stacks-compliance
description: Use for SOC 2/HIPAA readiness - buddy compliance:check, the compliance:evidence bundle, compliance:sync to Secureframe, the config/compliance.ts profile, and adding a check. Covers @stacksjs/compliance.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Compliance

`@stacksjs/compliance` answers "what would a SOC 2 or HIPAA auditor flag in
this app?" from the app's own settings. Source:
`storage/framework/core/compliance/src/`. The work is tracked in
stacksjs/stacks#3595; each slice adds its check here.

## Running the check

```bash
buddy compliance:check                    # against config/compliance.ts's profile
buddy compliance:check --profile hipaa    # against a standard not adopted yet
NODE_ENV=production buddy compliance:check --json
```

- The standard is `--profile`, then `config/compliance.ts`'s `profile`, then
  SOC 2 as the baseline when the profile is `false`.
- Exit `1` when any check fails, `0` otherwise, `9` for an unknown
  `--profile` or a misspelled configured profile. `manual` never fails.
- It reads the process's own config and env. `NODE_ENV` picks the env file,
  so check production with `NODE_ENV=production` and the production private
  key. On a dev machine `hsts` fails because `APP_URL` is local.
- `--json` prints only the report: `{ version: 1, profile, configured,
  generatedAt, summary, checks: [{ id, title, status, soc2, hipaa, detail,
  fix }] }`. Ids are stable; `fix` is null on a pass.

## Collecting evidence

```bash
buddy compliance:evidence                         # storage/compliance/evidence/<UTC time>
buddy compliance:evidence --url https://app.example.com --out evidence-2030-q1
NODE_ENV=production buddy compliance:evidence --json
```

It writes the uploads a compliance platform keeps manual, one JSON file per
`EVIDENCE_ITEMS` entry (`src/evidence.ts`) plus a README: `compliance-check`,
`authentication`, `transport`, `access-review`, `backups`, `audit-log`,
`retention`. Each file is `{ evidence: { id, title, supports, collectedAt,
collectedBy, app }, status, reason?, data }`.

- `supports` is `evidenceCriteria(item)`: the criteria of the checks the item
  names, plus its `also` extras. Never list criteria by hand in a file.
- Buddy collects in `core/buddy/src/compliance-evidence.ts`, each value from
  the code that acts on it: `resolveBrowserSessionPolicy` and `authCookie`
  (sessions), the user model's own `set.password` hook on a throwaway value
  (hashing), a live `fetch` and TLS handshake that accept a bad certificate and
  record it (transport), `accessReview()`, `newestBackupRecords()`,
  `verifyAuditChains()` and `resolveProfileRetentionDays` with the app's own
  profile, not `--profile`.
- A collector that throws makes its file `unavailable` with the reason; the
  rest is still written. Exit `1` when any file is unavailable, `9` for a bad
  `--profile` or an `--out` that already holds files.
- The folder is `0700` and each file `0600`: `access-review.json` lists every
  email. `storage/compliance/` is gitignored. No secret is written; the backup
  key appears as its id.

To add a file, add an `EvidenceItem` naming its checks, a collector in
`collectEvidence`, its row in `docs/compliance/evidence.md`, and the changed
setting it must reflect in `core/buddy/tests/compliance-evidence.test.ts`.

## Syncing to Secureframe

```bash
buddy compliance:sync secureframe --dry-run   # what it would send; no request
buddy compliance:sync secureframe             # accounts, removed accounts, mapped files
buddy compliance:sync secureframe --json      # the SyncReport
```

- Configured by `config/compliance.ts`'s `secureframe` (`SecureframeConfig`
  in `@stacksjs/types`, key and secret from `SECUREFRAME_API_KEY` and
  `SECUREFRAME_API_SECRET`) and resolved by `secureframeSettings()` in
  `src/secureframe.ts`. It throws on a key without a secret, a region other
  than `us` or `uk`, a non-HTTPS `apiUrl` off loopback, or a `tests` key that
  is not an evidence id; the command exits `9` on those.
- A dry run until `connectionId` or `tests` maps something, or with
  `--dry-run`. A dry run makes no request and collects no bundle.
- The run is `syncSecureframe` in `core/buddy/src/compliance-sync.ts`, one
  step per thing sent: `accounts` (`secureframeAccounts` over `accessReview()`
  and `auth.adminRole`, published to the custom connection), `removed accounts` (with
  `vendorName`: the vendor's active `/user_accounts` the app no longer has,
  deactivated with a partial publish; refused when the app has none), and one
  per mapped file (a fresh bundle from `collectEvidence` with `collectedBy:
  'buddy compliance:sync secureframe'`, kept where `compliance:evidence` keeps
  one, each file staged, PUT to storage and attached to the test found by key
  or id). A failed step exits `1` and the others still run.
- `secureframeClient()` sends `Authorization: <key> <secret>`, waits out a
  `429` with `retryDelay`, and pages listings 100 at a time up to
  Secureframe's 10,000-record cap. It is tested against
  `core/compliance/tests/fixtures/secureframe-fake.ts`, a stand-in built from
  Secureframe's OpenAPI reference, not a live account: never say otherwise.
- The scheduler runs it daily at 05:30 where the app is deployed and the key
  and secret are set, unless `schedule: false` (`secureframeSyncDaily` in
  `core/scheduler/src/maintenance.ts`).

To send a new account field or file, change `secureframeAccounts` or the
evidence items, the fake, `core/compliance/tests/secureframe.test.ts`,
`core/buddy/tests/compliance-sync.test.ts` and `docs/compliance/secureframe.md`.

## The library

```ts
import { COMPLIANCE_CHECKS, complianceExitCode, formatComplianceReport, runComplianceChecks } from '@stacksjs/compliance'

const report = runComplianceChecks(inputs, { profile: 'soc2', configured: false })
```

Checks are pure functions of `ComplianceInputs` (`src/types.ts`), plain data
with no secret values: `app.key` is read for its shape and never printed, and
committed env files carry key names. Buddy gathers the inputs in
`core/buddy/src/compliance-inputs.ts`, each from the code that acts on the
setting: `resolveViewSecurityRules` (server headers), `resolveRetentionDays`
(logging), `resolveAuditRetentionDays` (the daily audit prune),
`resolveBackupDestination` and `resolveBackupKey` (db:backup), the newest
manifest and restore-test receipt in the backups directory (`backupDir`),
`plaintextSecrets` with
`trackedEnvFiles` (env:check's rule), and the ORM model registry filtered by
`frameworkModelFeature` (models a disabled feature never loads are skipped).

## The checks

| Id | Reads | SOC 2 | HIPAA |
| --- | --- | --- | --- |
| `app-key` | `config.app.key`, at least 32 characters | CC6.1 | 164.312(a)(2)(iv) |
| `env-encrypted` | git-tracked env files, plaintext secret keys | CC6.1 | 164.312(a)(2)(iv) |
| `security-headers` | COOP and Permissions-Policy not turned off; CSP state | CC6.6 | 164.312(c)(1) |
| `hsts` | resolved HSTS header; `hsts: false` vs a local `APP_URL` | CC6.7 | 164.312(e)(1), (e)(2)(ii) |
| `database-tls` | default connection: sqlite, same host, `DB_SSL`, URL scheme | CC6.7 | 164.312(e)(1), (e)(2)(ii) |
| `idle-timeout` | `auth.idleTimeout` | CC6.1 | 164.312(a)(2)(iii) |
| `mfa` | always `manual` until `auth.mfa.required` exists (#3601) | CC6.1 | 164.312(d) |
| `access-review` | always `manual`: a person reviews `buddy access:review` each quarter | CC6.2, CC6.3 | 164.308(a)(4)(ii)(C) |
| `audit-trail` | `useAudit`/`useActivityLog` on loaded `useAuth` models | CC6.2, CC7.2 | 164.312(b) |
| `backups` | `DB_BACKUP_DESTINATION` or `database.backups.destination` | A1.2 | 164.308(a)(7)(ii)(A) |
| `backup-encryption` | `DB_BACKUP_KEY` or `database.backups.key` parses; only its id is shown | CC6.1, CC6.7 | 164.312(a)(2)(iv), (e)(2)(ii) |
| `backup-recent` | newest `<dump>.json` manifest under 26 hours old; `manual` when there is none | A1.2 | 164.308(a)(7)(ii)(A) |
| `restore-test` | newest `receipts/*.json` passed and under 32 days old; `manual` when there is none | A1.3 | 164.308(a)(7)(ii)(D) |
| `log-retention` | log retention vs `COMPLIANCE_PROFILES[profile].auditRetentionDays` | CC7.2 | 164.312(b), 164.316(b)(2)(i) |
| `audit-retention` | audit prune retention (env, `logging.auditRetentionDays`, the app's profile) vs the same minimum; 0 passes | CC7.2 | 164.312(b), 164.316(b)(2)(i) |

`DB_SSL` is read from the raw env as `'true'` or `'1'`, the way
bun-query-builder reads it. The `@stacksjs/env` proxy coerces it to a boolean.

`backup-recent` and `restore-test` read files, so they are evidence only on
the server that keeps the backups; elsewhere they stay `manual` rather than
fail. The profile's backup switches (`encryptedBackups`, `offsiteBackups`,
`scheduledBackups`, `restoreTests`) resolve through `resolveBackupPolicy` in
`core/buddy/src/database-backup.ts`; see `stacks-database` for the commands.

The profile's retention settings (`auditRetentionDays`,
`activityRetentionDays`, `requestRetentionDays`) resolve through
`resolveProfileRetentionDays` in `@stacksjs/logging/retention`. Only the audit
one has a check; the other two are applied by the daily `gdpr/prune` through
the GDPR retention plan (`gdprRetentionDefaults()` in `@stacksjs/orm`).

## Adding a check

1. Add the data it needs to `ComplianceInputs` and gather it in
   `compliance-inputs.ts` from the code that enforces the setting, not a
   second reading of config.
2. Append a `ComplianceCheck` to `COMPLIANCE_CHECKS` with a stable id, a
   statement title, its criteria, and a `run` that returns `pass`, `fail` or
   `manual` with a detail and a fix. Never put a secret value in a detail.
3. Pin the rule in `core/compliance/tests/checks.test.ts` (the id list there
   is deliberate), and add the gathering to
   `core/buddy/tests/compliance-check.test.ts` if it reads something new.
4. Add its row to `docs/guide/buddy/compliance.md` and the table above.

A setting a profile changes goes through `complianceDefault()` from
`@stacksjs/config`; see `stacks-config`.

## Limits

The command reads the app. It cannot see the AWS account, GitHub settings,
policies, training, vendor agreements or the risk analysis. Say so rather than
implying a passing report means an app is compliant. `docs/compliance/`
covers the profile, evidence bundles, the Secureframe sync, access reviews, audit logging (the hash-chained audit
tables and `buddy audit-log:*`), backups (encrypted dumps, the offsite copy,
the restore test and its receipts) and the secure development settings.
