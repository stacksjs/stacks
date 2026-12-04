---
title: "Marketing Competitor Profiling skill"
description: "the user wants to research, profile, or analyze competitors from their URLs."
---
# Marketing Competitor Profiling

`stacks-marketing-competitor-profiling` · Marketing · user-invoked

the user wants to research, profile, or analyze competitors from their URLs.

Adapted from [coreyhaines31/marketingskills](https://github.com/coreyhaines31/marketingskills/tree/68882ca594fc09dccb6385118df4b06ded66a26e/skills/competitor-profiling).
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
/stacks-marketing-competitor-profiling
```

Source: [`stacks-marketing-competitor-profiling/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/defaults/ai/skills/stacks-marketing-competitor-profiling/SKILL.md).

The skill and all supporting files ship in `@stacksjs/defaults`. New apps and
framework upgrades receive them through the managed defaults sync. Run
`buddy setup:ai` to refresh the agent setup. Override this skill per project
with `app/Skills/stacks-marketing-competitor-profiling/SKILL.md`.

See [Marketing skills](/skills/marketing) and [Marketing workflow](/skills/marketing/marketing).
