---
name: stacks-native
description: Use first when building any Stacks feature - native API cheat sheet, package catalog, driver limits, gotchas.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks, natively

Stacks ships native APIs for nearly everything an app needs. Start here to pick the right Stacks seam, then load only the companion file or subsystem skill your task touches.

## Companion Files (Load On Demand)

- [Idiom Cheat Sheet](references/idiom-cheatsheet.md) - verified snippets for Models, Queries, Migrations, Actions, Routes, Auth, Jobs, Scheduler, Events, Mail/Messaging, STX Frontend, CLI, Tests, and Deploy.
- [Platform Services, Domains, and Utilities](references/platform-and-domains.md) - idiomatic calls for cache, storage, search, malware, maps, AI, desktop, mobile, commerce, payments, CMS, newsletter, i18n, and utilities.
- [End-to-End Recipes](RECIPES.md) - vertical tracer bullets from model to migration to protected CRUD to test.
- [Package Catalog](CATALOG.md) - every core package's skill, exports, and modules, one searchable line at a time. Never load it whole: `rg -w lockRow CATALOG.md` finds who exports a name, `rg "^queue " CATALOG.md` lists one package.
- [Driver Capabilities](CAPABILITIES.md) - records which drivers are supported, partial, or experimental.

## Ten Rules

1. **Model first.** Schema, validation, relations, traits, and factories live in `defineModel()`. Generate migrations (`./buddy generate:migrations`), never hand-write SQL for model tables.
2. **`useApi` before custom actions.** It registers authenticated, row-scoped CRUD at runtime. Write an Action only when behavior differs from CRUD.
3. **Override, don't fork.** Same path under `app/` overrides `storage/framework/defaults/app/`. Use `extendModel()` to add fields to a built-in model.
4. **Use auto-imports bare.** Actions, routes, jobs, listeners, middleware, controllers, commands, and `.stx` scripts use `RUNTIME.md` globals bare. Keep explicit imports in `app/Models/`, standalone scripts, framework packages, imported client `.ts` modules, and type-only imports.
5. **Prefer narrow runtime subpaths** (such as `@stacksjs/database/runtime`) when importing explicitly so request paths stay lean.
6. **Money is integer minor units (cents)** everywhere - never floats.
7. **Model calls join `transaction()` on SQLite, Postgres, and MySQL** (via `AsyncLocalStorage`). Use `tx` for raw query-builder writes and on Turso/libSQL.
8. **Check silent failure paths.** `mail.send`, `notify`, and `dispatch` resolve on failure (use `sendOrFail` / `dispatchAndCollect` or inspect `result.success`), and every `log.*` is async (`await log.flush()` or `log.fatal()` before `process.exit`).
9. **A config type is not driver support.** Check [CAPABILITIES.md](CAPABILITIES.md) before promising a provider.
10. **Prove it.** Run `./buddy lint`, `./buddy test`, and `./buddy typecheck`. UI work must pass `stacks-design-taste/references/preflight.md`.

## Auto-Imports Boundary

Before adding an import in app code, run `rg -w <name> storage/framework/auto-imports/RUNTIME.md`: a match under "Server" or "STX client scripts" means use it bare there (refresh with `./buddy generate:auto-imports`). The common ones:

- **Server globals (after boot):** all models & jobs; `Action`, `route`, `response`, `request`, `Middleware`, `url`, `schema`, `db`, `sql`, `log`, `config`, `path`, `HttpError`, `Auth`, `dispatch`, `listen`, `mail`, `template`, `notify`, `emit`, `emitToUser`, `createChannel`, `schedule`, `cache`, `Bus`, `Http`, `Health`, `Feature`, `collect`, `Str`, `t`, `setLocale`, `makeHash`, `verifyHash`, `defineModel`; plus `resources/functions/` exports.
- **`<script client>` globals:** `state`, `derived`, `effect`, `watch`, `onMount`, `onDestroy`, `navigate`, `toast`, `useFetch`, `useQuery`, `useMutation`, `useColorMode`, `useDark`, `keptState`, `cachedQuery`, `clearServerData`, macros; demand-inline `useForm`, `useCompletion`, `useScroll`, `useIntersectionObserver`, `useMouse`, `useParallax`.
- **Always import explicitly:** `env`, `Storage`, `transaction`, `job`, `validate`, `defineEvents`, `defineGates`, `defineCommand`, `Job` from `@stacksjs/queue` (global `Job` is the model), `Error`/`Request` models, and `import type` names.
- **Tests get globals via `tests/setup.ts`** awaiting `bootTestEnvironment()` from `@stacksjs/testing` (upgrade legacy `setupTestEnvironment()` calls).

## Common Anti-Patterns to Avoid

- **Bloated route files:** keep `routes/*.ts` to 1 route per line delegating to `'Actions/<Domain>/*Action'`, group with `route.group()`, and delete unused scaffold routes.
- **Copy-pasted framework helpers:** use `@stacksjs/auth/cookie`, `route.health()`, `honeypot` middleware (`@stacksjs/forms/spam`), `Actions/Auth/CsrfTokenAction`, `Actions/Password/SendPasswordResetEmailAction`, `@stacksjs/hq/service`, and `@stacksjs/hq/connect-return` directly.
- **Relative default imports:** import `@stacksjs/defaults/<path>.ts`, never `../storage/framework/defaults/...`.
- **Vanilla DOM in `.stx`:** never use `var`, `document.*`, or `window.*` in STX templates; use signals, directives, and composables.
- **Browser globals in `resources/functions/`:** one module calling `state()`/`useDark()`/`document` at import time breaks the entire server auto-import barrel (`functions.ts`); put browser-only helpers in `resources/composables/`.
- **Redundant deps:** when `better-dx` is in `package.json`, do not re-declare its bundled tools and set `linker = "hoisted"` in `bunfig.toml`.
- **External CLI workarounds & app-local framework patches:** prefer native `@stacksjs/*` / `ts-*` packages (no `ffmpeg`) and fix framework gaps upstream (`stacks-upstream`).

## Cross-Cutting Boundaries

- **Feature bundles vs mounted routes:** enabling a bundle selects models/migrations/views; route mounting is separate (`app/Routes.ts`, `STACKS_DEFAULT_ROUTES`, `security.api.models`).
- **Row ownership fails closed (`security.api.rowScoping: 'deny'`):** `useApi` write routes 404 until the model declares an owner (`belongsTo: ['User'|'Team']`, an `ownership` resolver, or explicit `ownership: false`).
- **Skill vs source:** if a skill disagrees with source code, trust the source and fix the skill.
- **Freshness check (framework repo):** `./buddy docs:native-skills` regenerates `CATALOG.md` and `CAPABILITIES.md`; `./buddy docs:native-skills --check` verifies package coverage.
