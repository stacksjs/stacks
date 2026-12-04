---
name: stacks-marketing-directory-submissions
description: Use when the user wants to submit their product to startup, SaaS, AI, agent, MCP, no-code, or review directories for backlinks, domain rating, and discovery. Covers marketing planning and its Stacks implementation.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Marketing Directory Submissions

Read [the shared Stacks workflow](../stacks-marketing/WORKFLOW.md), then
[PLAYBOOK.md](PLAYBOOK.md) before doing this task. Load the supporting references
only for the branch the playbook routes to.

This ports `directory-submissions` from
[coreyhaines31/marketingskills](https://github.com/coreyhaines31/marketingskills/tree/68882ca594fc09dccb6385118df4b06ded66a26e/skills/directory-submissions).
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
