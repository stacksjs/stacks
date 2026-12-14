---
name: stacks-features
description: Use when installing/disabling optional Stacks bundles, checking model/migration/view gates, or choosing route bundles. Covers @stacksjs/features.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Optional framework bundles

The installable bundles are declared by FEATURE_NAMES in @stacksjs/features/names.
They include dashboard, commerce, cms, forms, marketing, monitoring, realtime
and queue. FEATURE_FILES and FEATURE_TABLES own scaffold and migration selection.

## Installation and gates

Every optional feature bundle defaults to **off** in fresh apps (`config/<feature>.ts` omits or sets `enabled: false`). Use `buddy <feature>:install` (or the corresponding uninstall command) after checking its help: installation copies the feature's migrations first, publishes its app scaffold, and then enables `config/<feature>.ts` (cleaning up partly copied migrations if installation fails). Use `buddy config:publish <name>` to materialize an app-safe copy of any defaults-only config file. There is no required central `config/features.ts` manifest; preserve application-owned overrides during changes.

```ts
import { disableFeature, enableFeature, feature, listFeatures, resetFeature } from '@stacksjs/config'

if (feature('commerce')) {
  // Feature bundle is explicitly enabled
}
```

## Gotchas

- A bundle is off unless its config file sets `enabled: true` (a present `auth` or `email` config without an `enabled` field still counts as enabled).
- Runtime overrides (`enableFeature` / `disableFeature`) are process-local, not a persisted rollout system; use `stacks-feature-flags` for per-user/team rollouts.
- Auth and email have config gates but are not installable bundle names, and loading auth models does not automatically mount default auth routes (`STACKS_DEFAULT_ROUTES` controls route bundles; see `stacks-routes`).
- Tables created by the app's own models stay outside feature gates, and disabling a feature never drops production data.

## Schema and discovery

The migration corpus excludes disabled bundle tables while protecting app-owned
models. Turning off a feature is not permission to drop its production data.
Package discovery can add resource roots; components require explicit opt-in
because bare component tags are process-wide.

STACKS_CANONICAL_FEATURES is an artifact-generation mode, not a production
configuration shortcut. Use stacks-feature-flags for scoped experiments.
Test the enabled app surface, route selection, preserved overrides and no-op
reinstallation rather than checking only a package's presence.

Source: core/features/src/{names,index}.ts, core/config/src/features.ts,
core/router/src/route-loader.ts and buddy feature lifecycle tests.
