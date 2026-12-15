---
title: HIPAA
description: What the HIPAA Security Rule asks of an app that holds health information - the agreement to accept with AWS, which safeguards a Stacks app provides for each section of the rule, and what stays with your organization.
---
# HIPAA

HIPAA applies when an app holds protected health information (PHI): health data that can be tied to a person, kept by or for a health plan, a clearinghouse or a health care provider. If those organizations are your customers, you are their business associate, and the Security Rule applies to you as it does to them.

There is no HIPAA certificate. Nobody certifies an app or a cloud as compliant. There is the rule, the safeguards your organization applies, and the record that shows you applied them.

This page follows the Security Rule ([45 CFR Part 164, Subpart C](https://www.ecfr.gov/current/title-45/subtitle-A/subchapter-C/part-164/subpart-C)) section by section: what a Stacks app does, and what stays with you. It is not legal advice, and it does not depend on any auditor or compliance platform.

## Before any health data arrives

Three agreements come before any code.

1. **A business associate agreement with AWS.** AWS offers its Business Associate Addendum through AWS Artifact. In the console, open AWS Artifact, choose **Agreements**, and accept the addendum on the **Account agreements** tab. An organization's management account can accept it once on the **Organization agreements** tab, and that covers every account in the organization, present and future. AWS documents the steps under [Managing agreements in AWS Artifact](https://docs.aws.amazon.com/artifact/latest/ug/managing-agreements.html).
2. **An agreement with every other vendor that receives PHI.** A mail or SMS provider, an AI model, a hosted search index, error tracking and analytics each see whatever you send them. Sign an agreement with the vendor, or keep PHI out of what it gets.
3. **An agreement with your customer.** A health care organization will ask you to sign one with them. It says, among other things, how fast you tell them about a breach.

### HIPAA-eligible services

The addendum covers PHI only in the services on AWS's list of [HIPAA eligible services](https://aws.amazon.com/compliance/hipaa-eligible-services-reference/). As of the list dated November 16, 2026, it includes what a Stacks app usually runs on: EC2 and EBS, S3, CloudFront, Elastic Load Balancing, Lambda, ECS and Fargate, RDS, ElastiCache, SES, SQS, CloudWatch and Systems Manager.

- The list changes. Read it, not this page, before you put PHI in a service.
- Eligible is not compliant. AWS says the customer answers for its own compliance on every service: see [HIPAA on AWS](https://aws.amazon.com/compliance/hipaa-compliance/). The addendum covers AWS's side, and the settings are yours.
- A server on another cloud, or one reached over SSH, needs the same agreement from whoever runs it.

## Required and addressable

Every specification in the Security Rule is marked required or addressable (164.306(d)).

- **Required** means you do it.
- **Addressable** does not mean optional. You decide whether the safeguard is reasonable and appropriate for you. If it is, you put it in place. If it is not, you write down why, and put an equivalent measure in place where one is reasonable.

Encryption, automatic logoff and password management are all addressable. For an app on the public internet it is hard to argue that any of them is unreasonable, so these pages treat each as something to switch on.

HHS [proposed a revision](https://www.federalregister.gov/documents/2025/01/06/2024-30983/hipaa-security-rule-to-strengthen-the-cybersecurity-of-electronic-protected-health-information) of the Security Rule in January 2025. It is not final, and these pages follow the rule in force.

## Technical safeguards

Section 164.312 is the part software answers. R is required and A is addressable; a section with neither is a standard.

| Section | Asks | | What a Stacks app does | Not yet |
| --- | --- | --- | --- | --- |
| 164.312(a)(1) | Access control: only people and programs that were granted access reach PHI | | Routes generated for a model need a signed-in user and scope rows to their owner. Roles, permissions, gates and policies decide the rest. A program's API key expires within 90 days under a `hipaa` profile. Passwords, tokens and encrypted attributes are redacted from the logs. See [Authorization](/security/authorization), [API keys](/security/authentication#api-keys) and [Redaction](/basics/logging#redaction). | A key made before the maximum applied keeps its expiry until it is rotated. `buddy compliance:check` counts them. |
| 164.312(a)(2)(i) | Unique user identification | R | Every account has its own id and email address, and an audit row names the account that made the change. | Shared logins are a matter for your policy. |
| 164.312(a)(2)(ii) | Emergency access procedure | R | Nothing. This is a written procedure for reaching PHI in an emergency. | Yours |
| 164.312(a)(2)(iii) | Automatic logoff | A | A `hipaa` profile ends a session after 15 minutes unused or 12 hours after sign-in, and turns off remember-me cookies. `idleTimeout` and `sessionLifetime` in `config/auth.ts` change the limits, and the check holds a HIPAA app to 30 minutes idle and 24 hours from sign-in. See [Authentication](/security/authentication#automatic-logoff). | |
| 164.312(a)(2)(iv) | Encryption and decryption | A | Model attributes marked `encrypted`, encrypted backups, encrypted buckets, disks and databases. See [Encryption](/security/encryption). | Replacing the app key does not reach encrypted attributes ([#3614](https://github.com/stacksjs/stacks/issues/3614)). |
| 164.312(b) | Audit controls: record and examine activity in systems that hold PHI | | `useAudit` records changes in a hash chain with old and new values and the account. With `audit.reads` enabled, generated API and dashboard model show and index requests also record access in that chain. Sign-ins, refused sign-ins, and changes to passwords, second factors, roles, permissions, tokens and API keys are recorded in `security_events`, another chain. A `hipaa` profile keeps audit rows six years. See [Audit Logging](/compliance/audit-logging). | Audit PHI access through your custom routes, jobs, and other data paths. |
| 164.312(c)(1) | Integrity: PHI is not altered or destroyed improperly | | Encrypted values are authenticated, so a changed value fails to decrypt: the failure is reported, and a `hipaa` profile fails the read rather than return the value as empty. An edited audit row breaks its chain. Backups bring back what was destroyed. | |
| 164.312(c)(2) | A mechanism to show PHI was not altered | A | The authentication tag on each encrypted value, and the checksum and row counts in each backup's manifest. | |
| 164.312(d) | Person or entity authentication | | Hashed passwords, a lockout, passkeys and two-factor sign-in. A `hipaa` profile requires an authenticator app or a passkey of every account. See [Authentication](/security/authentication#requiring-a-second-factor). | |
| 164.312(e)(1) | Transmission security | | HSTS, TLS to the database, and buckets that refuse plain HTTP. See [Encryption](/security/encryption#in-transit). | |
| 164.312(e)(2)(i) | Integrity controls in transit | A | TLS authenticates what it carries. | |
| 164.312(e)(2)(ii) | Encryption in transit | A | The same TLS, which a `hipaa` profile requires to a database on another host wherever the app is deployed, and backups encrypted before they leave the server. | The database server's certificate is not checked: the connection is encrypted as with Postgres's `sslmode=require`. |

### Auditing model reads

Set `audit: { reads: true }` on any model whose reads you need to track. The `hipaa` profile enables this by default for models with at least one attribute declared `sensitive: true`. An explicit `audit.reads` value overrides the default. Write auditing is configured separately through `traits.useAudit`.

For a successful generated API or dashboard model show or index request, Stacks writes one `read` entry per audited model returned. An index entry lists only the record IDs on the returned page. Generated API includes also batch related IDs by model. The entry stores the operation, IDs, authenticated account, client IP address, user agent, and request ID. Keep the model's identifier free of PHI. A request that returns zero records creates no read entry. Audited responses are sent after the audit entry is stored and carry `Cache-Control: private, no-store`.

Instrument custom endpoints, jobs, direct ORM calls, and any other path by which your app makes PHI available.

## Administrative safeguards

Section 164.308 is mostly about how the organization is run. These are the parts a Stacks app has something to show for.

| Section | Asks | | What a Stacks app gives you |
| --- | --- | --- | --- |
| 164.308(a)(1)(ii)(B) | Risk management | R | `buddy compliance:check` and `buddy security:scan` say which technical gaps are open. |
| 164.308(a)(1)(ii)(D) | Information system activity review | R | `buddy audit-log:verify` and `audit-log:export` give the reviewer the audit trail. In AWS, the `hipaa` profile generates a multi-region CloudTrail trail to CloudWatch Logs with all 14 CIS alarms, a GuardDuty detector and an AWS Config recorder with findings routed to alerts (`buddy compliance:check --cloud`), and `buddy cloud:harden` sets the account-level root-user alarm. |
| 164.308(a)(3)(ii)(C) | Termination procedures | A | `buddy user:disable`, or **Disable account** in the dashboard, ends a departing person's access: the account cannot sign in, and its sessions, tokens and API keys are revoked at once. `buddy access:review` shows what every account can still do. See [Offboarding](/security/authorization#offboarding). |
| 164.308(a)(4)(ii)(B), (C) | Access is authorized, set up and changed by rule | A | Roles and permissions, and the access review. See [Access Reviews](/compliance/access-reviews). |
| 164.308(a)(5)(ii)(B) | Protection from malicious software | A | Uploads and inbound attachments are scanned, and a detection goes to quarantine. See [Malware Scanning](/guide/malware-scanning). |
| 164.308(a)(5)(ii)(C) | Log-in monitoring | A | The lockout after failed sign-ins, and a record of each sign-in and refused sign-in, with the address it came from, in `security_events`. See [Audit Logging](/compliance/audit-logging#security-events). |
| 164.308(a)(5)(ii)(D) | Password management | A | Passwords stored as hashes and redacted from the logs, and a password policy for every new one: 12 characters, the breach check and none of the account's last 5 under a `hipaa` profile. See [Authentication](/security/authentication#password-policy). In AWS, `buddy cloud:harden` sets the IAM password policy. |
| 164.308(a)(7)(ii)(A) | Data backup plan | R | Under the profile, an encrypted dump every day with a copy offsite. In AWS, a database a deploy creates also keeps at least a week of automated backups. See [Backups](/compliance/backups). |
| 164.308(a)(7)(ii)(D) | Testing and revision of the contingency plan | A | Under the profile, a restore test every month with a dated receipt. |
| 164.308(a)(8) | Evaluation, repeated | | `buddy compliance:check` in CI, and [`buddy compliance:evidence`](/compliance/evidence) for the record of each run. |

The rest of 164.308 has no software answer. It is in the list under [What stays with your organization](#what-stays-with-your-organization).

## Physical safeguards and documentation

- **Physical safeguards** (164.310) cover buildings, workstations, and devices and media. AWS answers for its data centers under the addendum. Laptops, phones and offices are yours.
- **Documentation** (164.316) asks for policies and procedures in writing, kept for six years from when they were written or last in effect, whichever is later. The `hipaa` profile keeps audit rows, the activity feed, the request log, CloudTrail CloudWatch Logs and VPC flow logs for 2,192 days for the same reason. See [Compliance Profile](/compliance/profile#what-each-profile-sets).

## Where health data can leak

Encrypting a column protects that column. PHI also travels, and these are the places to check in your own code:

- **Logs.** The logger redacts secrets and every attribute declared `encrypted`, wherever a log line carries them. It cannot tell which other fields hold PHI: a name or a diagnosis in an attribute that is not encrypted is logged as it is, even one marked `personal`. Log an id, never the record, or add the field to `scrub.keys` in `config/logging.ts`. See [Redaction](/basics/logging#redaction).
- **URLs.** The request log keeps the path of each request, not its query string or body. Put an id in the path, never a name or a diagnosis.
- **Messages.** An email, an SMS or a push notification passes through its provider, and sits on a lock screen. Say that something is waiting, and show it after sign-in.
- **Search.** `useSearch` copies attributes to the search engine: the ones its lists name, or with `useSearch: true` the whole row except attributes marked `hidden`. Marking an attribute `encrypted` does not keep it out. Name the fields, and leave PHI out of them unless the engine is covered by an agreement.
- **AI.** A prompt goes to the model's provider. The same rule applies.
- **The browser.** The `useAuth` helper keeps tokens in `localStorage` ([#3603](https://github.com/stacksjs/stacks/issues/3603)), and anything a page renders can be cached. Send `Cache-Control: no-store` on responses that carry PHI.
- **Copies of production.** A dump restored on a laptop is PHI on a laptop. Test with seeded data.

## What stays with your organization

- **A security official**, named, who answers for all of this (164.308(a)(2)).
- **A risk analysis**, written and kept current (164.308(a)(1)(ii)(A)). It is the first thing asked for, and it decides the answer to every addressable specification.
- **Policies and procedures** in writing, including a sanction policy (164.308(a)(1)(ii)(C)), kept six years (164.316).
- **Training** for the whole workforce, management included (164.308(a)(5)(i)).
- **Agreements** with AWS, with every other vendor that receives PHI, and with your customers (164.308(b), 164.314(a)).
- **Incident response** (164.308(a)(6)(ii)), and breach notification under Subpart D. That subpart is about unsecured PHI, which 164.402 defines as PHI not made unreadable by a method HHS's guidance names. Ask counsel whether your encryption counts before an incident, not after.
- **Contingency plans**: disaster recovery and emergency operation (164.308(a)(7)(ii)(B), (C)), and the emergency access procedure (164.312(a)(2)(ii)). The backups, the restore tests and the Multi-AZ standby a `hipaa` profile gives each database are their evidence, not the plans.
- **Evaluation** (164.308(a)(8)): a technical and non-technical review, repeated. Penetration tests and vulnerability scans belong here.
- **Access reviews**, signed by a person, for the app and for every other system that holds PHI.
- **Devices and offices** (164.310): disk encryption, screen locks, and what happens to a laptop when someone leaves.
- **The Privacy Rule.** What you may do with PHI, and what a person may ask of you, is a separate rule that this page does not cover.

## Getting an app ready

```ts
// config/compliance.ts
import type { ComplianceConfig } from '@stacksjs/types'

export default {
  profile: 'hipaa',
} satisfies ComplianceConfig
```

1. **Accept the addendum** in AWS Artifact, and list the other vendors that will see PHI.
2. **Set the profile.** `'hipaa'` does everything `'soc2'` does, automatic logoff included, and keeps records six years. See [Compliance Profile](/compliance/profile).
3. **Ask what is missing** with `buddy compliance:check`, run with the production env, and close each `fail`. See [Compliance Check](/guide/buddy/compliance).
4. **Set what the profile does not**: a backup key and an offsite destination. The profile sends the page Content-Security-Policy report-only: enforce it with `csp: true` once its reports are quiet.
5. **Encrypt and audit the models that hold PHI.** Mark each PHI attribute `encrypted: true`, give the model `useAudit: true`, and enable read auditing with `audit: { reads: true }` or the profile default. Read the limits of [encrypted attributes](/security/encryption#encrypted-model-attributes) first: they cannot be searched.
6. **Harden the AWS account**: deploy, run `buddy cloud:harden` once for the account, and put the buckets that hold PHI under a KMS key of yours. See [Infrastructure](/compliance/infrastructure).
7. **Keep the record.** Evidence bundles, access reviews, restore receipts and the audit chains' head hashes are the proof that the safeguards were on. Keep them six years.

[SOC 2](/compliance/soc2#what-is-not-built-yet) lists everything that is still open, and the [Control Matrix](/compliance/controls) lists each control with its setting and its evidence.
