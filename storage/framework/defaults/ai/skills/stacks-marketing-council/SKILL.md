---
name: stacks-marketing-council
description: Use when the user wants multiple expert perspectives on a marketing question - a simulated board of advisors staffed by legendary marketers (Seth Godin, David Ogilvy, Eugene Schwartz, April Dunford, Rory Sutherland, Alex Hormozi, Byron Sharp, and more). Covers marketing planning and its Stacks implementation.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Marketing Council

Read [the shared Stacks workflow](../stacks-marketing/WORKFLOW.md), then
[PLAYBOOK.md](PLAYBOOK.md) before doing this task. Load the supporting references
only for the branch the playbook routes to.

This ports `marketing-council` from
[coreyhaines31/marketingskills](https://github.com/coreyhaines31/marketingskills/tree/68882ca594fc09dccb6385118df4b06ded66a26e/skills/marketing-council).
[NOTICE.md](NOTICE.md) records the snapshot and [LICENSE](LICENSE) retains the
upstream MIT notice.

## Stacks integration

Keep marketing recommendations distinct from application API facts. Use the
framework skill for any model, action, route, stx page, campaign job, or payment
change. Use the user's existing brief and authorization; a playbook example
does not supply a product fact or authorize sending, spending, or publishing.

Platform limits and benchmarks in the snapshot need current primary-source
verification before use. Return the requested artifact with consequential
assumptions and evidence, then verify any implementation through its real
behavior. Use TypeScript and Bun for executable helpers.
