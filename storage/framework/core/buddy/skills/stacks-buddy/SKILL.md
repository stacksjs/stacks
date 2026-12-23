---
name: stacks-buddy
description: Use for buddy/bud/stacks CLI - commands, flags, make:* scaffolding, dev/build/deploy/env/mail.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Buddy CLI

Lazy-loaded CLI runtime for Stacks (`./buddy`, `bud`, `stacks`; `stx` is the separate STX template binary). `docs/guide/buddy/commands.md` is generated from the runtime registry and is the authoritative command count and reference.

## Key Paths

- Core package: `storage/framework/core/buddy/src/` (`cli.ts`, `launcher.ts`, `lazy-commands.ts`, `config.ts`, `commands/`)
- Root shell entry: `buddy` (runs `bun run ./storage/framework/core/buddy/src/cli.ts`)
- Machine project list & daemon: `storage/framework/core/path/src/projects.ts`, `storage/framework/core/actions/src/daemon/`
- App commands & templates: `app/Commands/` (auto-discovered), optional `app/Commands.ts`, `storage/framework/defaults/`

## Everyday Commands & Piped Output

- **Narrow discovery:** `buddy list -f <term>` (or `-n <namespace>`, `--json`); `buddy route:list --path auth --method POST --name ...` (prints one compact line per route when piped).
- **Quality & checks:** `buddy lint` (compact piped report; pass `--verbose` for every finding), `buddy lint:fix <paths>`, `buddy typecheck`, `buddy test`, `buddy doctor`.
- **Multi-project:** `buddy --project <name|path> <cmd>`, `buddy projects[:add|remove|scan|prune]`, `buddy cd <name>`, `buddy admin [project]` (`dashboard`), `buddy daemon[:start|stop|restart|logs|status]`, `buddy tray`.
- **Custom commands:** drop a `.ts` file using `defineCommand()` from `@stacksjs/cli` into `app/Commands/` (no registration needed; automatically boots the app).

## When to Read References

- [references/command-catalog.md](references/command-catalog.md) - Full flags/options for dev, build, database, `make:*`, `generate:*`, env, cloud, DNS, mail, lint, maintenance, and other commands.
- [references/launcher-daemon-and-plugins.md](references/launcher-daemon-and-plugins.md) - Global launcher & project handoff, background daemon & `generation.commitApproval` review, Craft tray, `lazy-commands.ts` groups, `buddy.config.ts`/plugins, custom command forms (`app/Commands/`, `app/Commands.ts`), and `buddy doctor` hygiene checks.

## Gotchas

- Root `buddy` resolves vendored `storage/framework/core/buddy/src/cli.ts` first, then `node_modules/@stacksjs/buddy`, then `pantry` (kept in sync with `projectCliEntry()` by `buddy/tests/launcher.test.ts`).
- `--project` is consumed by the launcher only for built-in commands; app commands receive their own `--project` untouched. `build`, `make`, `preview`, `serve`, `serve:api`, and `share` use `-p` for another flag, so use `--project` there.
- `buddy dev:admin` (`dev:dashboard`) replaces the CLI process with the admin server; `dev:frontend` aliases `dev:pages`/`dev:views`; `dev:system-tray` aliases `dev:tray`.
- Commands lazy-load with a 5s timeout per command (`buddy list` loads all commands; unknown commands load only `version`). `APP_KEY` auto-generates unless the command is in the skip list.
- `buddy dev` with a custom `APP_URL` starts `rpx` HTTPS proxy with certs in `~/.stacks/ssl/`; `share` uses localtunnel and auto-starts companion dev servers.
- `buddy build` with no flags builds frontend views when non-TTY (interactive picker in a terminal); pass `--stacks` / `build:stacks` to build the framework.
- `buddy config:publish [name]` publishes defaults-only configs into `config/` (fresh `--minimal` apps omit optional configs until published).
- `mail:*` commands load AWS credentials from `.env.production` and `~/.aws/credentials`. `cloud:remove` handles stuck CloudFormation stacks with temporary IAM roles.
- Application commands in `app/Commands/` auto-boot the app; `buddy route:list` and `buddy schedule:list` reflect the live booted app. Register console listeners in `app/Listeners/Console.ts`.
