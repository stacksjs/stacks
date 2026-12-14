---
title: "Registry skill"
description: "Use when working with the Stacks extension registry - framework extension metadata, package discovery, or the registry system. Covers @stacksjs/registry."
---
# Registry

`stacks-registry` · Native Stacks · user-invoked

Use when working with the Stacks extension registry - framework extension metadata, package discovery, or the registry system. Covers @stacksjs/registry.

Read the skill for the implementation workflow and its current signatures. The
[Native capabilities](/skills/platform/native) catalog maps the package to
source and retained evidence; driver limits are explicit.

## Inside the skill



## Using it

This skill is **user-invoked**. Call it directly by name, or reach it through its parent router skill.

```text
/stacks-registry
```

Source: [`stacks-registry/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/core/registry/skills/stacks-registry/SKILL.md).

It ships in `@stacksjs/defaults` with its supporting files. Run
`buddy setup:ai` to refresh the agent setup. Override it per project with
`app/Skills/stacks-registry/SKILL.md`. See [Using skills](/skills/using).
