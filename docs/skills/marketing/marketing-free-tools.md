---
title: "Marketing Free Tools skill"
description: "the user wants to plan, evaluate, or build a free tool for marketing purposes - lead generation, SEO value, or brand awareness."
---
# Marketing Free Tools

`stacks-marketing-free-tools` · Marketing · user-invoked

the user wants to plan, evaluate, or build a free tool for marketing purposes - lead generation, SEO value, or brand awareness.

Adapted from [coreyhaines31/marketingskills](https://github.com/coreyhaines31/marketingskills/tree/68882ca594fc09dccb6385118df4b06ded66a26e/skills/free-tools).
Source revisions and adaptation details are recorded in the bundled notice.

## Workflow

Read the skill entrypoint and the branch-specific playbook or references it
points to. It keeps Stacks APIs, TypeScript/Bun tooling, and existing user
authorization in scope. Preserve established project conventions and distinguish
a draft or recommendation from a change already applied.

Marketing recommendations use the established product brief. Source examples
and benchmarks are illustrative; verify changing platform facts before using
them. Implementation uses stx, ts-css, and the appropriate framework skill.
Upstream CLI tools and MCP servers are optional references, not bundled services.

## Using it

This skill is **user-invoked** (and routed automatically through `stacks-marketing` via `CATALOG.md`). Call it directly when you want this playbook.

```text
/stacks-marketing-free-tools
```

Source: [`stacks-marketing-free-tools/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/defaults/ai/skills/stacks-marketing-free-tools/SKILL.md).

The skill and all supporting files ship in `@stacksjs/defaults`. New apps and
framework upgrades receive them through the managed defaults sync. Run
`buddy setup:ai` to refresh the agent setup. Override this skill per project
with `app/Skills/stacks-marketing-free-tools/SKILL.md`.

See [Marketing skills](/skills/marketing) and [Marketing workflow](/skills/marketing/marketing).
