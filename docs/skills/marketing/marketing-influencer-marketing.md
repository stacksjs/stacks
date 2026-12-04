---
title: "Marketing Influencer Marketing skill"
description: "the user wants to run influencer, creator, or ambassador partnerships to promote their product - finding and vetting partners, structuring deals, briefing creators, disclosure compliance, and measuring ROI."
---
# Marketing Influencer Marketing

`stacks-marketing-influencer-marketing` · Marketing · user-invoked

the user wants to run influencer, creator, or ambassador partnerships to promote their product - finding and vetting partners, structuring deals, briefing creators, disclosure compliance, and measuring ROI.

Adapted from [coreyhaines31/marketingskills](https://github.com/coreyhaines31/marketingskills/tree/68882ca594fc09dccb6385118df4b06ded66a26e/skills/influencer-marketing).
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
/stacks-marketing-influencer-marketing
```

Source: [`stacks-marketing-influencer-marketing/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/defaults/ai/skills/stacks-marketing-influencer-marketing/SKILL.md).

The skill and all supporting files ship in `@stacksjs/defaults`. New apps and
framework upgrades receive them through the managed defaults sync. Run
`buddy setup:ai` to refresh the agent setup. Override this skill per project
with `app/Skills/stacks-marketing-influencer-marketing/SKILL.md`.

See [Marketing skills](/skills/marketing) and [Marketing workflow](/skills/marketing/marketing).
