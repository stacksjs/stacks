---
title: GDPR
description: What the GDPR asks of an app that processes personal data of people in the EEA or UK - vendor agreements, which articles a Stacks app answers and with what, and what stays with your organization.
---
# GDPR

The General Data Protection Regulation ([Regulation (EU) 2016/679](https://eur-lex.europa.eu/eli/reg/2016/679/oj)) — and the UK GDPR alongside it — applies whenever an app processes personal data of people in the European Economic Area or the United Kingdom, regardless of where the app or your company is based. Personal data is any information relating to an identified or identifiable person: names, email addresses, IP addresses, session identifiers, orders, health metrics, support tickets and audit records that name a user.

There is no GDPR certificate for software. Nobody certifies a framework or a cloud as GDPR compliant. Compliance belongs to your organization as data controller (or processor), and the app is the technical half of what a regulator, a Data Protection Officer or an enterprise customer asks to see.

This page follows the GDPR article by article: what a Stacks app does, how to switch the profile on, and what stays with your organization. It is not legal advice, and it does not depend on any compliance platform.

## Before any personal data arrives

Four decisions come before code.

1. **Know your role.** Decide whether your organization is the **data controller** (you decide why and how personal data is processed) or a **data processor** acting on a customer's instructions (Art. 28). Most SaaS apps are controllers for their own accounts and marketing, and processors for their customers' end-user data.
2. **A Data Processing Agreement with every sub-processor.** AWS offers its [GDPR Data Processing Addendum](https://aws.amazon.com/compliance/gdpr-center/) as part of the AWS Service Terms. Sign a DPA with every other vendor that receives personal data — mail, SMS, payments, AI models, hosted search, error tracking and analytics — or keep personal data out of what they receive.
3. **Pick your Region and transfer mechanism.** If data leaves the EEA or UK, Chapter V (Arts. 44 to 49) requires an adequacy decision (such as the EU-US Data Privacy Framework where the vendor is certified) or Standard Contractual Clauses with a transfer impact assessment. You can keep primary infrastructure inside the EEA by choosing an EU region (such as `eu-central-1` or `eu-west-1`) in `config/cloud.ts`.
4. **Establish a lawful basis for every processing activity (Art. 6).** Every model that holds personal data needs a lawful basis (`consent`, `contract`, `legal_obligation`, `vital_interests`, `public_task` or `legitimate_interests`) and a clear purpose before data is collected.

## Turn on the GDPR profile

Set `profile: 'gdpr'` in `config/compliance.ts`:

```ts
// config/compliance.ts
import type { ComplianceConfig } from '@stacksjs/types'

export default {
  profile: 'gdpr',
} satisfies ComplianceConfig
```

The `gdpr` profile turns on technical and organisational security defaults aligned with Art. 25 and Art. 32 (encryption in transit and at rest, MFA, a 12-character breached-password policy, 15-minute idle timeout, 12-hour session lifetime, 90-day API key lifetime, log redaction, encrypted offsite daily backups, monthly restore tests, security headers, and AWS monitoring/network controls) and bounds audit, activity and request retention to 366 days instead of keeping them forever (Art. 5(1)(e)).

Run `buddy compliance:check` (or `buddy compliance:check --profile gdpr`) to verify every check against GDPR articles, and `buddy compliance:evidence --profile gdpr` to write a dated evidence bundle including the Article 30 processing register (`processing-register.json`).

## Where a Stacks app answers the articles

What software can answer sits in the data-protection principles (Art. 5 and Art. 6), consent (Art. 7), data-subject rights (Arts. 15, 17 and 20), privacy by design and default (Art. 25), records of processing activities (Art. 30), security of processing (Art. 32) and breach detection (Art. 33).

| Article | Asks, in plain words | What a Stacks app does | Read |
| --- | --- | --- | --- |
| Art. 5(1)(c) | Collect and expose only the personal data needed (data minimization) | Attributes marked `sensitive` are encrypted, hidden from serialization, excluded from search indexes and redacted from logs. Passwords, tokens, secrets and encrypted attributes are replaced with `[REDACTED]` before any line is logged. | [Personal Data and GDPR](/guide/gdpr), [Redaction](/basics/logging#redaction) |
| Art. 5(1)(e) | Keep personal data no longer than necessary (storage limitation) | Models declare `traits.gdpr.retention` (`days`, `action: 'delete' | 'anonymize'`), applied daily at 03:30 by `buddy gdpr:prune` and recorded in `gdpr_requests`. Under the `gdpr` profile, log and audit retention must be finite (`0` / keep-forever fails `log-retention` and `audit-retention`). | [Personal Data and GDPR](/guide/gdpr#retention), [Compliance Check](/guide/buddy/compliance) |
| Art. 5(2) | Be able to demonstrate compliance (accountability) | Every export, erasure and retention run writes a row to `gdpr_requests`. Account changes write to hash-chained `model_audits` and `security_events`. `buddy compliance:evidence` writes a dated bundle mapping every control to its GDPR articles. | [Compliance Evidence](/compliance/evidence), [Audit Logging](/compliance/audit-logging) |
| Art. 6(1) | Have a documented lawful basis for every processing activity | Each model declares `traits.gdpr.basis` and `traits.gdpr.purpose`. Under `--profile gdpr`, the `gdpr-declarations` check fails if any model holding personal data omits them. | [Personal Data and GDPR](/guide/gdpr#declare-personal-data) |
| Art. 7 | Record consent and let people withdraw it as easily as they gave it | `<CookieConsent />` and `useCookieConsent` gate non-essential categories in the browser, and the built-in `ConsentEvent` model records consent grants and withdrawals. | [Personal Data and GDPR](/guide/gdpr) |
| Art. 15 & Art. 20 | Give a person a copy of their personal data in a portable format | `buddy gdpr:export <subject>` exports every declared personal attribute across linked models as structured JSON, along with each model's lawful basis, purpose and retention window, and records the request in `gdpr_requests`. | [Personal Data and GDPR](/guide/gdpr#access-requests) |
| Art. 17 | Erase a person's personal data on request, unless the law requires keeping it | `buddy gdpr:erase <subject>` deletes or anonymizes every declared model row (skipping `'keep'` models kept for legal obligations), revokes API tokens, destroys active sessions, and logs the erasure in `gdpr_requests`. | [Personal Data and GDPR](/guide/gdpr#erasure) |
| Art. 25 | Data protection by design and by default | Sensitive model attributes default to encrypted, hidden and log-redacted. API keys expire within 90 days under the profile. New accounts hold no role, routes scope rows to their owner, and security headers + CSP ship on pages and API responses. | [Compliance Profile](/compliance/profile), [Authorization](/security/authorization) |
| Art. 30 | Maintain a written record of processing activities | `buddy gdpr:register` generates `database/processing-register.md` (or `.json`) directly from your models' `personal` and `traits.gdpr` declarations. `buddy gdpr:register --check` and the `processing-register` compliance check fail when it is missing or out of date. `compliance:evidence` includes `processing-register.json`. | [Personal Data and GDPR](/guide/gdpr#the-processing-register), [Compliance Evidence](/compliance/evidence) |
| Art. 32(1)(a) | Pseudonymization and encryption of personal data | `APP_KEY`, encrypted model attributes (`encrypted: true`), encrypted committed env files (`buddy env:encrypt`), HSTS, TLS to the database, TLS-only S3 buckets and encrypted database backups (`DB_BACKUP_KEY`). | [Encryption](/security/encryption), [Backups](/compliance/backups) |
| Art. 32(1)(b) | Ongoing confidentiality, integrity, availability and resilience | Hashed passwords, 12-character breached-password policy with history, MFA on every account, 15-minute idle timeout, 12-hour session lifetime, RBAC/gates/policies, WAF, private subnets, closed SSH and hash-chained audit logs. | [Authentication](/security/authentication), [Infrastructure](/compliance/infrastructure) |
| Art. 32(1)(c)-(d) | Ability to restore availability promptly, and regular testing of security | Daily encrypted offsite backups (`buddy db:backup`), monthly automated restore tests with dated receipts (`buddy db:restore-test`), and continuous AWS Config + `buddy security:scan` checks. | [Backups](/compliance/backups), [Secure Development](/compliance/secure-development) |
| Art. 32(4) | Ensure only authorized personnel access personal data | Role-based access control, quarterly access reviews (`buddy access:review`), instant offboarding (`buddy user:disable`), and recorded support access sessions. | [Access Reviews](/compliance/access-reviews), [Authorization](/security/authorization) |
| Art. 33(1) | Detect breaches quickly enough to notify within 72 hours | `security_events` hash chain, multi-region CloudTrail with 14 CIS alarms, GuardDuty threat detection and VPC Flow Logs routing anomalies to security alert channels. | [Audit Logging](/compliance/audit-logging), [Infrastructure](/compliance/infrastructure) |

The [Control Matrix](/compliance/controls) lists each control alongside SOC 2 and HIPAA with its setting and evidence.

## What stays with your organization

No framework can satisfy the legal and organisational duties of the GDPR on its own. Your organization owns:

- **Privacy notice and transparency (Arts. 12 to 14).** Publish an accurate, plain-language privacy policy naming your controller identity, lawful bases, retention periods, sub-processors and how people exercise their rights.
- **Data Protection Impact Assessments (Art. 35).** Run and document a DPIA before high-risk processing (large-scale sensitive data, systematic profiling or monitoring).
- **Data Protection Officer and EU/UK representative (Arts. 27 and 37).** Appoint a DPO or local representative where required by your scale or category of processing.
- **Vendor DPAs and international transfer safeguards (Arts. 28 and 44 to 49).** Keep signed DPAs and a current sub-processor list, and verify transfer mechanisms before data leaves the EEA or UK.
- **72-hour breach response and notification (Arts. 33 and 34).** Stacks helps detect anomalies and reconstruct what happened; your team decides whether a breach poses a risk to individuals, notifies the supervisory authority within 72 hours, notifies affected people when the risk is high, and maintains the internal breach register.
- **Answering data-subject requests within one month (Art. 12(3)).** Verify the requester's identity, handle rectification (Art. 16), restriction (Art. 18) and objection (Art. 21) requests, and run `buddy gdpr:export` or `buddy gdpr:erase` on time.
- **Backup erasure lifecycle.** `buddy gdpr:erase` removes personal data from the live database. Document how long encrypted backups are retained before expiring, and ensure a restore replays recent erasures from `gdpr_requests` so erased subjects do not reappear.
- **Staff training and security testing.** Train staff handling personal data and schedule periodic security reviews and penetration tests.

See [Personal Data and GDPR](/guide/gdpr) for the day-to-day model declarations and `buddy gdpr:*` commands, [Compliance Profile](/compliance/profile) for every default the `gdpr` profile sets, and the [Control Matrix](/compliance/controls) for the full table across SOC 2, HIPAA and GDPR.
