---
title: "GitHub skill"
description: "GitHub REST API client (@stacksjs/github) for org CI dashboards, workflow runs, runner pressure alerts, repo search, and programmatic multi-file pull requests."
---
# GitHub

`stacks-github` · Native Stacks · user-invoked

GitHub REST API client (`@stacksjs/github`) for org CI dashboards, workflow runs, runner pressure alerts, repo search, and programmatic multi-file pull requests.

Read the skill for the REST primitives, dashboard snapshot cache, alerting detectors, and PR safety limits. The [Native capabilities](/skills/platform/native) catalog maps the package to source and retained evidence.

## Inside the skill

- Key Exports
- Common Patterns
- Gotchas

## Using it

This skill is **user-invoked**. It carries no model-facing description, so it costs nothing in context and fires when called directly or referenced from [Git](/skills/toolchain/git).

```text
/stacks-github
```

Source: [`stacks-github/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/core/github/skills/stacks-github/SKILL.md).

It ships directly inside `@stacksjs/github` (with a fallback copy in `@stacksjs/defaults`). Run `buddy setup:ai` to refresh the agent setup. Override it per project with `app/Skills/stacks-github/SKILL.md`. See [Using skills](/skills/using).
