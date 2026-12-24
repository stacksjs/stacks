---
name: stacks-marketing-conversion-tracking
description: Use when setting up or auditing conversion tracking - lead signals, purchase events, consent, platform delivery and verification. Covers marketing measurement and Stacks integration.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Marketing Conversion Tracking

Read [the shared Stacks workflow](../stacks-marketing/WORKFLOW.md), then
[PLAYBOOK.md](PLAYBOOK.md) before doing this task. Load the supporting references
only for the branch the playbook routes to.

This ports `conversion-tracking` from
[coreyhaines31/marketingskills](https://github.com/coreyhaines31/marketingskills/tree/52e78c716af775e50b80f72025413872aa0b09b5/skills/conversion-tracking).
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
