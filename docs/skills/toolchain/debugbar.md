---
title: "Debugbar skill"
description: "Use when inspecting a request in development, adding debug messages or timeline measures, writing a custom collector, configuring Sign in as, or explaining why the debugbar is or is not showing. Covers @stacksjs/debugbar and config/debugbar.ts."
---
# Debugbar

`stacks-debugbar` · Native Stacks · model-invoked

Use when inspecting a request in development, adding debug messages or timeline measures, writing a custom collector, configuring "Sign in as", or explaining why the debugbar is or is not showing. Covers @stacksjs/debugbar and config/debugbar.ts.

Read the skill for the implementation workflow and its current signatures. The
[Native capabilities](/skills/platform/native) catalog maps the package to
source and retained evidence; driver limits are explicit.

## Inside the skill

- When it runs
- What it collects
- Messages and measures
- Custom collectors
- Sign in as
- Safety
- Wiring a server by hand

## Using it

This skill is **model-invoked**. Your agent can select it for matching tasks, and you can call it directly.

```text
/stacks-debugbar
```

Source: [`stacks-debugbar/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/core/debugbar/skills/stacks-debugbar/SKILL.md).

It ships in `@stacksjs/defaults` with its supporting files. Run
`buddy setup:ai` to refresh the agent setup. Override it per project with
`app/Skills/stacks-debugbar/SKILL.md`. See [Using skills](/skills/using).
