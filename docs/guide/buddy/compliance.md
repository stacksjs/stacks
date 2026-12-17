---
title: Compliance Check
description: "Ask what a SOC 2, HIPAA or GDPR auditor would flag in your app. buddy compliance:check reports each control the app can show, maps it to the criteria it supports, and exits non-zero on a gap."
---

# Compliance Check

`buddy compliance:check` answers "what would an auditor flag in this app?" without reading every config file. It checks the settings a SOC 2, HIPAA or GDPR audit asks about, says what it found, names the criteria each check gives evidence for, and tells you what to change.

```bash
./buddy compliance:check                  # against the profile in config/compliance.ts
./buddy compliance:check --profile hipaa  # against a standard you have not adopted yet
./buddy compliance:check --profile gdpr   # against GDPR articles and model declarations
./buddy compliance:check --cloud          # also synthesize and audit the AWS CloudFormation stack
./buddy compliance:check --json           # for CI, dashboards and evidence files
```

```text
Checked against SOC 2 (the profile in config/compliance.ts).

  pass    app-key            The application encryption key is set [CC6.1]
  pass    env-encrypted      Committed env files hold no plaintext secrets [CC6.1]
  pass    security-headers   Pages carry the browser security headers [CC6.6]
  pass    hsts               HTTPS is enforced with Strict-Transport-Security [CC6.7]
  pass    database-tls       The database connection is encrypted in transit [CC6.7]
  pass    idle-timeout       Idle sessions sign out automatically [CC6.1]
  pass    session-lifetime   Sessions end a fixed time after sign-in [CC6.1]
  pass    mfa                Multi-factor authentication is required [CC6.1]
  pass    password-policy    New passwords meet a password policy [CC6.1]
  pass    api-key-lifetime   API keys expire within a maximum lifetime [CC6.1, CC6.2]
  manual  access-review      Someone reviews who has access [CC6.2, CC6.3]
                             An access review is a person checking every account, at least each quarter. `buddy access:review` lists each one with its roles, direct permissions, second factors and last sign-in.
                             Fix: Run `buddy access:review --csv` each quarter, remove access nobody needs, and keep the file and the sign-off as evidence.
  pass    audit-trail        Changes to user accounts leave an audit trail [CC6.2, CC7.2]
  FAIL    backups            Database backups are copied offsite [A1.2]
                             No backup destination is set, so `buddy db:backup` dumps stay on the same disk as the database.
                             Fix: Set `backups.destination` in config/database.ts (or DB_BACKUP_DESTINATION), for example `disk://backups`.
  pass    backup-encryption  Database dumps are encrypted before they are written [CC6.1, CC6.7]
  manual  backup-recent      A database backup was taken in the last day [A1.2]
                             No dump with a manifest is in storage/backups/database.
                             Fix: Run this check on the server that takes the backups, or confirm the newest copy at the offsite destination. A compliance profile schedules `buddy db:backup` daily.
  manual  restore-test       A backup was restored and checked in the last month [A1.3]
                             No restore-test receipt is in storage/backups/database/receipts.
                             Fix: Run `buddy db:restore-test` on the server that keeps the backups. A compliance profile schedules it monthly.
  pass    log-redaction      Secrets are redacted before anything is logged [CC6.1]
  pass    log-retention      Logs are kept long enough to audit [CC7.2]
  pass    audit-retention    Audit records are kept long enough to audit [CC7.2]

