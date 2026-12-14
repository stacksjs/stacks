---
title: "Model Meta skill"
description: "Model metadata and relationship introspector (@stacksjs/model-meta) shared by @stacksjs/orm and @stacksjs/database for table names, relations, pivot tables, and attribute rules."
---
# Model Meta

`stacks-model-meta` · Native Stacks · user-invoked

Model metadata and relationship introspector (`@stacksjs/model-meta`) shared by `@stacksjs/orm` and `@stacksjs/database` for table names, relations, pivot tables, and attribute rules.

Read the skill for the introspection exports and relationship resolution rules. The [Native capabilities](/skills/platform/native) catalog maps the package to source and retained evidence.

## Inside the skill

- Key Exports
- Common Usage
- Gotchas

## Using it

This skill is **user-invoked**. It carries no model-facing description, so it costs nothing in context and fires when called directly or referenced from [Models](/skills/data/models) and [ORM](/skills/data/orm).

```text
/stacks-model-meta
```

Source: [`stacks-model-meta/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/core/model-meta/skills/stacks-model-meta/SKILL.md).

It ships directly inside `@stacksjs/model-meta` (with a fallback copy in `@stacksjs/defaults`). Run `buddy setup:ai` to refresh the agent setup. Override it per project with `app/Skills/stacks-model-meta/SKILL.md`. See [Using skills](/skills/using).
