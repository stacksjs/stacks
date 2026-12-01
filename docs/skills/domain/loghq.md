---
title: "LogHQ skill"
description: "Use when configuring, connecting, or querying LogHQ structured log aggregation in a Stacks application. Covers config/services.ts, config/logging.ts, createLogHqTransport, buddy hq:connect loghq, dashboard log views, and LogHQ analytics/archive endpoints."
---
# LogHQ

`stacks-loghq` · Native Stacks · model-invoked

Use when configuring, connecting, or querying LogHQ structured log aggregation in a Stacks application. Covers `config/services.ts`, `config/logging.ts`, `createLogHqTransport`, `buddy hq:connect loghq`, dashboard log views, and LogHQ analytics/archive endpoints.

Read the skill for the implementation workflow and its current signatures. The
[Native capabilities](/skills/platform/native) catalog maps the package to
source and retained evidence; driver limits are explicit.

## Inside the skill

- Quick setup (`config/services.ts` and `config/logging.ts`)
- Connecting an app and verifying ingest (`buddy hq:connect loghq`)
- Environment variables
- Dashboard and programmatic access

## Using it

This skill is **model-invoked**. Your agent can select it for matching tasks, and you can call it directly.

```text
/stacks-loghq
```

Source: [`stacks-loghq/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/defaults/ai/skills/stacks-loghq/SKILL.md).

It ships in `@stacksjs/defaults` with its supporting files. Run
`buddy setup:ai` to refresh the agent setup. Override it per project with
`app/Skills/stacks-loghq/SKILL.md`. See [Using skills](/skills/using).
