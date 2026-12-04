---
name: stacks-perfect-docs
description: Use when restructuring or auditing a docs site - quick starts, Learn/Guides/Reference, learning-graph order, checked examples, export coverage, links, redirects.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
argument-hint: "[docs path or audit scope]"
---

# Perfect Docs

Read [the Stacks adaptation rules](../stacks-flow/ENGINEERING.md), then
[PLAYBOOK.md](PLAYBOOK.md). Load topic files ([learn.md](learn.md),
[guides.md](guides.md), [reference.md](reference.md), [examples.md](examples.md),
[links.md](links.md), [style.md](style.md)) only when the task touches that area.

Credit: adapted from Matt Pocock's `perfect-docs` skill, MIT licensed.
See [NOTICE.md](NOTICE.md) and [LICENSE](LICENSE).

This source is in upstream's in-progress collection. Apply its architecture and
automated check guarantees with Stacks' BunPress docs toolchain (`stacks-docs`),
TypeScript checking, and existing `buddy docs:*` checks.

## Completion

Report every gap against the target state, make each fact live in one home,
verify examples and links with automated checks, and preserve existing user
edits and authorization boundaries.
