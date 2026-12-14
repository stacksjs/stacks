---
title: "Settings skill"
description: "Typed runtime application settings (@stacksjs/settings) with schema validation, transparent AES-GCM encryption at rest, cache-aside invalidation, tenant scoping, and redacted audit events."
---
# Settings

`stacks-settings` · Native Stacks · user-invoked

Typed runtime application settings (`@stacksjs/settings`) with schema validation, transparent AES-GCM encryption at rest, cache-aside invalidation, tenant scoping, and redacted audit events.

Read the skill for `defineSettings()`, SQL/memory stores, encryption key resolution, and tenant scoping. The [Native capabilities](/skills/platform/native) catalog maps the package to source and retained evidence.

## Inside the skill

- Key Exports
- Defining, Persisting, and Reading Settings
- Custom Schemas & Audit Listeners
- Gotchas

## Using it

This skill is **user-invoked**. It carries no model-facing description, so it costs nothing in context and fires when called directly or referenced from [Config](/skills/platform/config).

```text
/stacks-settings
```

Source: [`stacks-settings/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/core/settings/skills/stacks-settings/SKILL.md).

It ships directly inside `@stacksjs/settings` (with a fallback copy in `@stacksjs/defaults`). Run `buddy setup:ai` to refresh the agent setup. Override it per project with `app/Skills/stacks-settings/SKILL.md`. See [Using skills](/skills/using).
