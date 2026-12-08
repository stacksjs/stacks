---
title: SOC 2
description: What a SOC 2 audit asks, which of its criteria a Stacks app answers and with what, and what stays with your organization.
---
# SOC 2

SOC 2 is a report that an independent auditor writes about how an organization protects the data its customers give it. Customers ask for the report before they sign. No software is SOC 2 certified: the report is about your organization, and the app is one part of what the auditor looks at.

This page says what the audit asks, which parts a Stacks app answers, and which parts stay with you. It does not depend on any auditor or compliance platform.

## How the audit works

- **The criteria** are the AICPA's Trust Services Criteria. A number such as CC6.1 on these pages follows the 2017 criteria with the 2022 points of focus. In November 2026 the AICPA published drafts of revised criteria for comment. They are drafts, so these pages keep to the numbers in use.
- **Five categories.** Security is the one every report covers, and its criteria, CC1 to CC9, are called the common criteria. Availability, confidentiality, processing integrity and privacy are added when you promise them to customers.
- **Two types of report.** A type 1 report gives the auditor's opinion on how the controls are designed, on one date. A type 2 report also covers whether they worked over a period of months, so it needs evidence from across that period.
- **The controls are yours.** The criteria say what has to be true, not which setting makes it true. Your organization writes down its own controls and the auditor tests those. Stacks gives you settings that make good controls, and commands that show they are on.

## Where a Stacks app answers the criteria

What software can answer sits mostly in three groups of the common criteria, access (CC6), operations (CC7) and change (CC8), and in availability (A1).

