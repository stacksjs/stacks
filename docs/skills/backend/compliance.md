---
title: "Compliance skill"
description: "Use for SOC 2/HIPAA readiness - buddy compliance:check, the compliance:evidence bundle, compliance:sync to Secureframe, the config/compliance.ts profile, and adding a check. Covers @stacksjs/compliance."
---
# Compliance

`stacks-compliance` · Native Stacks · model-invoked

Use for SOC 2/HIPAA readiness - buddy compliance:check, the compliance:evidence bundle, compliance:sync to Secureframe, the config/compliance.ts profile, and adding a check. Covers @stacksjs/compliance.

Read the skill for the implementation workflow and its current signatures. The
[Native capabilities](/skills/platform/native) catalog maps the package to
source and retained evidence. Operators running the check should read
[Compliance Check](/guide/buddy/compliance),
[Compliance Evidence](/compliance/evidence),
[Secureframe](/compliance/secureframe),
[Compliance Profile](/compliance/profile),
[Access Reviews](/compliance/access-reviews),
[Audit Logging](/compliance/audit-logging) and
[Backups](/compliance/backups).

## Inside the skill

- Running the check
- Collecting evidence
- Syncing to Secureframe
- The library
- The checks
- Adding a check
- Limits

## Using it

This skill is **model-invoked**. Your agent can select it for matching tasks, and you can call it directly.

```text
/stacks-compliance
```

Source: [`stacks-compliance/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/defaults/ai/skills/stacks-compliance/SKILL.md).

It ships in `@stacksjs/defaults` with its supporting files. Run
`buddy setup:ai` to refresh the agent setup. Override it per project with
`app/Skills/stacks-compliance/SKILL.md`. See [Using skills](/skills/using).
