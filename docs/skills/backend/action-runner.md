---
title: "Action Runner skill"
description: "Cycle-breaking action runner hook (@stacksjs/action-runner) for invoking named Stacks actions from queue, scheduler, DNS, or standalone packages without circular imports."
---
# Action Runner

`stacks-action-runner` · Native Stacks · user-invoked

Cycle-breaking action runner hook (`@stacksjs/action-runner`) for invoking named Stacks actions from queue, scheduler, DNS, or standalone packages without circular imports.

Read the skill for the runner contract, lazy fallback behavior, and test teardown gotchas. The [Native capabilities](/skills/platform/native) catalog maps the package to source and retained evidence.

## Inside the skill

- Exports
- Embedding or Mocking a Runner
- Gotchas

## Using it

This skill is **user-invoked**. It carries no model-facing description, so it costs nothing in context and fires when called directly or referenced from [Actions](/skills/backend/actions).

```text
/stacks-action-runner
```

Source: [`stacks-action-runner/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/core/action-runner/skills/stacks-action-runner/SKILL.md).

It ships directly inside `@stacksjs/action-runner` (with a fallback copy in `@stacksjs/defaults`). Run `buddy setup:ai` to refresh the agent setup. Override it per project with `app/Skills/stacks-action-runner/SKILL.md`. See [Using skills](/skills/using).
