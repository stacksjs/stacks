---
title: "CommsHQ skill"
description: "Use when configuring, connecting, or sending transactional and audience emails through CommsHQ or the self-hosted Stacks Mail Server in a Stacks application. Covers config/services.ts, config/email.ts, CommsHqDriver, StacksMailDriver, buddy hq:connect commshq, automatic DKIM domain verification, and /api/v1/send."
---
# CommsHQ

`stacks-commshq` · Native Stacks · model-invoked

Use when configuring, connecting, or sending transactional and audience emails through CommsHQ or the self-hosted Stacks Mail Server in a Stacks application. Covers `config/services.ts`, `config/email.ts`, `CommsHqDriver`, `StacksMailDriver`, `buddy hq:connect commshq`, automatic DKIM domain verification, and `/api/v1/send`.

Read the skill for the implementation workflow and its current signatures. The
[Native capabilities](/skills/platform/native) catalog maps the package to
source and retained evidence; driver limits are explicit.

## Inside the skill

- Quick setup (CommsHQ and automatic DKIM domain verification)
- Self-hosted Stacks Mail Server (`stacks-mail` / `mail` driver)
- Environment variables
- Service endpoints (`commshq.org`)

## Using it

This skill is **model-invoked**. Your agent can select it for matching tasks, and you can call it directly.

```text
/stacks-commshq
```

Source: [`stacks-commshq/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/defaults/ai/skills/stacks-commshq/SKILL.md).

It ships in `@stacksjs/defaults` with its supporting files. Run
`buddy setup:ai` to refresh the agent setup. Override it per project with
`app/Skills/stacks-commshq/SKILL.md`. See [Using skills](/skills/using).
