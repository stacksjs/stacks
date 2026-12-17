---
name: stacks-compliance
description: Use for SOC 2/HIPAA readiness - buddy compliance:check, the compliance:evidence bundle, the criteria each maps to, the config/compliance.ts profile, and adding a check. Covers @stacksjs/compliance.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Compliance

`@stacksjs/compliance` answers "what would a SOC 2 or HIPAA auditor flag in
this app?" from the app's own settings. Source:
`storage/framework/core/compliance/src/`. The work is tracked in
stacksjs/stacks#3595; each slice adds its check here.

The support is general. Name no audit firm and no compliance platform in
code, config, docs or a skill, and build no integration with one unless the
user asks: say "an auditor" or "a compliance platform".

## Running the check

```bash
buddy compliance:check                    # against config/compliance.ts's profile
buddy compliance:check --profile hipaa    # against a standard not adopted yet
buddy compliance:check --cloud            # also synthesize and audit the AWS CloudFormation stack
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

It writes the evidence an audit asks for that no cloud API shows, one JSON file per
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
| `security-headers` | `securityHeadersDisabled()`; COOP and Permissions-Policy not turned off; page CSP state, a profile's report-only included; the JSON policy (`jsonResponseCsp()`) | CC6.6 | 164.312(c)(1) |
| `hsts` | resolved HSTS header; `hsts: false` vs a local `APP_URL` | CC6.7 | 164.312(e)(1), (e)(2)(ii) |
| `database-tls` | default connection: sqlite, same host, `DB_SSL`, URL scheme; a deployed profile's TLS and its refusal (`resolveDatabaseTls()`, `assertDatabaseTlsAtBoot()`) | CC6.7 | 164.312(e)(1), (e)(2)(ii) |
| `idle-timeout` | `idleTimeoutMs()`: `auth.idleTimeout`, else the profile's 15 minutes; set, and at most 60 minutes for SOC 2 or 30 for HIPAA (`MAX_IDLE_TIMEOUT_MS`) | CC6.1 | 164.312(a)(2)(iii) |
| `session-lifetime` | `sessionLifetimeMs()`: `auth.sessionLifetime`, else the profile's 12 hours; set, and at most 24 hours (`MAX_SESSION_LIFETIME_MS`, NIST SP 800-63B-4 AAL2) | CC6.1 | 164.312(a)(2)(iii) |
| `mfa` | `mfaRequirement()` from `@stacksjs/auth/mfa-policy`: `auth.mfa.required`, else every account under a profile; passes for `true`, `manual` naming the roles for `{ roles }`, fails for `false`, no roles, or a value it throws on (`mfaInvalid`) | CC6.1 | 164.312(d) |
| `password-policy` | `passwordPolicy()` from `@stacksjs/auth/password-policy`: `auth.passwordPolicy`, else the profile's 12 characters, breach check and history of 5; fails naming each rule below `COMPLIANCE_PROFILES[profile]`, or a value it throws on (`passwordPolicyInvalid`) | CC6.1 | 164.308(a)(5)(ii)(D) |
| `api-key-lifetime` | `apiKeyMaxLifetimeMs()` from `@stacksjs/auth/api-key-policy`: `auth.apiKeys.maxLifetime`, else the profile's 90 days; fails when none, longer, or unreadable (`apiKeyMaxLifetimeInvalid`); then `apiKeysInUse()` in the app's database fails a key in use with no expiry or outliving it, `manual` when uncountable | CC6.1, CC6.2 | 164.312(a)(1) |
| `access-review` | always `manual`: a person reviews `buddy access:review` each quarter | CC6.2, CC6.3 | 164.308(a)(4)(ii)(C) |
| `audit-trail` | `useAudit`/`useActivityLog` on loaded `useAuth` models | CC6.2, CC7.2 | 164.312(b) |
| `sensitive-fields` | each enabled model's sensitive attributes, their encryption, default output, GDPR classification, read auditing, search exclusion and log redaction | CC6.1 | 164.312(a)(2)(iv), 164.312(b) |
| `backups` | `DB_BACKUP_DESTINATION` or `database.backups.destination` | A1.2 | 164.308(a)(7)(ii)(A) |
| `backup-encryption` | `DB_BACKUP_KEY` or `database.backups.key` parses; only its id is shown | CC6.1, CC6.7 | 164.312(a)(2)(iv), (e)(2)(ii) |
| `backup-recent` | newest `<dump>.json` manifest under 26 hours old; `manual` when there is none | A1.2 | 164.308(a)(7)(ii)(A) |
| `restore-test` | newest `receipts/*.json` passed and under 32 days old; `manual` when there is none | A1.3 | 164.308(a)(7)(ii)(D) |
| `log-redaction` | `readScrubSettings()` from `@stacksjs/logging/scrub` on `logging.scrub`: fails for `enabled: false` or an entry the logger skips (`ignored`); the pass names the keys added | CC6.1 | 164.308(a)(5)(ii)(D), 164.312(a)(1) |
| `log-retention` | log retention vs `COMPLIANCE_PROFILES[profile].auditRetentionDays` | CC7.2 | 164.312(b), 164.316(b)(2)(i) |
| `audit-retention` | audit prune retention (env, `logging.auditRetentionDays`, the app's profile) vs the same minimum; 0 passes | CC7.2 | 164.312(b), 164.316(b)(2)(i) |
| `cloud-cloudtrail` | (`--cloud` only) synthesized CloudFormation template has multi-region, log-validated, KMS-encrypted CloudTrail delivering to KMS-encrypted retained CloudWatch Logs (`>= 365`d SOC 2, `>= 2192`d HIPAA), retained/versioned/KMS/TLS-only trail S3 bucket with server access logging, and retained/TLS-only SSE-S3 (`AES256`) access-logs bucket | CC7.2 | 164.312(b), 164.316(b)(2)(i) |
| `cloud-cis-alarms` | (`--cloud` only) all 14 CIS AWS Foundations metric filters and alarms (CloudWatch.1 to CloudWatch.14) watch the trail's log group and notify a KMS-encrypted alert topic | CC7.2, CC7.3 | 164.308(a)(1)(ii)(D), 164.312(b) |
| `cloud-guardduty` | (`--cloud` only) enabled `AWS::GuardDuty::Detector` with an EventBridge rule routing findings to a KMS-encrypted alert topic (with an EventBridge `sns:Publish` topic policy when in-stack) | CC7.2, CC7.3 | 164.308(a)(1)(ii)(D), 164.312(b) |
| `cloud-aws-config` | (`--cloud` only) `AWS::Config::ConfigurationRecorder` (all supported + global resources), `AWS::Config::DeliveryChannel` with `S3KmsKeyArn` to a retained/versioned/KMS/TLS-only S3 bucket with SSE-S3 access logging, and an EventBridge rule routing `aws.config` findings to alerts | CC7.1, CC7.2 | 164.308(a)(1)(ii)(D), 164.312(b) |
| `cloud-vpc-flow-logs` | (`--cloud` only) VPC has an `AWS::EC2::FlowLog` (`ALL`/`REJECT`) delivering to KMS-encrypted retained CloudWatch Logs (`>= 365`d SOC 2, `>= 2192`d HIPAA) | CC6.6, CC7.2 | 164.312(b), 164.316(b)(2)(i) |
| `cloud-private-subnets` | (`--cloud` only) at least 2 private subnets; ECS services (`AssignPublicIp: DISABLED`), RDS databases and ElastiCache clusters run in private subnets | CC6.6 | 164.312(a)(1), 164.312(e)(1) |
| `cloud-ssh-restricted` | (`--cloud` only) no security group opens SSH port 22 to `0.0.0.0/0` or `::/0` | CC6.1, CC6.6 | 164.312(a)(1) |
| `cloud-alb-waf` | (`--cloud` only) every ALB has a `REGIONAL` `AWS::WAFv2::WebACL` with `AWSManagedRulesCommonRuleSet` via `AWS::WAFv2::WebACLAssociation` | CC6.6 | 164.312(a)(1), 164.312(e)(1) |
| `cloud-alb-access-logs` | (`--cloud` only) every ALB sets `access_logs.s3.enabled = true` to a retained, TLS-only SSE-S3 (`AES256`) bucket with ELB `s3:PutObject` policy | CC7.2 | 164.312(b), 164.316(b)(2)(i) |
| `cloud-alb-deletion-protection` | (`--cloud` only) every ALB sets `deletion_protection.enabled = true` | A1.2, CC6.1 | 164.308(a)(7)(ii)(C) |

`DB_SSL` is read from the raw env as `'true'` or `'1'`, the way
bun-query-builder reads it. The `@stacksjs/env` proxy coerces it to a boolean.
Under a profile, where the app is deployed, `resolveDatabaseTls()` in
`@stacksjs/database` gives a server on another host TLS with `DB_SSL` unset and
refuses any other value (#3616). `compliance-inputs.ts` gathers that refusal
through `assertDatabaseTlsAtBoot()`, which waits for the app's config; the
plain `assertDatabaseTls()` would still see the env's host.

Where the app is deployed is `isDeployedEnvironment(APP_ENV, APP_URL)` in
`@stacksjs/config`: `production`, `prod`, `staging` or `stage`, else a set
`APP_URL` on a public host, else any `APP_ENV` but a local one.
`deployedComplianceProfile()` gives the profile there and `false` elsewhere.
The TLS refusal, the ignored `STACKS_SECURITY_HEADERS_DISABLE`
(`securityHeadersDisabled()`) and the scheduled backups all decide with it.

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

The profile's `throwOnDecryptFailure` resolves in `@stacksjs/orm`
(`utils/encrypted.ts`) against `database.encryptedAttributes.throwOnDecryptFailure`:
an `encrypted` attribute that does not decrypt throws an
`EncryptedAttributeError` under a profile and reads as null without one, and
is logged and reported either way (#3615). It has no check.

The profile's automatic logoff (`idleTimeout`, `sessionLifetime`, `rememberMe`)
resolves in `@stacksjs/auth/session-policy` against the same keys in
`config/auth.ts`, and both the checks and `authentication.json` read it from
there, so they report what sign-in enforces (#3602). See `stacks-auth`.

The profile's `securityEvents` resolves in `@stacksjs/auth`
(`securityEventsEnabled()`, `security-events.ts`) against
`auth.securityEvents`. On, the sign-ins, refused sign-ins, sign-outs and the
password, second-factor, role, permission, token and API key changes the auth
paths announce are recorded in `security_events`, a hash chain (#3608). It has
no check. See `stacks-auth`.

The profile's `identityAudit` resolves through `identityAuditEnabled()` in
`@stacksjs/config/compliance` against `auth.identityAudit`. Default identity
models and the authorization services use it for transactionally recording
`model_audits`, with IP address, user agent and request id (#3609). The
`audit-trail` check reads the same policy on a loaded model's `useAudit` trait.

The profile's `mfaRequired` resolves in `@stacksjs/auth/mfa-policy`
(`mfaRequirement()`) against `auth.mfa.required`, which the `mfa` check and
`authentication.json` (`signIn.twoFactor`) read. The module imports only
config, so the check loads no database. Enforcement is in `@stacksjs/auth/mfa`
(#3601). See `stacks-auth`.

The profile's `passwordMinLength`, `breachedPasswords` and `passwordHistory`
resolve in `@stacksjs/auth/password-policy` (`passwordPolicy()`) against
`auth.passwordPolicy`, which the `password-policy` check and
`authentication.json` (`passwordPolicy`) read. Neither asks the breach range
service anything. Enforcement is in `@stacksjs/auth/password-checks` (#3604).
See `stacks-auth`.

The profile's `apiKeyMaxLifetime` resolves in `@stacksjs/auth/api-key-policy`
(`apiKeyMaxLifetimeMs()`) against `auth.apiKeys.maxLifetime`. Enforcement is
in `@stacksjs/auth/api-keys` (#3607), which leaves keys made earlier working,
so `api-key-lifetime` is the one check that reads the app's database: one
`apiKeysInUse()` read, given 5 seconds, in `compliance-inputs.ts`. A SQLite
file that does not exist is reported (`apiKeys.unreadable`), never created,
and any error is `manual` with its message. `authentication.json` records the
maximum and the counts (`apiKeys`).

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
4. Add its row to `docs/guide/buddy/compliance.md` and the table above, and
   name the check in the control's row in `docs/compliance/controls.md`.

A setting a profile changes goes through `complianceDefault()` from
`@stacksjs/config`; see `stacks-config`.

## The docs

Read the page before answering a question it covers, and keep it true when
the behaviour changes.

| Page | Covers |
| --- | --- |
| `docs/compliance/soc2.md` | What a SOC 2 audit asks, each criterion a Stacks app answers, what stays with the organization, and the open gaps |
| `docs/compliance/hipaa.md` | The Security Rule section by section, required against addressable, the AWS Business Associate Addendum (accepted in AWS Artifact), HIPAA-eligible services, where PHI can leak |
| `docs/compliance/gdpr.md` | GDPR (Regulation (EU) 2016/679) article by article, vendor DPAs and EU/UK regions, `profile: 'gdpr'`, `buddy gdpr:*` commands, and what stays with the organization |
| `docs/compliance/controls.md` | The control matrix: control, criteria, feature, setting, evidence. A new control gets a row |
| `docs/compliance/profile.md`, `evidence.md`, `access-reviews.md` | The profile's settings and where the app is deployed, the evidence bundle, the access review |
| `docs/compliance/audit-logging.md`, `backups.md`, `infrastructure.md`, `secure-development.md` | The hash-chained audit tables and `buddy audit-log:*`, encrypted dumps with the offsite copy and restore test, what is set in the AWS account (see `stacks-cloud`), CI checks and GitHub settings |
| `docs/security.md`, `docs/security/*.md` | Authentication, authorization and encryption as an operator reads them (see `stacks-auth`, `stacks-security`) |

Criteria numbers follow the 2017 Trust Services Criteria with the 2022 points
of focus, and HIPAA sections follow 45 CFR Part 164 as in force. Check a
section against the regulation text before citing one that is not already in
`checks.ts` or these pages.

## Limits

The command reads the app. It cannot see the AWS account, GitHub settings,
policies, training, vendor agreements or the risk analysis. Say so rather than
implying a passing report means an app is compliant: no software is SOC 2
certified or HIPAA certified, and the reports are about the organization.

A profile sets: three retentions, four backup switches,
`throwOnDecryptFailure`, automatic logoff (an idle timeout, a session
lifetime, remember-me off), recording security events, transactional identity auditing, a second factor on
every account, a password policy, a 90-day API key lifetime, TLS to a
database on another host, a report-only
page CSP, a strict CSP on JSON responses, security headers that
`STACKS_SECURITY_HEADERS_DISABLE` cannot turn off where the app is deployed,
and, in the AWS stack via `withComplianceDefaults()` from `@stacksjs/cloud`,
CloudTrail to CloudWatch Logs with all 14 CIS alarms (`cloudTrail`,
`cloudTrailLogRetentionDays`: 365d under `soc2`, 2192d under `hipaa`),
GuardDuty threat detection (`guardDuty`), AWS Config recording (`awsConfig`),
VPC flow logs (`vpcFlowLogs`, `vpcFlowLogRetentionDays`: 365d/2192d), private
app subnets (`privateAppSubnets`), closed Hetzner SSH until `sshCidrs` is set,
ALB WAFv2, access logs and deletion protection (`albWaf`, `albAccessLogs`,
`albDeletionProtection`), and, under `hipaa` only, a Multi-AZ standby for each
RDS database (`multiAzDatabases`).
Its database TLS does not check the server's certificate.

`buddy deploy` sets IMDSv2, buckets that refuse plain HTTP, roles scoped to
the app's own resources, RDS databases that are private, encrypted, kept
7 days and given a password generated in Secrets Manager, and (under a profile
or explicit `infrastructure.security.cloudtrail`) CloudTrail to CloudWatch Logs
with the 14 CIS alarms (`buddy compliance:check --cloud` audits the synthesized
template). `buddy cloud:harden` sets the account's IAM password policy and an
alarm on use of the root user, once for each account, showing every change first.

## Gotchas

- `complianceProfile()` throws on an unknown profile name instead of silently falling back to unset; valid values are `'soc2'`, `'hipaa'` and `'gdpr'`.
- Explicit app settings (`false` or `0` included) override `complianceDefault(...)`; turning `scrub.enabled: false` in `config/logging.ts` fails the `log-redaction` check, and `0` (keep forever) fails `log-retention` and `audit-retention` under `gdpr` (Art. 5(1)(e)).
- GuardDuty, AWS Config, and CloudTrail with 14 CIS alarms are enabled automatically under `soc2`, `hipaa` and `gdpr` via `withComplianceDefaults()` and verified by `buddy compliance:check --cloud`.
- Database TLS under the current driver does not verify the server's certificate; document compensating controls where required by your audit scope.