15 passed, 1 failed, 3 to check by hand
```

## Which standard it checks against

- `--profile soc2`, `--profile hipaa` or `--profile gdpr` picks the standard for this run.
- Without the flag, the check uses the profile in `config/compliance.ts`. See [Compliance Profile](/compliance/profile).
- With no profile set there, it checks against SOC 2 as a baseline and says so on the first line.

HIPAA holds the app to everything SOC 2 does, with longer retention and a shorter idle timeout. GDPR holds the app to bounded log and audit retention (never keeping them forever), lawful basis and purpose declarations on personal-data models, and a current Article 30 processing register. [SOC 2](/compliance/soc2), [HIPAA](/compliance/hipaa) and [GDPR](/compliance/gdpr) say what each standard asks, and the [Control Matrix](/compliance/controls) lists every control with the check that reports on it.

## Check the production settings

The check reads the settings of the process it runs in. On a laptop that is the development env, where `APP_URL` is a local address and HSTS is off by design, so `hsts` fails. Run it with the production env to see what production does:

```bash
NODE_ENV=production ./buddy compliance:check
```

`NODE_ENV` picks the env file, so this loads `.env.production`, decrypted with its private key (`DOTENV_PRIVATE_KEY_PRODUCTION` or `.env.keys`). Without the key, encrypted values stay unset and the checks that read them fail.

## Statuses and the exit code

| Status | Meaning |
| --- | --- |
| `pass` | The app's own settings show the control is in place. |
| `fail` | They show a gap. The report says what it saw and how to close it. |
| `manual` | Nothing the check can read shows this control, so a person has to confirm it and keep the evidence. Some checks are `manual` only where their evidence is missing, such as `backup-recent` on a machine that keeps no backups. |

The command exits `1` when any check fails, and `0` otherwise. `manual` never fails the command. An unknown `--profile`, or an invalid `profile` in `config/compliance.ts`, exits `9`.

Because of the exit code, a deploy can be gated on it, like `migrate:status --require-applied`:

```yaml
# a CI step that runs with the production env and its key
- name: Compliance check
  run: NODE_ENV=production bun buddy compliance:check
  env:
    DOTENV_PRIVATE_KEY_PRODUCTION: ${{ secrets.DOTENV_PRIVATE_KEY_PRODUCTION }}