| Criterion | Asks, in plain words | What a Stacks app does | Read |
| --- | --- | --- | --- |
| CC6.1 | Only identified people and services reach data, and stored data is protected | Hashed passwords, a lockout after failed sign-ins, tokens that expire, sessions that end after 15 minutes unused or 12 hours after sign-in, passkeys and two-factor sign-in. The app key, and encrypted attributes, env files and backups. | [Authentication](/security/authentication), [Encryption](/security/encryption) |
| CC6.2 | Access is given on purpose, and taken away when it is no longer needed | A new account holds no role. `buddy access:review` lists every account with what it can do and when it last signed in. | [Authorization](/security/authorization), [Access Reviews](/compliance/access-reviews) |
| CC6.3 | Access follows the job, and no further | Roles and permissions, gates, policies, and rows scoped to their owner. In AWS, server roles that reach only the app's own resources. | [Authorization](/security/authorization), [Infrastructure](/compliance/infrastructure#what-the-roles-may-reach) |
| CC6.6 | The system is protected from outside its boundary | Security headers on every page, instances that answer the metadata service to IMDSv2 only, and databases with no public address. | [Encryption](/security/encryption#to-the-browser), [Infrastructure](/compliance/infrastructure#instance-metadata) |
| CC6.7 | Data is protected while it moves | HSTS, TLS to the database, buckets that refuse plain HTTP, and backups encrypted before they leave the server. | [Encryption](/security/encryption#in-transit), [Backups](/compliance/backups) |
| CC6.8 | Malicious software is kept out | Uploads and inbound attachments are scanned before they are stored, and a detection goes to quarantine. | [Malware Scanning](/guide/malware-scanning) |
| CC7.1 | New vulnerabilities are found | `buddy security:scan`, CodeQL and dependency review run in a new app's CI. | [Secure Development](/compliance/secure-development) |
| CC7.2 | The system is watched, and what happens is recorded | Audit tables kept as hash chains, the activity feed and the request log, each with a retention. In AWS, an alarm on use of the root user. | [Audit Logging](/compliance/audit-logging), [Infrastructure](/compliance/infrastructure#the-account-itself) |
| CC8.1 | A change is tested and approved before it is released | Lint, type check, tests and the security scan are CI checks that a protected branch can require. | [Secure Development](/compliance/secure-development) |
| A1.2 | Backups and the means to recover exist | `buddy db:backup` writes an encrypted dump and copies it offsite. A profile runs it every day. In AWS, a database a deploy creates keeps at least a week of automated backups, and `multiAZ` gives it a standby. | [Backups](/compliance/backups), [Infrastructure](/compliance/infrastructure#databases) |
| A1.3 | Recovery is tested | `buddy db:restore-test` restores the newest dump and writes a dated receipt. A profile runs it every month. | [Backups](/compliance/backups#what-a-restore-test-proves) |

The [Control Matrix](/compliance/controls) lists each control with its setting and the evidence that shows it.

## What the other criteria ask

The rest is about how the organization is run. A framework has little to add, and the table says so.

| Criteria | Ask about | Whose work |
| --- | --- | --- |
| CC1 Control environment | Who answers for security, how staff are hired and trained | Yours |
| CC2 Communication and information | Policies staff can find, and a way for staff and customers to report a problem | Yours |
| CC3 Risk assessment | A written risk assessment, kept current | Yours |
| CC4 Monitoring activities | Checking that the controls still work | Yours. `buddy compliance:check` in CI is one such check, and a penetration test is another. |
| CC5 Control activities | Controls chosen to match the risks, and written down | Yours. The [Control Matrix](/compliance/controls) is a place to start. |
| CC6.4, CC6.5 | Physical access to machines, and wiping them before they are thrown away | Your cloud provider for the servers, and you for laptops and offices |
| CC7.3 to CC7.5 | Deciding what is an incident, responding to it and recovering | Yours: a response plan, and a record of each incident |
| CC9 Risk mitigation | Business disruption, and the vendors you depend on | Yours: a continuity plan, and a list of vendors with each one's own report |
| A1.1 | Capacity is watched | Yours: monitoring and alerts |
| C1 Confidentiality | Confidential data is identified, and destroyed when its time is up | Partly. Models declare a retention and what erasure does to their rows. See [Personal Data and GDPR](/guide/gdpr). |
| PI1 Processing integrity | Processing is complete, accurate and on time | Yours: your app's own logic and its tests |
| P1 to P8 Privacy | Notice, consent, access to and disposal of personal data | Partly. Access exports, erasure, retention and the processing register. See [Personal Data and GDPR](/guide/gdpr). |

AWS publishes its own SOC reports in AWS Artifact. Your auditor will ask for the current one, since the servers are in its buildings.

## What stays with your organization

- **Written policies**: information security, access control, change management, incident response, vendors and data retention, read and accepted by staff.
- **A risk assessment**, redone when the system or the threats change.
- **People**: security training, and a record of who joined and who left, with access removed when they leave.
- **Access reviews**: a person reviews each list on a schedule and signs it. `buddy access:review` gives the list for the app. The cloud account, GitHub and every other tool have their own.
- **Vendors**: a list of the vendors that touch customer data, with each one's SOC 2 report or its equivalent.
- **Incidents**: a response plan, someone to call, and a record of each incident and what changed after it.
- **Continuity**: a recovery plan. The restore test is its evidence for the database.
- **Penetration tests**: the criteria do not name one, and auditors and customers commonly ask for one.
- **Devices**: laptops with disk encryption, a screen lock and updates.
- **The cloud account and GitHub**, beyond what a deploy and `buddy cloud:harden` set. See [Infrastructure](/compliance/infrastructure#what-stays-your-job) and [Secure Development](/compliance/secure-development#github-settings).

How often each one is repeated is between you and your auditor. Write the interval into the control, then keep to it.

## Getting an app ready

```ts
// config/compliance.ts
import type { ComplianceConfig } from '@stacksjs/types'

export default {
  profile: 'soc2',
} satisfies ComplianceConfig
```

1. **Set the profile.** It moves retention, backups and automatic logoff to what an audit expects, and leaves the settings you made yourself alone. See [Compliance Profile](/compliance/profile).
2. **Ask what is missing.** `buddy compliance:check` reports each control as pass, fail or a check for a person. Run it with the production env, and close each `fail`. See [Compliance Check](/guide/buddy/compliance).
3. **Set what the profile does not**: a backup key and an offsite destination. The profile sends the page Content-Security-Policy report-only: enforce it with `csp: true` once its reports are quiet.
4. **Audit the models that matter.** Add `useAudit: true` to each model whose changes an auditor will ask about, starting with `User`: no built-in model turns it on, and the `audit-trail` check fails until an account model has it. `buddy publish:model User` copies the model into `app/Models/` for you to edit. See [Audit Logging](/compliance/audit-logging).
5. **Harden the AWS account.** A deploy sets what it creates, and `buddy cloud:harden` sets the password policy and the root-user alarm, once for each account. See [Infrastructure](/compliance/infrastructure).
6. **Turn on the GitHub settings**: a protected default branch, required checks, Dependabot alerts and two-factor sign-in. See [Secure Development](/compliance/secure-development).

Then keep it going through the period the report covers:

```bash
NODE_ENV=production ./buddy compliance:check   # in CI, so a gap stops a deploy
./buddy access:review --csv                    # the list for each access review
./buddy audit-log:verify                       # the audit chains, and the head hashes to record
./buddy compliance:evidence                    # the files to hand over, whenever they are asked for
```

## What is not built yet

These are open, and an auditor may ask about each. Write the control as the app is today, with what you do instead, rather than as you expect it to be.

- Two-factor sign-in cannot be required ([#3601](https://github.com/stacksjs/stacks/issues/3601)).
- The `useAuth` browser helper keeps tokens in `localStorage` ([#3603](https://github.com/stacksjs/stacks/issues/3603)).
- Password rules stop at length ([#3604](https://github.com/stacksjs/stacks/issues/3604)), an account cannot be disabled ([#3605](https://github.com/stacksjs/stacks/issues/3605)), and an API key has no maximum lifetime ([#3607](https://github.com/stacksjs/stacks/issues/3607)).
- Sign-ins, failed sign-ins and role changes are not recorded as events ([#3608](https://github.com/stacksjs/stacks/issues/3608)).
- No built-in model turns on `useAudit`, and an audit row does not record the address or the request a change came from ([#3609](https://github.com/stacksjs/stacks/issues/3609)).
- The logger writes the context it is given as it is, so a secret passed to `log.info()` reaches the log file ([#3612](https://github.com/stacksjs/stacks/issues/3612)).
- Replacing the app key does not reach encrypted model attributes ([#3614](https://github.com/stacksjs/stacks/issues/3614)), and TLS to the database does not check the server's certificate.
- In AWS: the CloudTrail trail and the benchmark's other alarms ([#3619](https://github.com/stacksjs/stacks/issues/3619)), GuardDuty and AWS Config ([#3620](https://github.com/stacksjs/stacks/issues/3620)), VPC flow logs ([#3621](https://github.com/stacksjs/stacks/issues/3621)), and a firewall on the load balancer ([#3622](https://github.com/stacksjs/stacks/issues/3622)).

The [tracking issue](https://github.com/stacksjs/stacks/issues/3595) has the full list.
