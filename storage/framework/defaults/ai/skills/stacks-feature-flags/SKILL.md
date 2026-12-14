---
name: stacks-feature-flags
description: Use for per-user/team feature rollouts, persisted flags, percentage experiments, and weighted variants. Covers @stacksjs/feature-flags and config/feature-flags.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Scoped feature flags

This package manages user-targeted runtime values. Framework bundle enablement
through the named `feature()` export from `@stacksjs/config` is a different
surface; read stacks-features.

## Define, scope, and evaluate

```ts
import { Feature, percentage, variants } from '@stacksjs/feature-flags'

// Fixed or probabilistic rollout
Feature.define('new-checkout', percentage(25))
Feature.define('pricing-tier', variants({ control: 50, annualFirst: 50 }))

// Always await scoped evaluations
const scoped = Feature.for({ id: user.id })
if (await scoped.active('new-checkout')) {
  const bucket = await scoped.value('pricing-tier')
}
```

Import `Feature` or `createFeatureFlags` from `@stacksjs/feature-flags`. Definitions
can be fixed values or resolvers. `Feature.for(scope)` returns a scoped facade
with async `value`/`values`/`all`, `active`/`inactive`, `activate`/`deactivate`/`forget` and
`when`/`unless`. Await evaluations and writes; they are not synchronous booleans.

`percentage(percent)` and `variants(weights)` deterministically bucket a flag name
and scope key. Keep scope identities stable to preserve cohort assignment.
The manager supports explicit missing-flag behavior and evaluation listeners.

## Gotchas

- `Feature.for(scope).active(...)` is async; forgetting `await` makes every flag truthy (a Promise object).
- Changing a flag's definition does not erase values already persisted for existing scopes; call `forget()` when resetting cohorts.
- SQL store failures throw `FeatureFlagStoreError` instead of silently falling back to process-local memory.
- Never use a feature flag as the sole authorization check or leak private cohort inputs to the browser.
- Framework bundle toggles live in `@stacksjs/config` (`feature()`), not `@stacksjs/feature-flags` (see `stacks-features`).

## Drivers and boundaries

The global Feature facade resolves configured memory or database storage lazily.
Memory state is process-local. The SQL driver supports the dialects checked by
configuredDriver, and failures raise FeatureFlagStoreError rather than silently
switching a production experiment to memory. Inspect the actual config and
store schema before rollout. Persisted value types are validated by the package.

Do not send private cohort inputs to the browser or use a feature flag as the
only authorization check. Test stable scope keys, variant assignment, missing
definitions, persistence, concurrent evaluation and explicit value overrides.

Source: core/feature-flags/src/{index,manager,scope,strategies,schema,value}.ts
and drivers/. Retained evidence: manager, global, scope, strategies and both
driver test suites.
