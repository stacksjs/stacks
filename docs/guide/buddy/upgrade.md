---
title: Upgrade Command
description: "Upgrade Stacks, synchronize framework defaults and skills, and refresh the agent setup already used by your project."
---
# Upgrade Command

`buddy upgrade` updates the Stacks framework. It synchronizes the framework's
managed files and bundled skills, then refreshes the agent setup your project
already uses. `buddy update` is an alias.

```bash
buddy upgrade --dry-run     # Review the target and proposed changes
buddy upgrade               # Apply the upgrade
buddy test                  # Verify your application against the new framework
```

Run this in an application checkout. Framework contributors update the Stacks
source through Git, then test and release that source for applications to use.
Keep application customizations in `app/`, including `app/Skills/` for skill
overrides, rather than editing framework-managed files.

## Choose a release or source

| Option | Behavior |
| --- | --- |
| `-V, --version <version>` | Select a published framework version |
| `--stable` | Select the latest stable release |
| `--canary` | Select the canary channel; vendored apps sync `main`, package-managed apps use the npm `canary` dist-tag |
| `--from <path>` | Use a local Stacks checkout: a vendored app syncs its source, a package-managed app builds and installs its packages |
| `--dry-run` | Preview without writing files, installing dependencies, running migrations, or refreshing AI setup |
| `--allow-downgrade` | Accept older dependency versions that the target release requires |
| `-f, --force` | Reapply the selected target; in vendored apps, also allow overwriting uncommitted managed files |
| `--no-postinstall` | Skip installation and follow-up hooks; review the recovery steps below |
| `--verbose` | Print diagnostic output |

```bash
buddy upgrade --stable --dry-run
buddy upgrade --version 0.75.517 --dry-run
buddy upgrade --canary
buddy upgrade --from ~/Code/stacks --dry-run
```

