---
title: "WAF skill"
description: "In-process zig-waf OWASP CRS web application firewall (@stacksjs/waf) via bun:ffi for local dev and serverless request inspection, SecLang rule rendering, bypass paths, and exclusions."
---
# WAF

`stacks-waf` · Native Stacks · user-invoked

In-process `zig-waf` OWASP CRS web application firewall (`@stacksjs/waf`) via `bun:ffi` for local dev and serverless request inspection, SecLang rule rendering, bypass paths, and exclusions.

Read the skill for the `Waf` inspection lifecycle, SecLang rendering, body limits, and native handle cleanup. The [Native capabilities](/skills/platform/native) catalog maps the package to source and retained evidence.

## Inside the skill

- Exports
- Inspecting Requests
- Gotchas

## Using it

This skill is **user-invoked**. It carries no model-facing description, so it costs nothing in context and fires when called directly or referenced from [Security](/skills/backend/security).

```text
/stacks-waf
```

Source: [`stacks-waf/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/core/waf/skills/stacks-waf/SKILL.md).

It ships directly inside `@stacksjs/waf` (with a fallback copy in `@stacksjs/defaults`). Run `buddy setup:ai` to refresh the agent setup. Override it per project with `app/Skills/stacks-waf/SKILL.md`. See [Using skills](/skills/using).
