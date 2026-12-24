---
title: "AnalyticsHQ skill"
description: "Use when configuring, connecting, or tracking product and web analytics with AnalyticsHQ in a Stacks application. Covers config/services.ts, config/analytics.ts, buddy hq:connect analyticshq, web cookieless collection, app-mode mobile/server event ingest, and site usage APIs."
---
# AnalyticsHQ

`stacks-analyticshq` · Native Stacks · user-invoked

Use when configuring, connecting, or tracking product and web analytics with AnalyticsHQ in a Stacks application. Covers `config/services.ts`, `config/analytics.ts`, `buddy hq:connect analyticshq`, web cookieless collection, app-mode mobile/server event ingest, and site usage APIs.

Read the skill for the implementation workflow and its current signatures. The
[Native capabilities](/skills/platform/native) catalog maps the package to
source and retained evidence; driver limits are explicit.

## Inside the skill

- Quick setup (`config/services.ts` and `config/analytics.ts`)
- Connecting an app (`buddy hq:connect analyticshq`)
- Environment variables
- Server events, signed with the read key
- Native event tracking (app mode)
- Service endpoints (`analyticshq.org`)

## Using it

This skill is **user-invoked**. Call it directly by name, or reach it through its parent router skill.

```text
/stacks-analyticshq
```

Source: [`stacks-analyticshq/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/defaults/ai/skills/stacks-analyticshq/SKILL.md).

It ships in `@stacksjs/defaults` with its supporting files. Run
`buddy setup:ai` to refresh the agent setup. Override it per project with
`app/Skills/stacks-analyticshq/SKILL.md`. See [Using skills](/skills/using).
