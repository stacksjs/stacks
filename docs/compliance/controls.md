---
title: Control Matrix
description: Every security and privacy control a Stacks app provides, in one table - the SOC 2 criteria, HIPAA sections and GDPR articles it supports, the feature that does it, the setting that turns it on, and the evidence that shows it.
---
# Control Matrix

An audit asks the same three questions about every control: what requirement it answers, what makes it true, and what shows that it is. This page answers them for each control a Stacks app provides. Copy the rows you rely on into your own list of controls, and change the wording to what your organization does.

How to read a row:

- **SOC 2**, **HIPAA** and **GDPR** name the criteria, sections and articles the control supports. [SOC 2](/compliance/soc2), [HIPAA](/compliance/hipaa) and [GDPR](/compliance/gdpr) say what each one asks.
- **Setting** is what turns the control on. "Always on" means there is nothing to set.
- **Evidence** is what you hand over. A name in code style ending in `.json` is a file in the bundle [`buddy compliance:evidence`](/compliance/evidence) writes. A check is a row in [`buddy compliance:check`](/guide/buddy/compliance), which the bundle includes as `compliance-check.json`.

A control marked "not yet" is one the app cannot enforce today. Write it down as it is.

You can also inspect every automated control, download written policy templates, browse the SOC 2 / HIPAA / GDPR criteria catalog, review auto-detected subprocessors and live risks, and collect evidence bundles directly in the Admin Panel at `/security/compliance` (see [Compliance Center](/dashboard/compliance)).

## Signing in