An explicit version selects that release. Otherwise the saved channel applies,
with stable as the default. A vendored app can auto-detect a nearby Stacks
checkout when no explicit release/channel choice prevents it. Read the printed
`source:` line to confirm what will be installed. In a package-managed app,
`--from` installs the checkout's own build instead of a published release; see
[A local Stacks checkout](#a-local-stacks-checkout).

Stable refers to the published release channel, not a guarantee that your app
needs no compatibility testing. Review the [release notes](https://github.com/stacksjs/stacks/releases)
and the [upgrade guide](/upgrade-guide) before applying changes.

## What the framework upgrade changes

### Package-managed apps

When `storage/framework/core` is absent, the upgrade selects a published
`stacks` release, aligns applicable framework declarations in `package.json`,
and installs that exact target. It checks the installed version before syncing
managed project files from `@stacksjs/defaults`.

#### A local Stacks checkout

`buddy upgrade --from <checkout>` runs unpublished framework changes in a
package-managed app, including when the checkout and the registry share a
version number:

- It builds `stacks` and every `@stacksjs/*` package that `stacks` pins, in the
  checkout, packs them under `storage/framework/runtime/local-stacks/`, points
  the `overrides` in `package.json` at those tarballs and installs them. Your
  other overrides stay.
- The checkout must be a git clone with its dependencies installed, and the
  build may only write ignored output there. The upgrade records the revision
  it used and how many uncommitted changes it carried.
- `--dry-run` names the revision, the packages and the `bun.lock` entries that
  would move, without building or writing anything.
- If a build or the install fails, `package.json`, the lockfiles and the
  installed packages are put back as they were.
- The overrides point at gitignored files, so do not commit `package.json` or
  `bun.lock` while they are there. A plain `buddy upgrade` first restores
  `package.json`, `bun.lock` and `pantry.lock` as they were on the registry and
  reinstalls the published packages, then upgrades as usual. Add
  `--version <the release you had>` to return without moving to a newer one.

```bash
buddy upgrade --from ~/Code/stacks --dry-run
buddy upgrade --from ~/Code/stacks
buddy upgrade --version 0.75.755
```

The invoking CLI bootstraps the install. Completion then runs once in a fresh
Bun process using the installed target's matching actions package. This lets
the target apply its own scaffold migrations even when the app started with
older actions or the target is newer than the CLI. A failed target migration
fails the upgrade and retains the installed files for diagnosis. A dry-run
does not install or invoke the target; its scaffold preview uses the currently
installed framework.

The sync refreshes launch scripts, supported project configuration, and an
existing vendored defaults copy. Apps using a link to `@stacksjs/defaults`
continue to use that package. A copied defaults tree receives a version stamp
at `storage/framework/defaults/.stacks-sync.json`; files the package no longer
ships are removed from that copy. Keep overrides in `app/`.

Flat `overrides` and `resolutions` for lockstep framework packages follow the
selected release. Nested rules, aliases, local links, `$dependency` references,
and other independently versioned packages retain their application-defined
values; `ts-cloud` is the exception described below.

The release's paired STX versions and Craft minimums are also considered. A
newer STX patch on the same release line is retained by default. Other declared
downgrades are listed and refused before writing or installing. Use
`--allow-downgrade` only when you intend to accept the target's versions; it
also opts into replacing a retained newer STX patch. Craft declarations below
the release's minimum are raised, while newer versions are retained.

#### `ts-cloud` comes with Stacks

An app does not need to declare `@stacksjs/ts-cloud`. Every Stacks release names
the oldest version it accepts, and the app gets one copy at or above it. The
upgrade removes a plain version the app still declares, directly or in flat
`overrides` and `resolutions`, once Stacks supplies the same version or a newer
one. Overrides of `@ts-cloud/core` and `@ts-cloud/aws-types`, which are released
with it, go the same way. A newer version, a link and a nested rule stay as they
are.

### Vendored apps

When `storage/framework/core` exists, the upgrade syncs framework source:

- `storage/framework/core/`, including runtime packages and commands.
- `storage/framework/defaults/`, including built-in actions, models and AI skills.
- `storage/framework/types/`, excluding the app-generated browser/server declarations.
- The root `buddy` and `bootstrap` launchers.

Derived directories and files such as `node_modules`, `dist`, and package
lockfiles under the core tree are excluded. The sync copies additions and
changes; files absent from the source are reported but retained in this path.
Uncommitted edits in managed paths stop the upgrade unless `--force` is set.

If the upgrade action itself changes, it restarts once using the new action so
new sync paths and deferred hooks can run in the same invocation.

## Skills and agent setup

Bundled skills ship as framework defaults. An upgrade refreshes those sources,
then runs `buddy setup:ai <provider> --force` for detected providers: Claude,
Cursor, Copilot, and Gemini. Codex setup always runs so a missing `AGENTS.md`
can be seeded. It does not enable every provider in a project.

The Codex refresh writes `.agents/skills`. When the project's `.gitignore` says
nothing about that directory, setup adds `/.agents/skills` beside the other
agent entries, so an app created before the directory existed does not gain
hundreds of untracked skill links. A `.gitignore` that already names the
directory, a negation included, is left as it is.

Claude setup adds links for new skills and refreshes existing generated skill
entries. Framework skills and project overrides under `app/Skills/` use the
same resolution order as a manual setup. Generated files installed with
`--copy` can be replaced by the forced refresh; keep authored skill changes in
`app/Skills/`. An edited `AGENTS.md`, a real `CLAUDE.md`, and
`.claude/launch.json` are preserved by setup.

An `AGENTS.md` nobody has edited is replaced with the current starter. Setup
compares it with every version Stacks has shipped, ignoring only measured
counts, blank lines, and the publishing rule `buddy new` swaps. One changed or
deleted line makes it yours, and it is never replaced. Setup also warns when the
file is over 32 KB, because Codex reads no further than that.

A failed agent refresh fails the upgrade and reports the provider's repair
command. To refresh a provider separately:

```bash
buddy setup:ai claude --force
```

The framework distributes its reviewed skill snapshot. It does not download
arbitrary upstream skill repositories during an application upgrade.

## Follow-up hooks and recovery

Package-managed upgrades refresh dependencies before syncing defaults and agent
setup. Vendored upgrades regenerate auto-imports, refresh dependencies when
needed, regenerate an existing `database/types.d.ts`, and apply pending local
migrations when `database/migrations/` exists. A `pantry.lock` selects Pantry
for the vendored dependency refresh; otherwise Bun runs. Both use
`install --force`.

A package-managed app with a `pantry.lock` runs `pantry install
--ignore-scripts` to bring the lock's workspace metadata up to date. In a
checkout without a `pantry/` directory that install first downloads the system
packages `deps.yaml` names, so it is allowed 20 minutes. Set
`PANTRY_DEPENDENCIES_TIMEOUT_MS` (milliseconds) to change the limit. If the
install is stopped or fails, run `pantry install --ignore-scripts` in the
project root, then rerun `buddy upgrade`.

Vendored auto-import, dependency-install and database-type failures currently
print non-fatal warnings. Migration and agent-setup failures return a nonzero
exit. Read the complete output and resolve warnings before deploying.

`--no-postinstall` skips these follow-up steps. For package-managed apps it
also returns before the installed defaults and agent setup are synchronized.
Use it to stage a manifest change, then rerun the upgrade without the flag to
complete installation and synchronization.

If files synchronized but a hook failed, repair the reported step and rerun
with `buddy upgrade --force` to reapply the target and hooks. Run your tests,
lint and typechecks before deploying. A preview performs none of these writes
or hooks.

## Why a dependency install alone is insufficient

Changing the `stacks` version and running `bun install` updates installed
packages, but does not perform the upgrade's managed project-file sync or
refresh generated agent entrypoints.

Boot uses a packaged defaults copy when a stamped vendored copy is older than
the declared installed framework. An unstamped tree retains the legacy
vendored precedence. `buddy dev`, `buddy doctor`, and `buddy upgrade --dry-run`
report defaults drift; `buddy upgrade` reconciles it.

## Other upgrade commands

| Command | Scope |
| --- | --- |
| `buddy upgrade:dependencies` / `upgrade:deps` | Run the project's dependency update action (`pantry --update && bun install`) |
| `buddy upgrade:bun` | Invoke the Bun upgrade action; inspect its availability in your installed release |
| `buddy upgrade:shell` | Refresh the Oh My Zsh Buddy integration |
| `buddy upgrade:binary` | Build and install the global Stacks binary; the CLI currently requires root |
| `buddy upgrade:all` | Request framework, dependency, Bun and binary upgrades |

These commands have different scopes. Plain `buddy upgrade` does not update
all unrelated dependencies or the system runtime. The dependency action does
not implement security prioritization or an interactive major-version review.
Use [Buddy Bot](https://github.com/stacksjs/buddy-bot) for a reviewed dependency
update workflow.

## Roll back deliberately

Before upgrading, commit application changes and back up any database the
vendored migration hook can change. Git can restore tracked manifests and
lockfiles, but cannot restore a gitignored defaults copy or undo migrations.

To return to a published framework release, preview it explicitly:

```bash
buddy upgrade --version <previous-version> --allow-downgrade --dry-run
```

Apply the same command without `--dry-run` after reviewing it. Restore the
application's corresponding tracked files and database backup as required by
that release. Installing an older `stacks` dependency alone does not reverse
all managed files or database changes.

## Related commands

- [Command reference](/guide/buddy/commands)
- [Health checks](/guide/buddy/commands#doctor)
- [Using skills](/skills/using)
