# Compliance Checks, Evidence Collectors, Profiles, and Cloud Controls Reference

## Contents
- [Evidence collection (`buddy compliance:evidence`)](#evidence-collection-buddy-complianceevidence)
- [Library API (`@stacksjs/compliance`)](#library-api-stacksjscompliance)
- [All compliance checks (app and `--cloud`)](#all-compliance-checks-app-and---cloud)
- [Profile defaults and runtime resolvers](#profile-defaults-and-runtime-resolvers)
- [Adding a check and compliance docs map](#adding-a-check-and-compliance-docs-map)

## Evidence collection (`buddy compliance:evidence`)

Writes one JSON file per `EVIDENCE_ITEMS` entry (`src/evidence.ts`) plus a README into `storage/compliance/evidence/<UTC time>` (or `--out`): `compliance-check`, `authentication`, `transport`, `access-review`, `backups`, `audit-log`, `retention`.
- Schema: `{ evidence: { id, title, supports, collectedAt, collectedBy, app }, status, reason?, data }`. `supports` comes from `evidenceCriteria(item)` (never list criteria by hand).
- Collectors (`core/buddy/src/compliance-evidence.ts`) inspect live enforcing code: `resolveBrowserSessionPolicy` + `authCookie` (sessions), User `set.password` hook on a throwaway value (hashing), live `fetch` + TLS handshake (transport), `accessReview()`, `newestBackupRecords()`, `verifyAuditChains()`, and `resolveProfileRetentionDays` (always using the app's own profile, not `--profile`).
- Permissions: folder `0700`, files `0600` (`access-review.json` lists emails; `storage/compliance/` is gitignored; no secrets written; backup key shown by ID only).
- A throwing collector marks only its file `unavailable` and continues; exits `1` if any file is unavailable, `9` for bad `--profile` or non-empty `--out`.
- To add evidence: add an `EvidenceItem`, collector in `collectEvidence`, row in `docs/compliance/evidence.md`, and assertion in `core/buddy/tests/compliance-evidence.test.ts`.

## Library API (`@stacksjs/compliance`)

```ts
import { COMPLIANCE_CHECKS, complianceExitCode, formatComplianceReport, runComplianceChecks } from '@stacksjs/compliance'

const report = runComplianceChecks(inputs, { profile: 'soc2', configured: false })
```

Checks are pure functions over `ComplianceInputs` (`src/types.ts`, no secret values). Buddy gathers inputs in `core/buddy/src/compliance-inputs.ts` from enforcing modules: `resolveViewSecurityRules`, `resolveRetentionDays`, `resolveAuditRetentionDays`, `resolveBackupDestination`, `resolveBackupKey`, `backupDir` manifests/receipts, `plaintextSecrets` + `trackedEnvFiles`, and ORM models filtered by `frameworkModelFeature`.

## All compliance checks (app and `--cloud`)

| Id | Reads | SOC 2 | HIPAA |
|---|---|---|---|
| `app-key` | `config.app.key` (>= 32 chars) | CC6.1 | 164.312(a)(2)(iv) |
| `env-encrypted` | git-tracked env files, plaintext secret keys | CC6.1 | 164.312(a)(2)(iv) |
| `security-headers` | `securityHeadersDisabled()`, COOP, Permissions-Policy, page CSP, `jsonResponseCsp()` | CC6.6 | 164.312(c)(1) |
| `hsts` | resolved HSTS header (`hsts: false` vs local `APP_URL`) | CC6.7 | 164.312(e)(1), (e)(2)(ii) |
| `database-tls` | default connection, `DB_SSL`, URL scheme, `resolveDatabaseTls()`, `assertDatabaseTlsAtBoot()` | CC6.7 | 164.312(e)(1), (e)(2)(ii) |
| `idle-timeout` | `idleTimeoutMs()` (`auth.idleTimeout` or profile 15m; <=60m SOC 2, <=30m HIPAA `MAX_IDLE_TIMEOUT_MS`) | CC6.1 | 164.312(a)(2)(iii) |
| `session-lifetime` | `sessionLifetimeMs()` (`auth.sessionLifetime` or profile 12h; <=24h `MAX_SESSION_LIFETIME_MS` NIST SP 800-63B-4 AAL2) | CC6.1 | 164.312(a)(2)(iii) |
| `mfa` | `mfaRequirement()` (`@stacksjs/auth/mfa-policy`): `true` pass, `{ roles }` manual, `false`/empty/`mfaInvalid` fail | CC6.1 | 164.312(d) |
| `password-policy` | `passwordPolicy()` (`@stacksjs/auth/password-policy`): 12+ chars, breach check, history 5 vs `COMPLIANCE_PROFILES[profile]`, or `passwordPolicyInvalid` | CC6.1 | 164.308(a)(5)(ii)(D) |
| `api-key-lifetime` | `apiKeyMaxLifetimeMs()` (`@stacksjs/auth/api-key-policy`, 90d default, `apiKeyMaxLifetimeInvalid`) + 5s `apiKeysInUse()` DB scan (`apiKeys.unreadable` -> manual) | CC6.1, CC6.2 | 164.312(a)(1) |
| `access-review` | always `manual`: quarterly human review via `buddy access:review` | CC6.2, CC6.3 | 164.308(a)(4)(ii)(C) |
| `audit-trail` | `useAudit`/`useActivityLog` on loaded `useAuth` models | CC6.2, CC7.2 | 164.312(b) |
| `sensitive-fields` | sensitive model attributes: encryption, hidden output, GDPR class, read auditing, search exclusion, log redaction | CC6.1 | 164.312(a)(2)(iv), 164.312(b) |
| `backups` | `DB_BACKUP_DESTINATION` / `database.backups.destination` | A1.2 | 164.308(a)(7)(ii)(A) |
| `backup-encryption` | `DB_BACKUP_KEY` / `database.backups.key` parses (ID only shown) | CC6.1, CC6.7 | 164.312(a)(2)(iv), (e)(2)(ii) |
| `backup-recent` | newest `<dump>.json` manifest < 26h old (`manual` if absent) | A1.2 | 164.308(a)(7)(ii)(A) |
| `restore-test` | newest `receipts/*.json` passed < 32d old (`manual` if absent) | A1.3 | 164.308(a)(7)(ii)(D) |
| `log-redaction` | `readScrubSettings()` (`@stacksjs/logging/scrub`) on `logging.scrub` (`enabled: false` or `ignored` fails) | CC6.1 | 164.308(a)(5)(ii)(D), 164.312(a)(1) |
| `log-retention` | log retention vs `COMPLIANCE_PROFILES[profile].auditRetentionDays` | CC7.2 | 164.312(b), 164.316(b)(2)(i) |
| `audit-retention` | audit prune retention (`logging.auditRetentionDays` / profile; `0` passes except GDPR) | CC7.2 | 164.312(b), 164.316(b)(2)(i) |
| `cloud-cloudtrail` | (`--cloud`) multi-region log-validated KMS CloudTrail -> KMS CloudWatch Logs (>=365d SOC 2, >=2192d HIPAA) + retained/versioned/KMS/TLS-only S3 + SSE-S3 (`AES256`) access-logs bucket | CC7.2 | 164.312(b), 164.316(b)(2)(i) |
| `cloud-cis-alarms` | (`--cloud`) all 14 CIS AWS Foundations filters/alarms (`CloudWatch.1`..`CloudWatch.14`) -> KMS alert topic | CC7.2, CC7.3 | 164.308(a)(1)(ii)(D), 164.312(b) |
| `cloud-guardduty` | (`--cloud`) enabled `AWS::GuardDuty::Detector` + EventBridge rule -> KMS alert topic (`sns:Publish`) | CC7.2, CC7.3 | 164.308(a)(1)(ii)(D), 164.312(b) |
| `cloud-aws-config` | (`--cloud`) `AWS::Config::ConfigurationRecorder` + `AWS::Config::DeliveryChannel` (`S3KmsKeyArn`, retained/versioned/KMS/TLS-only S3 + access logs) + EventBridge `aws.config` rule | CC7.1, CC7.2 | 164.308(a)(1)(ii)(D), 164.312(b) |
| `cloud-vpc-flow-logs` | (`--cloud`) `AWS::EC2::FlowLog` (`ALL`/`REJECT`) -> KMS CloudWatch Logs (>=365d / >=2192d) | CC6.6, CC7.2 | 164.312(b), 164.316(b)(2)(i) |
| `cloud-private-subnets` | (`--cloud`) >=2 private subnets; ECS (`AssignPublicIp: DISABLED`), RDS, ElastiCache in private subnets | CC6.6 | 164.312(a)(1), 164.312(e)(1) |
| `cloud-ssh-restricted` | (`--cloud`) no security group opens port 22 to `0.0.0.0/0` or `::/0` | CC6.1, CC6.6 | 164.312(a)(1) |
| `cloud-alb-waf` | (`--cloud`) every ALB has `REGIONAL` `AWS::WAFv2::WebACL` + `AWSManagedRulesCommonRuleSet` via `AWS::WAFv2::WebACLAssociation` | CC6.6 | 164.312(a)(1), 164.312(e)(1) |
| `cloud-alb-access-logs` | (`--cloud`) every ALB has `access_logs.s3.enabled = true` to retained TLS-only SSE-S3 bucket with ELB `s3:PutObject` | CC7.2 | 164.312(b), 164.316(b)(2)(i) |
| `cloud-alb-deletion-protection` | (`--cloud`) every ALB sets `deletion_protection.enabled = true` | A1.2, CC6.1 | 164.308(a)(7)(ii)(C) |

## Profile defaults and runtime resolvers

- Deployed detection: `isDeployedEnvironment(APP_ENV, APP_URL)` in `@stacksjs/config` (`production`, `prod`, `staging`, `stage`, public `APP_URL`, or non-local `APP_ENV`); `deployedComplianceProfile()` returns the profile there and `false` elsewhere.
- Database TLS: `DB_SSL` read raw (`'true'`/`'1'`); under a deployed profile `resolveDatabaseTls()` enables TLS on remote hosts and `assertDatabaseTlsAtBoot()` refuses insecure overrides (`#3616`), though it does not verify the server cert.
- Backups: `resolveBackupPolicy` (`core/buddy/src/database-backup.ts`) resolves `encryptedBackups`, `offsiteBackups`, `scheduledBackups`, `restoreTests`.
- Retention: `resolveProfileRetentionDays` (`@stacksjs/logging/retention`) resolves `auditRetentionDays`, `activityRetentionDays`, `requestRetentionDays` (`gdprRetentionDefaults()` in `@stacksjs/orm` drives daily `gdpr/prune`).
- Encryption failures: `database.encryptedAttributes.throwOnDecryptFailure` (`@stacksjs/orm` `utils/encrypted.ts`) throws `EncryptedAttributeError` under a profile instead of returning `null` (`#3615`).
- Auth & auditing: `auth.idleTimeout`/`sessionLifetime`/`rememberMe` (`@stacksjs/auth/session-policy`, `#3602`), `auth.securityEvents` (`securityEventsEnabled()`, hash-chained `security_events`, `#3608`), `auth.identityAudit` (`identityAuditEnabled()` in `@stacksjs/config/compliance`, transactional `model_audits` with IP/UA/request ID, `#3609`), `auth.mfa.required` (`@stacksjs/auth/mfa`, `#3601`), `auth.passwordPolicy` (`@stacksjs/auth/password-checks`, `#3604`), `auth.apiKeys.maxLifetime` (`@stacksjs/auth/api-keys`, `#3607`).
- AWS / Cloud (`withComplianceDefaults()` in `@stacksjs/cloud`): `cloudTrail` + 14 CIS alarms (`cloudTrailLogRetentionDays` 365/2192), `guardDuty`, `awsConfig`, `vpcFlowLogs` (`vpcFlowLogRetentionDays` 365/2192), `privateAppSubnets`, closed Hetzner SSH until `sshCidrs`, `albWaf`, `albAccessLogs`, `albDeletionProtection`, and HIPAA-only `multiAzDatabases`. `buddy deploy` enforces IMDSv2, TLS-only buckets, scoped IAM roles, private encrypted RDS (7d retention, Secrets Manager password); `buddy cloud:harden` sets account IAM password policy and root-use alarm.

## Adding a check and compliance docs map

1. Add plain data to `ComplianceInputs` and gather from the enforcing module in `compliance-inputs.ts` (never a duplicate config read).
2. Append a `ComplianceCheck` to `COMPLIANCE_CHECKS` (stable ID, statement title, 2017 TSC / 2022 PoF or 45 CFR Part 164 criteria, `pass`/`fail`/`manual`, `detail` without secrets, `fix`).
3. Pin in `core/compliance/tests/checks.test.ts` and `core/buddy/tests/compliance-check.test.ts`.
4. Update `docs/guide/buddy/compliance.md`, `docs/compliance/controls.md`, and the table above. Profile-driven defaults go through `complianceDefault()` (`@stacksjs/config`).

Docs pages: `docs/compliance/{soc2,hipaa,gdpr,controls,profile,evidence,access-reviews,audit-logging,backups,infrastructure,secure-development}.md` and `docs/security.md` / `docs/security/*.md`.
