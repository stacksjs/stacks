---
name: stacks-software-factory
description: Use when designing recurring agent pipelines - ticket sources, tasks, triggers, runners, Git host, review brakes, and observability.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Software Factory

Read [the shared Stacks workflow](../stacks-flow/ENGINEERING.md), then
[PLAYBOOK.md](PLAYBOOK.md). Use native Stacks skills for implementation and
keep existing user authorization and project conventions in force.

Credit: adapted from mattpocock/skills, MIT licensed.
See [NOTICE.md](NOTICE.md) and [LICENSE](LICENSE).

This optional workflow is from upstream's in-progress collection. Its presence
does not authorize installing services, scheduling work or deploying systems.
Use Stacks models, actions, queues, scheduler and native delivery APIs where
the agreed design needs application implementation.
