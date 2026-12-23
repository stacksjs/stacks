---
name: stacks-development
description: Use for dev setup - dev server, HMR, reverse proxy, local SSL, IDE tooling.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Development

Local dev servers, worker hot reload, `rpx` HTTPS reverse proxy, `bunfig.toml` preloader, production server build, and IDE defaults.

## Key Paths

- Dev action handlers: `storage/framework/core/actions/src/dev/` (`api.ts`, `views.ts`, `dashboard.ts`, `docs.ts`, `components.ts`, `desktop.ts`, `system-tray.ts`)
- Production server & Docker: `storage/framework/server/` (`src/index.ts`, `src/utils.ts`, `build.ts`, `Dockerfile`)
- Buddy commands & SSL: `storage/framework/core/buddy/src/commands/{dev,build,setup,doctor,maintenance}.ts`, `storage/framework/core/actions/src/setup/ssl.ts`
- Config & preloader: `config/ports.ts`, `config/ui.ts`, `bunfig.toml`, `storage/framework/defaults/resources/plugins/preloader.ts`, `storage/framework/defaults/ide/`

## Default Ports & Core Commands

Ports (`config/ports.ts`): `frontend` `3000` (`PORT`), `backend` `3001`, `admin` `3002`, `library` `3003`, `desktop` `3004`, `email` `3005`, `docs` `3006`, `inspect` `3007`, `api` `3008`, `systemTray` `3009`, `database` `3010`.

- `buddy dev` - starts all servers (frontend, API, docs, dashboard, plus `rpx` HTTPS proxy if `APP_URL` is a custom domain); narrow with `buddy dev api`, `buddy dev frontend`, `buddy dev dashboard`, `--browser`, `--site`, `--verbose`.
- `buddy setup` / `buddy setup:ssl` / `buddy doctor` / `buddy clean` / `buddy fresh` / `buddy down` / `buddy up` / `buddy status`.
- `buddy build [components|docs|server]` / `buddy build:core` / `buddy build:stacks` / `buddy build:cli`.

## When to Read References

- Open [references/servers-ssl-and-ide.md](references/servers-ssl-and-ide.md) for full CLI flags, unified `startDevelopmentServer()` & rolling worker HMR (`startAppDevSession()`), dashboard `/api/config/*` & `/__buddy/` routes, `rpx` + `~/.stacks/ssl/` cert setup, `preloader.ts` phases & `bunfig.toml`, production `QUEUE_WORKER` / Docker build pipeline, and Cursor/VS Code/JetBrains/Zed IDE defaults.

## Gotchas

- `@stacksjs/development` is a stub (`export {}`) - real dev tooling lives in `@stacksjs/actions`, `@stacksjs/buddy`, and `storage/framework/server`.
- `preloader.ts` skips fast commands (`dev`, `build`, `test`, `lint`, `--version`, `--help`) - auto-imports are absent in those commands, though server entrypoints run their own runtime boot.
- Do not add `--watch` to Buddy-managed dev workers: `startAppDevSession()` owns rolling handoff on private ports and switches traffic only when the new worker is ready.
- `STACKS_PROXY_MANAGED=1` prevents sub-servers from starting duplicate `rpx` proxies; SSL certs live in `~/.stacks/ssl/` (shared across projects on the same domain).
- `buddy fresh` cleans **and** reinstalls dependencies; `buddy clean` only deletes build artifacts.
- On a deployed server, `bun -e "..."` skips the app's config preload (`config.<app>` becomes `undefined`); run one-off scripts as a temporary `.ts` file inside `/var/www/<site>/current` and delete it afterward.
- In a fresh git worktree on macOS, clone `node_modules` and `pantry` with `/bin/cp -cR` (Apple APFS copy-on-write, not GNU `cp`) instead of running `pantry install` inside the worktree or symlinking `pantry/`.
- Never map `*.stx` to `html` in VS Code `files.associations`; it steals `.stx` files from `Stacks.vscode-stacks`.
- The Craft native dashboard window connects to `http://localhost:<port>` directly even when HTTPS `rpx` is active; `/api/config/*` edits top-level scalar literals only.
