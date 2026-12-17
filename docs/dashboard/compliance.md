---
title: Compliance Center
description: Inspect live SOC 2, HIPAA, and GDPR readiness controls, written policy templates, criteria coverage, auto-detected subprocessors, risk assessment, and auditor evidence bundles in the Stacks Admin Panel.
---
# Compliance Center

The Stacks Admin Panel includes a dedicated **Compliance & Readiness** workspace at `/security/compliance` (under **Management > Compliance** or via Spotlight `Cmd+K`). It runs the exact same pure `@stacksjs/compliance` evaluators as [`buddy compliance:check`](/guide/buddy/compliance) and [`buddy compliance:evidence`](/compliance/evidence) so the CLI and Admin Panel always report identical findings.

## Framework Readiness Cards

Switch between **SOC 2**, **HIPAA**, and **GDPR** at any time to compare automated readiness percentages, passing/failing/manual counts, and your active profile in `config/compliance.ts`. Toggle **AWS Cloud Checks** to include the 10 synthesized CloudFormation infrastructure checks (`--cloud`).

## Five Governance & Verification Workspaces

1. **Controls & Checks**: Search and filter every live technical and cloud control by status (`Passing`, `Failing`, `Manual Review`), scope (`App`, `AWS Cloud`), or framework criterion code. Each finding shows exact remediation commands you can copy in one click.
2. **Policy Library**: Browse, preview, copy, and download 10 auditor-ready Markdown policy templates covering Information Security, Access Control, Encryption & Key Management, Data Retention & Erasure, Incident Response, Business Continuity / DR, Secure SDLC, Vendor Risk Management, Privacy / DSAR, and Workforce Acceptable Use. Each policy displays live pass/fail health across its linked `compliance:check` controls, and the entire library exports in one click as a combined `.md` policy pack.
3. **Criteria Catalog**: Cross-framework explorer mapping every SOC 2 Trust Services Criterion, HIPAA Safeguard (`45 CFR Part 164`), and GDPR Article (`Regulation (EU) 2016/679`) to its live automated checks, auditor evidence files, and written policy templates.
4. **Vendors & Risks**:
   - **Subprocessor & Vendor Risk Catalog**: Automatically detects active third-party integrations from your `config/*` drivers (AWS, Stripe, email relays, AI providers, managed databases, search engines, Redis) with DPA, HIPAA BAA, and SOC 2 Type II due-diligence checklists.
   - **Dynamic Risk Assessment Register**: Evaluates inherent security and privacy risks against live `compliance:check` results to compute real-time mitigation status (`mitigated`, `partial`, `exposed`, `policy-driven`) and residual risk, exportable as JSON.
   - **Personnel & Recurring Governance Tasks**: Tracks human and organizational controls auditors inspect alongside code (annual security & privacy training, onboarding NDAs, quarterly `buddy auth:access-review`, quarterly `buddy db:restore-test`, and annual tabletop drills).
5. **Auditor Evidence**: Lists all 8 evidence collectors (`compliance-check.json`, `authentication.json`, `transport.json`, `access-review.json`, `backups.json`, `audit-log.json`, `retention.json`, and `processing-register.json`) and generates owner-only (`0700`) timestamped evidence bundles under `storage/compliance/evidence/` in one click.

See [SOC 2](/compliance/soc2), [HIPAA](/compliance/hipaa), [GDPR](/compliance/gdpr), [Control Matrix](/compliance/controls), and [Compliance Evidence](/compliance/evidence) for full framework reference documentation.
