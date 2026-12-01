---
title: "BugHQ skill"
description: "Use when configuring, connecting, or querying BugHQ error monitoring in a Stacks application. Covers config/services.ts, config/monitoring.ts, createBugHqReporter, buddy hq:connect bughq, GitHub Actions production secrets, dashboard error views, and BugHQ ingest/issue APIs."
---
# BugHQ

`stacks-bughq` · Native Stacks · model-invoked

Use when configuring, connecting, or querying BugHQ error monitoring in a Stacks application. Covers `config/services.ts`, `config/monitoring.ts`, `createBugHqReporter`, `buddy hq:connect bughq`, GitHub Actions production secrets, dashboard error views, and BugHQ ingest/issue APIs.

Read the skill for the implementation workflow and its current signatures. The
[Native capabilities](/skills/platform/native) catalog maps the package to
source and retained evidence; driver limits are explicit.

## Inside the skill

- Quick setup (`config/services.ts` and `config/monitoring.ts`)
- Connecting an app and verifying ingest (`buddy hq:connect bughq`)
- Environment variables
- Dashboard and programmatic access

## Using it

This skill is **model-invoked**. Your agent can select it for matching tasks, and you can call it directly.

```text
/stacks-bughq
```

Source: [`stacks-bughq/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/defaults/ai/skills/stacks-bughq/SKILL.md).

It ships in `@stacksjs/defaults` with its supporting files. Run
`buddy setup:ai` to refresh the agent setup. Override it per project with
`app/Skills/stacks-bughq/SKILL.md`. See [Using skills](/skills/using).
