---
name: stacks-config
description: Use for config/*.ts, async overrides, driver capabilities, feature gates, compliance profiles.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Configuration

Read the application's `config/*.ts` and exported types before proposing a
setting. Config is typed executable code; a copied options inventory can drift.

## Loading and readiness

~~~ts
import { config, overridesReady } from '@stacksjs/config'

await overridesReady
const applicationName = config.app.name
~~~

The config proxy merges framework defaults with asynchronous application
overrides. Read it after overridesReady when initializing a driver or caching a
scalar setting. Destructuring before readiness can capture a default forever.
The readiness promise and override storage are shared across installed copies.
Compiled server builds have a separate minimal env config and may deliberately
set `SKIP_CONFIG_LOADING=true`; see `stacks-server`.

A compiled app has no `config/` beside it, and the loader's `import()` of a
computed path is one the bundler cannot follow. Its entry hands the loader
static loaders instead, before anything imports config:
`registerBundledConfig({ app: () => import('/abs/config/app.ts') })` from the
dependency-free `@stacksjs/config/sources` (it throws once config has loaded).
`USER_CONFIG_FILES` / `userConfigFileNames()` list the files the loader reads.
`settledConfigSource()` says what was loaded: `bundled`, `files` under a root,
or `skipped`, the files that loaded and those that threw.
`describeConfigSource()` turns that into one log line.

## App config namespaces

Every `config/<name>.ts` that is not a framework file (`USER_CONFIG_FILES`) or
a tool's (`TOOL_CONFIG_FILES`: lint, code-style, env, mobile, desktop,
health, ...) loads as `config.<name>` after the framework files, in file and
bundled mode alike (`appConfigFileNames()` classifies; the desktop build
compiles them in). Type it by augmenting `ConfigNamespaces`, never
`StacksOptions` (the framework defaults are a complete `StacksOptions`):

~~~ts
// config/fleet.ts
declare module '@stacksjs/types' {
  interface ConfigNamespaces { fleet: FleetConfig }
}
export const validate: ConfigValidator<FleetConfig> = fleet => fleet.engine ? undefined : 'engine is required'
export default { engine: 'typesense' } satisfies FleetConfig
~~~

The name must be an identifier (`my-fleet.ts` is skipped with a warning
suggesting `myFleet.ts`, and is not loaded); a framework key (`featureFlags.ts`) or `then` / an
`Object.prototype` name is refused and never shadows anything. Refusals and a
config file's optional `validate(section)` export (any loaded file, framework
ones included) join the boot validation issues; `SKIP_CONFIG_VALIDATION=true`
downgrades refusals to warnings. `ConfigSource.app` and
`describeConfigSource()` name the loaded namespaces.

Individual exports (app, auth, database, queue, filesystems and others) are also
available. Use the matching `satisfies ...Config` type or define helper.
`defineModel` belongs to `@stacksjs/orm`. App registries are owned by their
packages: defineEvents/defineListener by events, defineMiddleware by router,
defineGates by auth and defineCommand by cli.

## Driver capability evidence

`capabilityRegistry`, `capabilityDrivers(category)`,
`findCapability(category, name)` and `assertCapabilityAvailable` are
exported by `@stacksjs/config`. Read status, topology, prerequisites,
limitations and testEvidence before promising provider support.

- Supported local drivers have retained local tests. Supported remote drivers
  name a version and CI workflow in liveServiceContract.
- Partial drivers have an implementation with narrower retained evidence.
  For S3/Azure and external mail this includes request/signature/config checks,
  without a live object round-trip or delivery assertion.
- Experimental drivers are usable within their documented limitations, without
  the supported conformance claim.
- Unsupported and unknown drivers throw through assertCapabilityAvailable.
  A config-shaped entry alone is not an implemented runtime driver.

`validateConfig(snapshot)` returns path/message issues; `reportConfigIssues`
prints them. Boot validation checks important known fields, not every possible
option. Read `validators.ts` before treating it as a complete schema validator.

## Framework feature gates

`feature(name)` reads a bundle's `config/<name>.ts`. Explicit runtime
enableFeature/disableFeature overrides win, then config enabled and its optional
env allowlist, then framework fallback (every bundle is off when config is absent).
resetFeature removes a runtime override; listFeatures snapshots the known set.

Use `buddy features` and the bundle's install/uninstall commands to inspect
and change installed feature resources. Runtime config gates and installation
are related but not interchangeable. The `auth` gate controls account-family
model loading; default auth routes are selected by STACKS_DEFAULT_ROUTES.
The `email` gate controls the implicit email webhook route bundle.

Application config flags augment AppFeatureFlags. Runtime targeting,
experiments and persisted user flags belong to the separate native
`@stacksjs/feature-flags` package. Read its exports/config before using it;
`feature()` is not an A/B allocation API.

## Compliance profile

`config/compliance.ts` sets `profile: false | 'soc2' | 'hipaa' | 'gdpr'` (default
`false`, stacksjs/stacks#3599). A package reads any setting a profile can
supply through `complianceDefault(key, explicit, fallback)` from
`@stacksjs/config`: an explicit app setting wins (`false` and `0` included),
an unset one takes the profile's value, and with no profile it returns
`fallback`, today's behaviour. `'hipaa'` and `'gdpr'` include every key `'soc2'` sets.
`complianceProfile()` throws on an unknown name instead of reading it as no
profile, and `validateConfig` reports it. To add a setting, add the key to
`ComplianceDefaults` and a value to each profile in
`core/config/src/compliance.ts`, then read it through `complianceDefault`.

## Native resource discovery

Discovered packages can contribute routes, models, jobs, migrations, views and
explicitly opted-in components through their package Stacks metadata.
`packageModelRoots/packageJobRoots/packageMigrationRoots/packageViewRoots/
packageComponentRoots`read`storage/framework/discovered-packages.json`.
Missing manifests mean no package resources. Component directories are opt-in
because bare tag names enter a global template namespace. Package migration
sources are copied before any preprocessing; installed package files are read
as resources, not rewritten in place. See `stacks-plugins`.

Default view selection uses `resolveViewPatterns` and the exported bundle
metadata. Request-local configuration context lives in `request-context.ts`:
`useRequestEvent()` reads the scoped request snapshot, while entrypoints
install scopes. Request context must be established per request; globals or
cached snapshots cannot represent concurrent users. A custom view server calls
`enterRequestScope(request)` as the first statement of stx's `onRequest` hook:
after an `await` it reaches no script. `runWithViewRequestScopes()` in
`@stacksjs/server` wraps a render with that request's cache and feature flags.

## Configuration paths

| Concern | Read |
|---|---|
| application, SEO, launch | app.ts |
| model connection and SQL behavior | database.ts, query-builder.ts |
| credentials, sessions, cookies, OAuth, magic links | auth.ts, hashing.ts |
| model API exposure and row ownership | security.ts |
| background work and cache | queue.ts, cache.ts |
| uploads and disks | filesystems.ts, default local disk |
| mail, SMS and notifications | email.ts, sms.ts, notification.ts, services.ts |
| deployment | cloud.ts, its named tsCloud export and default wrapper |
| frontend | stx.ts, css.ts, ui.ts |
| agent installation | app/Skills/, defaults/ai/, stacks-skills package |

Use `stacks-env` for validated/coerced environment variables, encrypted files
and shared-box tenant isolation. Config files hold expressions referencing env;
editing a nested live object is not the same as persisting that source file.

## Gotchas

- **`@stacksjs/config` is a Proxy over `defaults` and `overrides`:** never capture `const s = config.services` and mutate it in place (once `overridesReady` resolves, reads flip to `overrides[key]` and ignore mutations on the captured default object). In tests, `await overridesReady` in `beforeAll` and assign (`config.services = { ...config.services, ... }`). Assigning `{}` reads as unset and falls back to defaults.
- **Config sections overlay framework defaults** rather than discarding omitted sibling keys.
- Fresh `--minimal` apps omit optional `config/*.ts` files and fall back to framework defaults; run `buddy config:publish <name>` to materialize an app-safe copy before customizing.
- `config/code-style.ts` replaced `config/lint.ts` (see `stacks-lint`).
- `complianceProfile()` throws on unknown profile names instead of treating them as unset; explicit app settings (`false` and `0` included) override `complianceDefault(...)`.
- Never cache `useRequestEvent()` or request-scoped config snapshots in module globals; they belong strictly to the active request scope.
- Editing a live `config.*` object at runtime does not persist changes back to `config/*.ts`.

## Sources and verification

Public contract: `storage/framework/core/config/src/index.ts`,
`config.ts`, `overrides.ts`, `sources.ts`, `capabilities.ts`,
`features.ts`, `discovered-resources.ts` and `request-context.ts`.
Retained tests are under `core/config/tests/`; driver readiness also has
`core/search-engine/tests/early-proxy.test.ts`.

## Related Skills

- `stacks-configuration` - `bunfig.toml` preload order, `tsconfig`/`tsgo` chain, and project bootstrap.
- `stacks-settings` - mutable runtime application settings (`@stacksjs/settings`) with validation, AES-GCM encryption, caching, tenant scoping, and audit events.
