---
title: Compliance Profile
description: One setting that holds a Stacks app to SOC 2, HIPAA or GDPR defaults, without changing anything you configured yourself.
---
# Compliance Profile

Much of what a SOC 2, HIPAA or GDPR audit asks about is a setting somewhere in a Stacks app: how long audit records are kept, whether backups are encrypted and copied offsite, whether a restore is tested. Each has a default that suits most apps. The compliance profile is one switch that moves those defaults to what the standard expects. [SOC 2](/compliance/soc2), [HIPAA](/compliance/hipaa) and [GDPR](/compliance/gdpr) say what each standard asks.

```ts
// config/compliance.ts
import type { ComplianceConfig } from '@stacksjs/types'

export default {
  profile: 'soc2', // false, 'soc2', 'hipaa' or 'gdpr'
} satisfies ComplianceConfig
```

- `false`, the default, changes nothing.
- `'soc2'` applies the defaults a SOC 2 audit looks for.
- `'hipaa'` applies everything `'soc2'` does, plus what the HIPAA Security Rule adds. Use it for an app that stores protected health information.
- `'gdpr'` applies the technical and organisational security defaults aligned with GDPR Art. 25 and Art. 32, plus bounded 1-year retention (Art. 5(1)(e)). Pair it with `personal` attributes, `traits.gdpr` declarations and `buddy gdpr:register`.

## Your settings still win

A profile only fills in settings you left unset. If `config/auth.ts` or any other config file sets a value explicitly, that value is used under every profile, even when it is `false` or `0`. So you can adopt a profile and keep the exceptions your app needs.

