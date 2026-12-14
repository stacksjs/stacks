---
title: "Support Elements skill"
description: "Framework-independent HQ.support web components (@stacksjs/support-elements) compiled from stx with hosted Shadow DOM controller, locale/RTL helpers, and custom element tags."
---
# Support Elements

`stacks-support-elements` · Native Stacks · user-invoked

Framework-independent HQ.support web components (`@stacksjs/support-elements`) compiled from stx with hosted Shadow DOM controller, locale/RTL helpers, and custom element tags.

Read the skill for `createSupport()`, custom element tags, CSP nonce wiring, and RTL locale helpers. The [Native capabilities](/skills/platform/native) catalog maps the package to source and retained evidence.

## Inside the skill

- Exports
- Custom Element Tags (`supportElementTags`)
- Mounting the Hosted Messenger Controller
- Locale & RTL Helpers
- Gotchas

## Using it

This skill is **user-invoked**. It carries no model-facing description, so it costs nothing in context and fires when called directly or referenced from [Support](/skills/domain/support).

```text
/stacks-support-elements
```

Source: [`stacks-support-elements/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/core/support-elements/skills/stacks-support-elements/SKILL.md).

It ships directly inside `@stacksjs/support-elements` (with a fallback copy in `@stacksjs/defaults`). Run `buddy setup:ai` to refresh the agent setup. Override it per project with `app/Skills/stacks-support-elements/SKILL.md`. See [Using skills](/skills/using).
