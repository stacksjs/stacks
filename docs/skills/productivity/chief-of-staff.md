---
title: "Chief Of Staff skill"
description: "Your executive assistant: hand it anything, it remembers what it learns, and you never manage its context."
---
# Chief Of Staff

`stacks-chief-of-staff` · Productivity and writing · user-invoked

Your executive assistant: hand it anything, it remembers what it learns, and you never manage its context.

Adapted from [mattpocock/skills](https://github.com/mattpocock/skills/tree/688f28b1fffc493a91d0d92f4a41ec1a8a853194/skills/in-progress/ea).
Source revisions and adaptation details are recorded in the bundled notice.

## Workflow

Read the skill entrypoint and the branch-specific playbook or references it
points to. It keeps Stacks APIs, TypeScript/Bun tooling, and existing user
authorization in scope. Preserve established project conventions and distinguish
a draft or recommendation from a change already applied.

Engineering work uses the existing glossary, specs, ADRs, and tracker convention.
Local Markdown is a usable fallback. Commit, push, and tracker mutations require
authorization for that action. User decisions are never supplied by an agent.

## Using it

This skill is **user-invoked**. Call it explicitly when you want this workflow.

```text
/stacks-chief-of-staff
```

Source: [`stacks-chief-of-staff/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/defaults/ai/skills/stacks-chief-of-staff/SKILL.md).

The skill and all supporting files ship in `@stacksjs/defaults`. New apps and
framework upgrades receive them through the managed defaults sync. Run
`buddy setup:ai` to refresh the agent setup. Override this skill per project
with `app/Skills/stacks-chief-of-staff/SKILL.md`.

See [Flow](/skills/craft/flow) and [Using skills](/skills/using).
