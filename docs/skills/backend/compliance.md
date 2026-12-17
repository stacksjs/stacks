---
title: "Compliance skill"
description: "Use for SOC 2/HIPAA readiness - buddy compliance:check, the compliance:evidence bundle, the criteria each maps to, the config/compliance.ts profile, and adding a check. Covers @stacksjs/compliance."
---
# Compliance

`stacks-compliance` · Native Stacks · model-invoked

Use for SOC 2/HIPAA readiness - buddy compliance:check, the compliance:evidence bundle, the criteria each maps to, the config/compliance.ts profile, and adding a check. Covers @stacksjs/compliance.

Read the skill for the implementation workflow and its current signatures. The
[Native capabilities](/skills/platform/native) catalog maps the package to
source and retained evidence. Operators preparing for an audit should start with
[SOC 2](/compliance/soc2), [HIPAA](/compliance/hipaa) or [GDPR](/compliance/gdpr) and the
[Control Matrix](/compliance/controls), then read
[Compliance Check](/guide/buddy/compliance),
[Compliance Evidence](/compliance/evidence),
[Compliance Profile](/compliance/profile),
[Access Reviews](/compliance/access-reviews),
[Audit Logging](/compliance/audit-logging) and
[Backups](/compliance/backups).

## Inside the skill

- Running the check
- Collecting evidence
- The library
- The checks
- Adding a check
- The docs
- Limits

## Using it

This skill is **model-invoked**. Your agent can select it for matching tasks, and you can call it directly.

```text
/stacks-compliance
```

Source: [`stacks-compliance/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/core/compliance/skills/stacks-compliance/SKILL.md).

It ships in `@stacksjs/defaults` with its supporting files. Run
`buddy setup:ai` to refresh the agent setup. Override it per project with
`app/Skills/stacks-compliance/SKILL.md`. See [Using skills](/skills/using).