Two rules are the exception, and only [where the app is deployed](#where-the-app-is-deployed): TLS to a database on another host, and the security headers. There a profile refuses a `DB_SSL` that turns TLS off, and ignores `STACKS_SECURITY_HEADERS_DISABLE`.

A misspelled profile, such as `'HIPAA'` or `'soc-2'`, is an error: the type check rejects it, config validation reports it, and reading it at runtime throws. An app that asked for HIPAA never runs with no profile by accident.

## What each profile sets

`gdpr` sets the same defaults as `soc2` (technical and organisational security under Art. 32 with bounded 366-day retention under Art. 5(1)(e)), and `buddy compliance:check --profile gdpr` additionally enforces finite log/audit retention, lawful `basis`/`purpose` on personal-data models, and a fresh Article 30 processing register.

| Setting | No profile | `soc2` / `gdpr` | `hipaa` | Why |
| --- | --- | --- | --- | --- |
| Audit record retention (`logging.auditRetentionDays`) | every row kept | 366 days | 2,192 days (6 years) | SOC 2 auditors sample a year of evidence. HIPAA requires six years for security documentation (45 CFR 164.316(b)(2)). |
| Activity feed retention (`logging.activityRetentionDays`) | every row kept | 366 days | 2,192 days (6 years) | The `activities` feed records who changed what, so it is kept as long as the audit records it helps explain. |
| Request log retention (`logging.requestRetentionDays`) | every row kept | 366 days | 2,192 days (6 years) | The `requests` table is the access log an auditor samples (SOC 2 CC7.2, HIPAA 164.312(b)). |
| Encrypted backups (`database.backups.encrypt`) | off | on | on | `buddy db:backup` fails without a backup key rather than write a plaintext dump (SOC 2 CC6.1, HIPAA 164.312(a)(2)(iv)). |
| Offsite backups (`database.backups.requireDestination`) | off | on | on | A production backup fails without an offsite destination (SOC 2 A1.2, HIPAA 164.308(a)(7)(ii)(A)). |
| Daily backup (`database.backups.schedule`) | off | on | on | The scheduler runs `buddy db:backup` every day at 02:30 where the app is deployed (SOC 2 A1.2, HIPAA 164.308(a)(7)(ii)(A)). |
| Monthly restore test (`database.backups.restoreTest`) | off | on | on | The scheduler runs `buddy db:restore-test` on the first of every month at 05:00, with a dated receipt (SOC 2 A1.3, HIPAA 164.308(a)(7)(ii)(D)). |
| A value that does not decrypt fails the read (`database.encryptedAttributes.throwOnDecryptFailure`) | off: it reads as `null` | on | on | A replaced key or a changed value is an error someone sees, not data that reads as empty (SOC 2 CC6.1, HIPAA 164.312(c)(1)). The failure is reported under every profile. See [Encryption](/security/encryption#when-a-value-does-not-decrypt). |
| Idle timeout (`auth.idleTimeout`) | off | 15 minutes | 15 minutes | A session nobody has used for 15 minutes ends, and a refresh does not bring it back (SOC 2 CC6.1, HIPAA 164.312(a)(2)(iii)). 15 minutes is the inactivity limit NIST SP 800-63B-4 gives its highest assurance level. |
| Session lifetime (`auth.sessionLifetime`) | off | 12 hours | 12 hours | A session ends 12 hours after sign-in, however often it is refreshed, which is NIST's overall limit for the same level. |
| Security events (`auth.securityEvents`) | off: announced, not recorded | on | on | Each sign-in, refused sign-in and sign-out, and each change to a password, second factor, role, permission, token or API key, is recorded in `security_events`, a hash chain (SOC 2 CC7.2, HIPAA 164.308(a)(5)(ii)(C) and 164.312(b)). See [Audit Logging](/compliance/audit-logging#security-events). |
| Transactional identity auditing (`auth.identityAudit`) | off | on | on | Built-in identity writes and their `model_audits` entries commit together (SOC 2 CC6.2, CC7.2 and HIPAA 164.312(b)). See [Audit Logging](/compliance/audit-logging). |
| A password policy (`auth.passwordPolicy`) | 8 characters | 12 characters, the breach check and none of the last 5 | the same | A new password, at registration, a reset or a change, has 12 characters, is not in a known data breach and is none of the account's last 5 (SOC 2 CC6.1, HIPAA 164.308(a)(5)(ii)(D)). The breach check sends only the first 5 characters of the password's hash. See [Authentication](/security/authentication#password-policy). |
| API key lifetime (`auth.apiKeys.maxLifetime`) | none | 90 days | 90 days | A key made without an expiry expires 90 days after it is made, and no key may be made or changed to outlive that (SOC 2 CC6.1 and CC6.2, HIPAA 164.312(a)(1)). 90 days is the rotation period the CIS AWS Foundations Benchmark sets for access keys. A key made earlier keeps working: rotate it. See [Authentication](/security/authentication#api-keys). |
| A second factor (`auth.mfa.required`) | off | every account | every account | An account without an authenticator app or a passkey is sent to set one up after it signs in, and reaches nothing else until it has one (SOC 2 CC6.1, HIPAA 164.312(d)). See [Authentication](/security/authentication#requiring-a-second-factor). |
| Remember-me cookies (`auth.rememberMe`) | on | off | off | A remember-me cookie signs a person back in without a password, which would undo the two limits above. See [Authentication](/security/authentication#automatic-logoff). |
| TLS to a database on another host (`DB_SSL`) | when `DB_SSL` is `true` | required where deployed | required where deployed | Postgres and MySQL connections are encrypted with `DB_SSL` unset, and a `DB_SSL` that turns TLS off stops the app at boot (SOC 2 CC6.7, HIPAA 164.312(e)(1)). See [Encryption](/security/encryption#to-the-database). |
| Page Content-Security-Policy (`server.security.csp`) | none | report-only | report-only | The browser reports what the default policy would block, and blocks nothing (SOC 2 CC6.6, HIPAA 164.312(c)(1)). Set `csp: true` to enforce it once the reports are quiet. Pages under a policy are not cached. See [Encryption](/security/encryption#to-the-browser). |
| API Content-Security-Policy (`STACKS_CSP`) | none | `default-src 'none'; frame-ancestors 'none'` | the same | JSON responses carry the strictest policy, which breaks nothing because a browser never runs JSON. |
| `STACKS_SECURITY_HEADERS_DISABLE` | turns the security headers off | ignored where deployed | ignored where deployed | The headers are part of what the profile promises, so a stray variable cannot remove them from a deployed app. |
| CloudTrail and the 14 CIS alarms (`infrastructure.security.cloudtrail` in `config/cloud.ts`) | off | on (365-day log retention) | on (2,192-day log retention) | `buddy deploy` generates a multi-region, KMS-encrypted, log-validated CloudTrail trail delivering to CloudWatch Logs, retained and logged S3 storage, and all 14 CIS AWS Foundations alarms (SOC 2 CC7.2 and CC7.3, HIPAA 164.308(a)(1)(ii)(D), 164.312(b) and 164.316(b)(2)). Check locally with `buddy compliance:check --cloud`. See [Infrastructure](/compliance/infrastructure#cloudtrail-and-the-cis-alarms). |
| GuardDuty threat detection (`infrastructure.security.guardDuty` in `config/cloud.ts`) | off | on | on | `buddy deploy` enables a GuardDuty detector in the stack's Region with S3, EBS malware, RDS login and Lambda network protection, routing findings to the security alert SNS topic via EventBridge (SOC 2 CC7.2 and CC7.3, HIPAA 164.308(a)(1)(ii)(D) and 164.312(b)). Check locally with `buddy compliance:check --cloud`. See [Infrastructure](/compliance/infrastructure#guardduty-and-aws-config). |
| AWS Config recording (`infrastructure.security.awsConfig` in `config/cloud.ts`) | off | on | on | `buddy deploy` enables continuous AWS Config recording of all supported and global resources to a retained, KMS-encrypted, access-logged S3 delivery channel, routing `NON_COMPLIANT` findings to alerts via EventBridge (SOC 2 CC7.1 and CC7.2, HIPAA 164.308(a)(1)(ii)(D) and 164.312(b)). Check locally with `buddy compliance:check --cloud`. See [Infrastructure](/compliance/infrastructure#guardduty-and-aws-config). |
| VPC flow logs (`infrastructure.network.flowLogs` in `config/cloud.ts`) | off | on (365-day log retention) | on (2,192-day log retention) | `buddy deploy` attaches VPC Flow Logs (`ALL` traffic) delivering to KMS-encrypted, retained CloudWatch Logs (SOC 2 CC6.6 and CC7.2, HIPAA 164.312(b) and 164.316(b)(2)). Check locally with `buddy compliance:check --cloud`. See [Infrastructure](/compliance/infrastructure#vpc-flow-logs-private-subnets-and-ssh). |
| Private app subnets and closed SSH (`infrastructure.network.privateSubnets`, `infrastructure.compute.sshCidrs`) | off (AWS SSH closed) | on (Hetzner SSH closed until `sshCidrs` is set) | the same | Places ECS Fargate services (`AssignPublicIp: DISABLED`), realtime, ElastiCache, EFS and RDS databases in private subnets behind NAT egress, and keeps port 22 closed to the public internet (SOC 2 CC6.1 and CC6.6, HIPAA 164.312(a)(1) and 164.312(e)(1)). See [Infrastructure](/compliance/infrastructure#vpc-flow-logs-private-subnets-and-ssh). |
| Load balancer WAF, access logs and deletion protection (`infrastructure.loadBalancer.{waf,accessLogs,deletionProtection}` in `config/cloud.ts`) | off | on | on | Attaches a regional AWS WAFv2 Web ACL (`AWSManagedRulesCommonRuleSet`) directly to the ALB, delivers access logs to a retained SSE-S3 logs bucket, and enables deletion protection (SOC 2 CC6.1, CC6.6, CC7.2 and A1.2; HIPAA 164.308(a)(7)(ii)(C), 164.312(a)(1), 164.312(b) and 164.312(e)(1)). See [Infrastructure](/compliance/infrastructure#load-balancer-waf-access-logs-and-deletion-protection). |
| A standby for each database (`multiAZ` in `config/cloud.ts`) | off | off | on | `buddy deploy` gives each Postgres and MySQL database a standby in a second availability zone, which RDS fails over to (HIPAA 164.308(a)(7)(ii)(C)). It about doubles the instance's cost. See [Infrastructure](/compliance/infrastructure#a-standby-in-a-second-zone). |

The audit retention is applied by a daily prune of the audit tables, and the activity and request retention by the daily retention run. See [Audit Logging](/compliance/audit-logging#retention). The backup settings need a backup key and a destination from you, and `buddy deploy` refuses a release that lacks them. See [Backups](/compliance/backups).

More rows arrive as the rest of the compliance work lands. The [tracking issue](https://github.com/stacksjs/stacks/issues/3595) lists what is planned: encryption at rest.

## Where the app is deployed

The profile's defaults apply everywhere. The rules that refuse or override something the app asked for, and the daily backup and monthly restore test, wait for a deployed app, so that a developer's database container without TLS, or a local proxy that sets its own headers, keeps working.

An app is deployed when:

- `APP_ENV` is `production`, `prod`, `staging` or `stage`;
- or else `APP_URL` is set to a host other than this machine (`localhost`, a `*.localhost` or `.test` name, or a loopback address);
- or else `APP_ENV` is set to any name but `local`, `dev`, `development`, `test` or `testing`.

So `staging` counts as deployed, and so does an app that kept the `APP_ENV=development` it got from `.env.example`, as long as its `APP_URL` is its public address. The dashboard gate and the auth cookie policy decide the same way. `deployedComplianceProfile()` from `@stacksjs/config` gives the profile where these rules apply, and `false` anywhere else.

## See what is still missing

`buddy compliance:check` holds the app to its profile, or to `--profile soc2|hipaa|gdpr`, and reports each control as pass, fail or a manual check, mapped to SOC 2 criteria, HIPAA sections and GDPR articles. It exits non-zero on a gap, so a deploy can gate on it. See [Compliance Check](/guide/buddy/compliance).

## Reading a profile in your own code

Packages read these settings through `complianceDefault()` from `@stacksjs/config`, and your code can do the same:

```ts
import { complianceDefault, complianceProfile } from '@stacksjs/config'

complianceProfile() // false, 'soc2', 'hipaa' or 'gdpr'

// Pass your app's own setting, or undefined when it has none. You get that
// setting, or the profile's value, or the fallback in the last argument.
const days = complianceDefault('auditRetentionDays', mySetting, 0)
```

The profiles and their values are exported as `COMPLIANCE_PROFILES`.

## What a profile cannot do

A profile configures software, and only the settings in the table above. The database TLS it requires does not check the server's certificate: [`buddy compliance:check`](/guide/buddy/compliance) says what is still open.

SOC 2, HIPAA and GDPR also need things no framework can provide: written policies, security training, a risk analysis, vendor agreements (a Business Associate Agreement for HIPAA or Data Processing Agreement for GDPR with AWS and every other vendor), access reviews and penetration tests. [SOC 2](/compliance/soc2#what-stays-with-your-organization), [HIPAA](/compliance/hipaa#what-stays-with-your-organization) and [GDPR](/compliance/gdpr#what-stays-with-your-organization) list them. For access reviews, Stacks gives the reviewer the list: see [Access Reviews](/compliance/access-reviews). See [Secure Development](/compliance/secure-development) for the GitHub side.
