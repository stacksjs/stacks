---
title: "Tinker skill"
description: "Stateful TypeScript REPL and evaluation engine (@stacksjs/tinker) powering buddy tinker, MCP tinker_eval, sandboxed SQL/code runs, and the stdio frame protocol."
---
# Tinker

`stacks-tinker` · Native Stacks · user-invoked

Stateful TypeScript REPL and evaluation engine (`@stacksjs/tinker`) powering `buddy tinker`, MCP `tinker_eval`, sandboxed SQL/code runs, and the stdio frame protocol.

Read the skill for `createTinkerSession()`, the stdio frame protocol, sandbox/read-only SQL options, and custom project drivers. The [Native capabilities](/skills/platform/native) catalog maps the package to source and retained evidence.

## Inside the skill

- Key Exports
- Programmatic Evaluation Session
- Frame Protocol Over Stdio
- Gotchas

## Using it

This skill is **user-invoked**. It carries no model-facing description, so it costs nothing in context and fires when called directly or referenced from [REPL](/skills/toolchain/repl).

```text
/stacks-tinker
```

Source: [`stacks-tinker/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/core/tinker/skills/stacks-tinker/SKILL.md).

It ships directly inside `@stacksjs/tinker` (with a fallback copy in `@stacksjs/defaults`). Run `buddy setup:ai` to refresh the agent setup. Override it per project with `app/Skills/stacks-tinker/SKILL.md`. See [Using skills](/skills/using).