```

## The checks

| Id | Passes when | SOC 2 | HIPAA |
| --- | --- | --- | --- |
| `app-key` | `APP_KEY` is set, is not a placeholder and is at least 32 characters. The key itself is never printed. | CC6.1 | 164.312(a)(2)(iv) |
| `env-encrypted` | No env file committed to git holds a secret-shaped value in plaintext. The rule is the one `buddy env:check` uses: a value equal to its `.env.example` counterpart counts as a placeholder. Only key names are reported. `manual` outside a git repository. | CC6.1 | 164.312(a)(2)(iv) |
| `security-headers` | `STACKS_SECURITY_HEADERS_DISABLE` does not turn the headers off, `Cross-Origin-Opener-Policy` and `Permissions-Policy` are not turned off in `server.security`, and pages send a Content-Security-Policy: `csp` there is `'report-only'` or `true`, or it is unset and a profile sends it report-only. The frame, MIME and referrer headers are always sent. The detail names the policy JSON responses carry, and says when a profile ignores `STACKS_SECURITY_HEADERS_DISABLE`. | CC6.6 | 164.312(c)(1) |
| `hsts` | Pages send `Strict-Transport-Security`: `APP_URL` is https on a public host and `server.security.hsts` is not `false`. | CC6.7 | 164.312(e)(1), 164.312(e)(2)(ii) |
| `database-tls` | The default connection is encrypted in transit. SQLite passes (it is a local file), as does a server on the same host. Postgres and MySQL need `DB_SSL=true`, or a profile where the app is deployed, which turns TLS on with `DB_SSL` unset. A `DB_SSL` that turns TLS off there fails, because the app refuses to start on it. Turso and DynamoDB need an `https://`, `wss://` or `libsql://` address. | CC6.7 | 164.312(e)(1), 164.312(e)(2)(ii) |
| `idle-timeout` | An idle timeout applies, so an unused session stops working, and it is no longer than 60 minutes for SOC 2 or 30 minutes for HIPAA. The value is `auth.idleTimeout`, or 15 minutes when that is unset and `config/compliance.ts` sets a profile. The detail gives it. | CC6.1 | 164.312(a)(2)(iii) |
| `session-lifetime` | A session lifetime applies, so a session ends that long after sign-in however often it is refreshed, and it is no longer than 24 hours, the limit NIST SP 800-63B-4 recommends for its middle assurance level. The value is `auth.sessionLifetime`, or 12 hours when that is unset and `config/compliance.ts` sets a profile. See [Automatic logoff](/security/authentication#automatic-logoff). | CC6.1 | 164.312(a)(2)(iii) |
| `mfa` | Every account must have a second factor, an authenticator app or a passkey: `auth.mfa.required`, which a profile sets for every account. `manual` when only the holders of some roles must, naming them, for a person to confirm those roles cover everyone who reaches protected data. Fails when no account must, or when the setting cannot be read. See [Authentication](/security/authentication#requiring-a-second-factor). | CC6.1 | 164.312(d) |
| `password-policy` | A new password, at registration, a reset and a change, needs at least as many characters as the profile asks (12), is checked against known data breaches, and may not repeat the account's last 5. The values are `auth.passwordPolicy`, or the profile's when it is unset and `config/compliance.ts` sets a profile. The detail names the host the breach check asks. Fails naming each rule that falls short, or when the setting cannot be read. Running the check sends nothing to that host. See [Password policy](/security/authentication#password-policy). | CC6.1 | 164.308(a)(5)(ii)(D) |
| `api-key-lifetime` | A maximum lifetime applies to API keys, no longer than the profile's 90 days. The value is `auth.apiKeys.maxLifetime`, or 90 days when that is unset and `config/compliance.ts` sets a profile. A key made before the maximum keeps working, so the keys in the app's database are counted too: fails while any that is neither revoked nor expired never expires or outlives the maximum, and the fix is to rotate them. Counting is one read of the `api_keys` table, given 5 seconds. `manual` where the keys cannot be counted, as in a CI job with no database, saying why: a SQLite file that does not exist is not created. Fails when the setting cannot be read. See [API keys](/security/authentication#api-keys). | CC6.1, CC6.2 | 164.312(a)(1) |
| `access-review` | Always `manual`: a person reviews every account at least each quarter. `buddy access:review` lists them with their roles, direct permissions, second factors and last sign-in. See [Access Reviews](/compliance/access-reviews). | CC6.2, CC6.3 | 164.308(a)(4)(ii)(C) |
| `audit-trail` | Every loaded model with the `useAuth` trait (`User`, and CMS `Author` when the CMS is on) has `useAudit` or `useActivityLog`. | CC6.2, CC7.2 | 164.312(b) |
| `backups` | `buddy db:backup` has an offsite destination: `DB_BACKUP_DESTINATION`, or `backups.destination` in `config/database.ts`. | A1.2 | 164.308(a)(7)(ii)(A) |
| `backup-encryption` | A backup key is set and parses: `DB_BACKUP_KEY`, or `backups.key`, as `buddy db:backup-key` prints one. Only the key's id is printed. See [Encrypting dumps](/guide/buddy/db#encrypting-dumps). | CC6.1, CC6.7 | 164.312(a)(2)(iv), 164.312(e)(2)(ii) |
| `backup-recent` | The newest dump with a manifest in the backups directory is under 26 hours old. `manual` where the directory holds none, as on a laptop: run the check on the server that takes the backups. | A1.2 | 164.308(a)(7)(ii)(A) |
| `restore-test` | The newest receipt `buddy db:restore-test` wrote passed and is under 32 days old. `manual` where there is no receipt. See [Testing a restore](/guide/buddy/db#testing-a-restore). | A1.3 | 164.308(a)(7)(ii)(D) |
| `log-redaction` | Redaction is on: `scrub.enabled` in `config/logging.ts` is not `false`, and each entry in `scrub.keys` is a non-empty string or a RegExp, since the logger skips any other. The pass lists the keys the app adds to the framework's own. See [Redaction](/basics/logging#redaction). | CC6.1 | 164.308(a)(5)(ii)(D), 164.312(a)(1) |
| `log-retention` | Daily log files are kept at least as long as the standard asks: 366 days for SOC 2 and GDPR, 2,192 days (6 years) for HIPAA. `0` keeps every file under SOC 2 and HIPAA, and fails under GDPR (Art. 5(1)(e) storage limitation). Set with `retentionDays` in `config/logging.ts` or `LOG_RETENTION_DAYS`. | CC7.2 | 164.312(b), 164.316(b)(2)(i) |
| `audit-retention` | Audit rows are kept at least as long as the standard asks, by the same minimums (`0` fails under GDPR for storage limitation). The value is the one the daily audit prune uses: `AUDIT_RETENTION_DAYS`, then `auditRetentionDays` in `config/logging.ts`, then the app's own profile. See [Audit Logging](/compliance/audit-logging). | CC7.2 | 164.312(b), 164.316(b)(2)(i) |
| `gdpr-declarations` | Every loaded model's `personal` attributes and `traits.gdpr` rules resolve with no declaration problems, so `buddy gdpr:export`, `gdpr:erase` and `gdpr:prune` can run. Under `--profile gdpr`, every model holding personal data also declares a lawful `basis` and `purpose` (Art. 6 / Art. 30). | P4.2, P5.1 | |
| `processing-register` | Any committed `database/processing-register.md` (or `.json`) matches the current model declarations (same check as `buddy gdpr:register --check`). Under `--profile gdpr`, the register must be committed and current (Art. 30). | P1.1 | |

More checks arrive as the rest of the [compliance work](https://github.com/stacksjs/stacks/issues/3595) lands, each with its row here.

## Checking the AWS stack (`--cloud`)

Pass `--cloud` to also synthesize the AWS CloudFormation template from `config/cloud.ts` (through `withComplianceDefaults()`, the same way `buddy deploy` builds it) and check it locally without calling AWS:

```bash
./buddy compliance:check --cloud
./buddy compliance:check --cloud --profile hipaa --json
```

| Id | Passes when | SOC 2 | HIPAA |
| --- | --- | --- | --- |
| `cloud-cloudtrail` | The synthesized template has a multi-region, log-validated, KMS-encrypted CloudTrail trail (with annual key rotation on an in-stack KMS key) delivering to a KMS-encrypted, retained CloudWatch Logs group (kept at least 365 days for SOC 2 or 2,192 days for HIPAA), a retained, versioned, KMS-encrypted, public-access-blocked, TLS-only trail S3 bucket with server access logging, and a retained, public-access-blocked, TLS-only SSE-S3 (`AES256`) access-logs bucket. | CC7.2 | 164.312(b), 164.316(b)(2)(i) |
| `cloud-cis-alarms` | All 14 CIS AWS Foundations metric filters and alarms (Security Hub `CloudWatch.1` through `CloudWatch.14`) watch the trail's CloudWatch Logs group and notify an alert topic (KMS-encrypted when created in-stack). | CC7.2, CC7.3 | 164.308(a)(1)(ii)(D), 164.312(b) |
| `cloud-guardduty` | The synthesized template has an enabled `AWS::GuardDuty::Detector` and an enabled EventBridge rule routing `aws.guardduty` findings to an alert channel (KMS-encrypted with an EventBridge publish policy when the SNS topic is created in-stack). | CC7.2, CC7.3 | 164.308(a)(1)(ii)(D), 164.312(b) |
| `cloud-aws-config` | The synthesized template has an `AWS::Config::ConfigurationRecorder` recording all supported and global resources, an `AWS::Config::DeliveryChannel` with `S3KmsKeyArn` backed by a retained, versioned, KMS-encrypted, public-access-blocked, TLS-only S3 bucket with SSE-S3 (`AES256`) server access logging, and an enabled EventBridge rule routing `aws.config` findings to an alert channel. | CC7.1, CC7.2 | 164.308(a)(1)(ii)(D), 164.312(b) |
| `cloud-vpc-flow-logs` | Every VPC in the synthesized template has an `AWS::EC2::FlowLog` (`ALL` or `REJECT`) delivering to KMS-encrypted, retained CloudWatch Logs (at least 365 days for SOC 2 or 2,192 days for HIPAA). | CC6.6, CC7.2 | 164.312(b), 164.316(b)(2)(i) |
| `cloud-private-subnets` | The VPC defines at least two private subnets and places all ECS Fargate services (`AssignPublicIp: DISABLED`), RDS databases (`PubliclyAccessible` not `true`), and ElastiCache clusters in private subnets. | CC6.6 | 164.312(a)(1), 164.312(e)(1) |
| `cloud-ssh-restricted` | No security group or ingress rule in the synthesized template opens TCP port 22 (or all protocols) to `0.0.0.0/0` or `::/0`. | CC6.1, CC6.6 | 164.312(a)(1) |
| `cloud-alb-waf` | Every Application Load Balancer in the synthesized template has an `AWS::WAFv2::WebACLAssociation` pointing to a `REGIONAL` `AWS::WAFv2::WebACL` that includes `AWSManagedRulesCommonRuleSet` with an `OverrideAction`. Passes as not applicable when the template defines no ALB. | CC6.6 | 164.312(a)(1), 164.312(e)(1) |
| `cloud-alb-access-logs` | Every Application Load Balancer sets `access_logs.s3.enabled = true` and delivers to an SSE-S3 (`AES256`), retained, public-access-blocked, TLS-only logs bucket whose policy grants Elastic Load Balancing `s3:PutObject`. Passes as not applicable when the template defines no ALB. | CC7.2 | 164.312(b), 164.316(b)(2)(i) |
| `cloud-alb-deletion-protection` | Every Application Load Balancer sets `deletion_protection.enabled = true`. Passes as not applicable when the template defines no ALB. | A1.2, CC6.1 | 164.308(a)(7)(ii)(C) |

See [CloudTrail and the CIS alarms](/compliance/infrastructure#cloudtrail-and-the-cis-alarms), [GuardDuty and AWS Config](/compliance/infrastructure#guardduty-and-aws-config), [VPC flow logs, private subnets and SSH](/compliance/infrastructure#vpc-flow-logs-private-subnets-and-ssh), and [Load balancer WAF, access logs and deletion protection](/compliance/infrastructure#load-balancer-waf-access-logs-and-deletion-protection) for what a compliance profile generates and how to override it in `config/cloud.ts`.

## The JSON report

`--json` prints only the report, so it can be piped or saved:

```json
{
  "version": 1,
  "profile": "soc2",
  "configured": "soc2",
  "generatedAt": "2026-12-04T15:41:31.350Z",
  "summary": { "pass": 10, "fail": 1, "manual": 4 },
  "checks": [
    {
      "id": "backups",
      "title": "Database backups are copied offsite",
      "status": "fail",
      "soc2": ["A1.2"],
      "hipaa": ["164.308(a)(7)(ii)(A)"],
      "gdpr": ["Art. 32(1)(c)"],
      "detail": "No backup destination is set, so `buddy db:backup` dumps stay on the same disk as the database.",
      "fix": "Set `backups.destination` in config/database.ts (or DB_BACKUP_DESTINATION), for example `disk://backups`."
    }
  ]
}
```

- `profile` is the standard the checks used; `configured` is what `config/compliance.ts` sets (`false` when nothing).
- `fix` is `null` on a pass.
- Check ids are stable. `version` changes only when a field changes meaning or goes away.

To upload the report to a compliance platform along with the settings, access review, backup records and audit chains behind it, collect a bundle with `buddy compliance:evidence`. See [Compliance Evidence](/compliance/evidence).

The checks are also a library. `@stacksjs/compliance` exports `runComplianceChecks(inputs, { profile })`, `COMPLIANCE_CHECKS` and `formatComplianceReport()`, so other tools get the same answer from the same inputs.

## What it cannot check

The command reads the app (and, with `--cloud`, the CloudFormation template `config/cloud.ts` synthesizes). It cannot see your live AWS account, your GitHub settings, or anything outside the code: written policies, training, vendor agreements, the risk analysis, penetration tests. See [Compliance Profile](/compliance/profile) for that list, [Secure Development](/compliance/secure-development) for the GitHub side, and [Infrastructure](/compliance/infrastructure) for what a deploy and `buddy cloud:harden` set in the AWS account.
