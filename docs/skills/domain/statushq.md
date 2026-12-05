---
title: "StatusHQ skill"
description: "Use for StatusHQ uptime monitoring, route sync, cron heartbeats, and usage APIs - buddy hq:connect statushq, buddy hq:sync, pingStatusHq, pingStatusHqHeartbeat. Covers config/services.ts, @stacksjs/health, and @stacksjs/scheduler."
---
# StatusHQ

`stacks-statushq` · Native Stacks · user-invoked

Use for StatusHQ uptime monitoring, route sync, cron heartbeats, and usage APIs — `buddy hq:connect statushq`, `buddy hq:sync`, `pingStatusHq`, and `pingStatusHqHeartbeat`. Covers `config/services.ts`, `@stacksjs/health`, and `@stacksjs/scheduler`.

Read the skill for the implementation workflow and its current signatures. The
[Native capabilities](/skills/platform/native) catalog maps the package to
source and retained evidence; driver limits are explicit.

## Inside the skill

- Quick setup (`config/services.ts`, `buddy hq:connect statushq`, `buddy hq:sync`)
- Cron and job heartbeats (`schedule.job(...).pingStatusHq(...)` and `pingStatusHqHeartbeat`)
- Environment variables (`STATUSHQ_URL`, `STATUSHQ_KEY`, `STATUSHQ_READ_KEY`)
- Programmatic access and service endpoints (`statushq.org`)

## Using it

This skill is **user-invoked**. Call it directly by name, or reach it through its parent router skill.

```text
/stacks-statushq
```

Source: [`stacks-statushq/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/defaults/ai/skills/stacks-statushq/SKILL.md).

It ships in `@stacksjs/defaults` with its supporting files. Run
`buddy setup:ai` to refresh the agent setup. Override it per project with
`app/Skills/stacks-statushq/SKILL.md`. See [Using skills](/skills/using).
