---
name: stacks-compliance
description: Use for SOC 2/HIPAA readiness - buddy compliance:check, evidence bundles, config/compliance.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Compliance

`@stacksjs/compliance` audits SOC 2, HIPAA, and GDPR readiness from the app's live enforcing settings (`storage/framework/core/compliance/src/`, tracked in `stacksjs/stacks#3595`). Keep guidance vendor-neutral: never name a specific audit firm or compliance platform unless asked (say "an auditor" or "a compliance platform").

## CLI Commands

```bash
buddy compliance:check                            # against config/compliance.ts profile (baseline: soc2)
buddy compliance:check --profile hipaa --cloud    # audit HIPAA + synthesized AWS CloudFormation stack
NODE_ENV=production buddy compliance:check --json # JSON report: { version, profile, configured, generatedAt, summary, checks }

buddy compliance:evidence                         # writes storage/compliance/evidence/<UTC time> (0700/0600)
buddy compliance:evidence --url https://app.example.com --out evidence-2030-q1
```

- Exit codes: `0` pass (`manual` never fails), `1` any check failed or evidence file unavailable, `9` unknown/misspelled `--profile` or non-empty `--out`.
- `NODE_ENV` selects the env file; check production with `NODE_ENV=production` and the production private key (local `APP_URL` fails `hsts`).

## What a Profile Enables

Setting `profile: 'soc2' | 'hipaa' | 'gdpr'` in `config/compliance.ts` activates defaults through `complianceDefault()` and `withComplianceDefaults()` (`@stacksjs/cloud`):
- **App:** 15m idle / 12h session timeouts (no remember-me), MFA required, 12-char breached-password & history-5 policy, 90d API key max lifetime, hash-chained `security_events`, transactional `model_audits`, log redaction & retention, `EncryptedAttributeError` on decrypt failure, encrypted/offsite/scheduled backups + restore tests, remote DB TLS, report-only page CSP + strict JSON CSP, non-disableable security headers in deployed envs.
- **Cloud (`--cloud`):** multi-region KMS CloudTrail + 14 CIS alarms, GuardDuty, AWS Config, VPC flow logs, private app subnets, restricted SSH, ALB WAFv2 + access logs + deletion protection, and HIPAA Multi-AZ RDS.

## When to Read References

- Open [references/controls-and-evidence.md](references/controls-and-evidence.md) for all 30 app + `--cloud` check IDs and TSC/HIPAA criteria, the 7 evidence bundle items (`compliance-check`, `authentication`, `transport`, `access-review`, `backups`, `audit-log`, `retention`), runtime resolvers, how to add a new check, and the `docs/compliance/*.md` map.

## Gotchas

- `complianceProfile()` throws on unknown profile names (valid: `'soc2'`, `'hipaa'`, `'gdpr'`).
- Explicit app values (`false` or `0` included) override `complianceDefault(...)`: `scrub.enabled: false` fails `log-redaction`, and `0` (keep forever) fails `log-retention` / `audit-retention` under `gdpr` (Art. 5(1)(e)).
- Passing `buddy compliance:check` does **not** certify an app as SOC 2 or HIPAA compliant: organization policies, vendor BAAs/DPAs, training, risk analysis, and AWS/GitHub account settings stay outside the app.
- Database TLS under the current driver does not verify the server's certificate - document compensating controls where required by audit scope.
- Never include secret values in check details or evidence JSON files (backup keys report ID only).