| Control | SOC 2 | HIPAA | What does it | Setting | Evidence |
| --- | --- | --- | --- | --- | --- |
| Each person signs in as themselves | CC6.1 | 164.312(a)(2)(i) | One account for each email address | Always on | `access-review.json` |
| Passwords are stored as hashes | CC6.1 | 164.308(a)(5)(ii)(D) | bcrypt at cost 12, or argon2id | `config/hashing.ts` | `authentication.json` |
| New passwords meet a password policy | CC6.1 | 164.308(a)(5)(ii)(D) | At registration, a reset and a change: 12 characters, not in a known data breach, and none of the account's last 5 under a profile. 8 characters and nothing else without one. | `passwordPolicy` in `config/auth.ts` | The `password-policy` check, `authentication.json` |
| Guessing is stopped | CC6.1 | 164.308(a)(5)(ii)(C) | Five failed sign-ins lock the address for 15 minutes | Always on | None collected. |
| Sign-ins and account changes are recorded | CC7.2 | 164.308(a)(5)(ii)(C), 164.312(b) | Each sign-in, refused sign-in and sign-out, and each change to a password, second factor, role, permission, token or API key, with who, from where and when, in a hash chain | `securityEvents` in `config/auth.ts`, on under a profile | The `security_events` table. See [Audit Logging](/compliance/audit-logging#security-events). |
| An unused session ends | CC6.1 | 164.312(a)(2)(iii) | The idle timeout, 15 minutes under a profile, which a refresh does not undo | `idleTimeout` in `config/auth.ts` | The `idle-timeout` check, `authentication.json` |
| A session ends a fixed time after sign-in | CC6.1 | 164.312(a)(2)(iii) | The session lifetime, 12 hours under a profile, tokens that expire, and remember-me cookies off under a profile | `sessionLifetime`, `rememberMe`, `tokenExpiry` and `refreshTokenExpiry` in `config/auth.ts` | The `session-lifetime` check, `authentication.json` |
| Sign-in takes more than a password | CC6.1 | 164.312(d) | An authenticator app or a passkey on every account, or on the holders of the roles you name. An account without one is held at setting one up. | `mfa.required` in `config/auth.ts`, every account under a profile | The `mfa` check, `authentication.json`. `access-review.json` lists each account's second factors. |
| An API key does not live forever | CC6.1, CC6.2 | 164.312(a)(1) | A key made without an expiry is given one, 90 days after it is made under a profile, and no key may be made or changed to outlive that. A key made earlier keeps working until it is rotated. | `apiKeys.maxLifetime` in `config/auth.ts` | The `api-key-lifetime` check, which counts the keys in use, `authentication.json` |

See [Authentication](/security/authentication).

## What an account may do

| Control | SOC 2 | HIPAA | What does it | Setting | Evidence |
| --- | --- | --- | --- | --- | --- |
| Access is granted by role | CC6.3 | 164.308(a)(4), 164.312(a)(1) | Roles, permissions, gates and policies. A new app's `access-admin` gate asks for an admin role, never an email address | `app/Gates.ts`, `app/Policies/`, and the roles you grant | `access-review.json` |
| Data is reached only by those it belongs to | CC6.1 | 164.312(a)(1) | Generated routes need a signed-in user and scope rows to their owner | `middleware` and `ownership` on the model, `api.rowScoping` in `config/security.ts` | The model files, in git |
| Administrators are named | CC6.3 | 164.308(a)(4) | `buddy seed:admins` grants the admin role to a list of addresses | `admins` in `config/auth.ts` | `access-review.json` |
| Someone reviews who has access | CC6.2, CC6.3 | 164.308(a)(4)(ii)(C) | `buddy access:review` lists every account with its roles, permissions, second factors and last sign-in | None: a person runs it | The `access-review` check, which a person confirms. The exported list, signed and dated. |
| Access is removed when it is no longer needed | CC6.2 | 164.308(a)(3)(ii)(C) | [`buddy user:disable`](/security/authorization#offboarding), or **Disable account** in the dashboard: the account cannot sign in, and its sessions, tokens and API keys are revoked. The reviewer removes the roles that are no longer needed | None: a person runs it | `user:disabled` in `security_events`, and the list before and after the review |
| Support access to an account is recorded | CC7.2 | 164.312(b) | Each support session is written to a hash chain, with its reason | Always on when support access is used | `audit-log.json`, `buddy audit-log:export` |

See [Authorization](/security/authorization) and [Access Reviews](/compliance/access-reviews).

## Encryption

| Control | SOC 2 | HIPAA | What does it | Setting | Evidence |
| --- | --- | --- | --- | --- | --- |
| The app's key is strong and set | CC6.1 | 164.312(a)(2)(iv) | `buddy key:generate` | `APP_KEY` | The `app-key` check |
| No secret sits in git in plaintext | CC6.1 | 164.312(a)(2)(iv) | Env files with encrypted values | `buddy env:set`, `buddy env:encrypt` | The `env-encrypted` check |
| Sensitive columns are encrypted | CC6.1 | 164.312(a)(2)(iv) | Model attributes marked `encrypted` | `encrypted: true` on the attribute | The model files, in git |
| A value that does not decrypt is seen | CC6.1, CC7.2 | 164.312(c)(1) | Each failure goes to the error reporter, and the read fails under a profile | `throwOnDecryptFailure` under `encryptedAttributes` in `config/database.ts`, or the profile | The error reporter's records |
| Pages are served over HTTPS only | CC6.7 | 164.312(e)(1), 164.312(e)(2)(ii) | `Strict-Transport-Security` | An HTTPS `APP_URL` | The `hsts` check, `transport.json` |
| The browser is told what a page may do | CC6.6 | 164.312(c)(1) | The security headers, a page Content-Security-Policy, and a strict one on API responses | `csp` under `server.security`, or the profile, which sends it report-only | The `security-headers` check, `transport.json` |
| The database connection is encrypted | CC6.7 | 164.312(e)(1), 164.312(e)(2)(ii) | TLS to Postgres or MySQL | `DB_SSL=true`, or the profile where the app is deployed | The `database-tls` check |

See [Encryption](/security/encryption).

## Records

| Control | SOC 2 | HIPAA | What does it | Setting | Evidence |
| --- | --- | --- | --- | --- | --- |
| Changes are recorded, and an edited record shows | CC6.2, CC7.2 | 164.312(b) | `model_audits`, kept as a hash chain | `useAudit: true` on the model | The `audit-trail` check, `audit-log.json`, `buddy audit-log:export` |
| Audit records are kept long enough | CC7.2 | 164.312(b), 164.316(b)(2)(i) | A daily prune that keeps the retention | `auditRetentionDays` in `config/logging.ts`, or the profile | The `audit-retention` check, `retention.json` |
| Log files are kept long enough | CC7.2 | 164.312(b), 164.316(b)(2)(i) | The log rotation's retention | `retentionDays` in `config/logging.ts` | The `log-retention` check, `retention.json` |
| The activity feed and the request log are kept | CC7.2 | 164.312(b) | The daily retention run | `activityRetentionDays` and `requestRetentionDays`, or the profile. `captureRequests` in `config/server.ts` turns the request log on. | `retention.json` |

See [Audit Logging](/compliance/audit-logging).

## Backups

| Control | SOC 2 | HIPAA | What does it | Setting | Evidence |
| --- | --- | --- | --- | --- | --- |
| Backups are taken every day | A1.2 | 164.308(a)(7)(ii)(A) | `buddy db:backup`, run by the scheduler | `backups.schedule` in `config/database.ts`, or the profile | The `backup-recent` check, `backups.json` |
| Backups survive losing the server | A1.2 | 164.308(a)(7)(ii)(A) | Each dump is copied offsite | `backups.destination`, or `DB_BACKUP_DESTINATION` | The `backups` check, `backups.json` |
| Backups are encrypted | CC6.1, CC6.7 | 164.312(a)(2)(iv), 164.312(e)(2)(ii) | Each dump is encrypted before it is written | `DB_BACKUP_KEY` | The `backup-encryption` check, `backups.json` |
| A restore is tested | A1.3 | 164.308(a)(7)(ii)(D) | `buddy db:restore-test`, run every month | `backups.restoreTest`, or the profile | The `restore-test` check, the dated receipt in `backups.json` |

See [Backups](/compliance/backups).

## The AWS account

Nothing in the evidence bundle shows these: they are read from the account, by an auditor or by a compliance platform with a read-only role.

| Control | SOC 2 | HIPAA | What does it | Setting | Evidence |
| --- | --- | --- | --- | --- | --- |
| An instance's credentials cannot be read with a forged request | CC6.1, CC6.6 | 164.312(a)(1) | IMDSv2 on every instance | Always on | The instance's metadata options |
| Data is encrypted on its way to storage | CC6.7 | 164.312(e)(1), 164.312(e)(2)(ii) | Every bucket refuses a request without TLS | Always on | The bucket's policy |
| A role reaches only what it needs | CC6.1, CC6.3 | 164.308(a)(4), 164.312(a)(1) | Server and container roles name the app's own resources | Always on | The role's policies |
| Stored data is encrypted | CC6.1 | 164.312(a)(2)(iv) | Encrypted buckets and disks | `encryption: 'kms'` for a key of yours | The bucket's and the volume's settings |
| Logs outlive the stack that wrote them | CC7.2 | 164.312(b) | A bucket that is kept when the stack is deleted | `retain: true` on the bucket | The bucket |
| AWS API activity is recorded in every Region | CC7.2 | 164.312(b), 164.316(b)(2)(i) | Multi-region, KMS-encrypted, log-validated CloudTrail delivering to CloudWatch Logs and retained, logged S3 storage | `infrastructure.security.cloudtrail`, or the profile | The `cloud-cloudtrail` check (`buddy compliance:check --cloud`), and the trail in AWS |
| Suspicious AWS account changes raise alarms | CC7.2, CC7.3 | 164.308(a)(1)(ii)(D), 164.312(b) | 14 CIS AWS Foundations metric filters and alarms (CloudWatch.1 to CloudWatch.14) on the CloudTrail log group | `infrastructure.security.cloudtrail`, or the profile | The `cloud-cis-alarms` check (`buddy compliance:check --cloud`), and the alarms in AWS |
| Threat detection monitors the AWS account | CC7.2, CC7.3 | 164.308(a)(1)(ii)(D), 164.312(b) | GuardDuty detector with EventBridge findings routed to a KMS-encrypted SNS alert topic | `infrastructure.security.guardDuty`, or the profile | The `cloud-guardduty` check (`buddy compliance:check --cloud`), and the detector in AWS |
| AWS resource configurations are recorded continuously | CC7.1, CC7.2 | 164.308(a)(1)(ii)(D), 164.312(b) | AWS Config recorder and KMS-encrypted, retained, access-logged delivery channel with non-compliant findings routed to alerts | `infrastructure.security.awsConfig`, or the profile | The `cloud-aws-config` check (`buddy compliance:check --cloud`), and the recorder in AWS |
| VPC network traffic is logged | CC6.6, CC7.2 | 164.312(b), 164.316(b)(2)(i) | VPC Flow Logs delivering to KMS-encrypted, retained CloudWatch Logs | `infrastructure.network.flowLogs`, or the profile | The `cloud-vpc-flow-logs` check (`buddy compliance:check --cloud`), and the flow log in AWS |
| App workloads and databases run in private subnets | CC6.6 | 164.312(a)(1), 164.312(e)(1) | Private subnets with NAT egress, ECS `AssignPublicIp: DISABLED`, private RDS and cache subnet groups | `infrastructure.network.privateSubnets`, or the profile | The `cloud-private-subnets` check (`buddy compliance:check --cloud`), and the VPC subnets in AWS |
| SSH port 22 is closed to the public internet | CC6.1, CC6.6 | 164.312(a)(1) | Port 22 closed by default on AWS (SSM for access), or restricted strictly to `sshCidrs` on AWS and Hetzner | `infrastructure.compute.sshCidrs`, or the profile | The `cloud-ssh-restricted` check (`buddy compliance:check --cloud`), and the security group or Hetzner firewall |
| A web application firewall sits on the load balancer | CC6.6 | 164.312(a)(1), 164.312(e)(1) | Regional AWS WAFv2 Web ACL with `AWSManagedRulesCommonRuleSet` attached directly to each ALB | `infrastructure.loadBalancer.waf`, or the profile | The `cloud-alb-waf` check (`buddy compliance:check --cloud`), and the WAFv2 Web ACL association in AWS |
| Load balancer requests are logged | CC7.2 | 164.312(b), 164.316(b)(2)(i) | ALB access logs delivered to a retained, TLS-only SSE-S3 logs bucket | `infrastructure.loadBalancer.accessLogs`, or the profile | The `cloud-alb-access-logs` check (`buddy compliance:check --cloud`), and the ALB attributes and logs bucket in AWS |
| The load balancer cannot be deleted by accident | A1.2, CC6.1 | 164.308(a)(7)(ii)(C) | `deletion_protection.enabled` set to `true` on every ALB | `infrastructure.loadBalancer.deletionProtection`, or the profile | The `cloud-alb-deletion-protection` check (`buddy compliance:check --cloud`), and the ALB attributes in AWS |
| A database cannot be reached from the internet | CC6.1, CC6.6 | 164.312(a)(1) | Private subnets, no public address, and a security group that admits only the stack's own compute | Always on | The instance's network settings |
| A database's storage is encrypted | CC6.1 | 164.312(a)(2)(iv) | Encryption on every database | `kmsKeyId` for a key of yours | The instance's storage settings |
| A database's backups are kept at least a week | A1.2 | 164.308(a)(7)(ii)(A) | 7 days of automated backups | `backupRetentionDays`, 7 to 35 | The instance's backup retention |
| A database keeps running when its zone fails | A1.2 | 164.308(a)(7)(ii)(C) | A standby in a second availability zone | `multiAZ`, or the `hipaa` profile | The instance's Multi-AZ setting |
| No database password is written down | CC6.1 | 164.312(a)(1) | A master password generated in AWS Secrets Manager | Always on | The template, which holds only a reference to the secret |
| IAM passwords are long, mixed and not reused | CC6.1 | 164.308(a)(5)(ii)(D), 164.312(d) | `buddy cloud:harden` | None: run it once for each account | The account's password policy, or `buddy cloud:harden --dry-run` saying there is nothing to change |
| Someone is told when the root user is used | CC7.2 | 164.308(a)(1)(ii)(D), 164.312(b) | `buddy cloud:harden` | An address for the alarm, and a CloudTrail trail that delivers to CloudWatch Logs | The alarm, and the same dry run |

See [Infrastructure](/compliance/infrastructure).

## Development

These are read from GitHub.

| Control | SOC 2 | HIPAA | What does it | Setting | Evidence |
| --- | --- | --- | --- | --- | --- |
| A change is tested and approved before release | CC8.1 | | The `Lint`, `Typecheck`, `Test` and `Security scan` checks | A ruleset on the default branch that requires them and a review | The ruleset, and the pull requests |
| Vulnerabilities are found | CC7.1 | 164.308(a)(1)(ii)(B) | `buddy security:scan`, CodeQL, dependency review, Dependabot alerts | A new app's CI, and Dependabot alerts in GitHub | The CI runs, and `.security-ignore.json` for what was accepted |
| Developers sign in with a second factor | CC6.1 | 164.312(d) | GitHub's organization setting | Require two-factor authentication | The organization's settings |

See [Secure Development](/compliance/secure-development).

## Data handling

| Control | SOC 2 | HIPAA | GDPR | What does it | Setting | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| Secrets are kept out of the logs | CC6.1 | 164.308(a)(5)(ii)(D), 164.312(a)(1) | Art. 5(1)(c), Art. 25(1), Art. 32(1)(b) | Passwords, tokens, keys, one-time codes and encrypted attributes become `[REDACTED]` before a line is written or sent | Always on. `scrub.keys` in `config/logging.ts` adds keys | The `log-redaction` check |
| Malicious files are kept out | CC6.8 | 164.308(a)(5)(ii)(B) | Art. 32(1)(b) | Uploads and attachments are scanned, and a detection is quarantined | `driver` and `failClosed` in `config/malware.ts` | The records under `storage/quarantine/` |
| Data is deleted when its time is up | C1.2, P4.2, P4.3 | | Art. 5(1)(e) | A retention declared on the model, applied every day by `buddy gdpr:prune` | `retention` in the model's `gdpr` trait | The `gdpr-declarations` check, the `retention` rows in `gdpr_requests`, `processing-register.json` |
| A person can get a copy of their data, and have it erased | P5.1 | | Art. 6(1), Art. 15, Art. 17, Art. 20 | Access exports and erasure from what the models declare | `personal` attributes and the `gdpr` trait (`basis`, `purpose`, `erasure`) | The `gdpr-declarations` check, the rows in `gdpr_requests`, `processing-register.json` |
| Processing activities are recorded and kept current | P1.1 | | Art. 30 | `buddy gdpr:register` generates the register from your models; `--check` fails on drift | `personal` attributes and `traits.gdpr`, committed at `database/processing-register.md` (or `.json`) | The `processing-register` check, `processing-register.json` |

The C and P criteria belong to SOC 2's optional confidentiality and privacy categories. See [GDPR](/compliance/gdpr), [Malware Scanning](/guide/malware-scanning) and [Personal Data and GDPR](/guide/gdpr).

## Controls with no software

A list of controls is not complete with these rows alone. Policies, training, the risk analysis, vendor agreements, incident response, recovery plans and penetration tests are written and done by people:

- [What stays with your organization, for SOC 2](/compliance/soc2#what-stays-with-your-organization)
- [What stays with your organization, for HIPAA](/compliance/hipaa#what-stays-with-your-organization)
- [What stays with your organization, for GDPR](/compliance/gdpr#what-stays-with-your-organization)
