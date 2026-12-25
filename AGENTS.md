# AGENTS.md

Canonical guidance for AI coding agents (Claude Code, OpenAI Codex CLI, Cursor, Antigravity)
working in this Stacks application. This is the only agent-instruction file committed -
`buddy setup:ai` generates provider-specific links (`CLAUDE.md`, `.claude/skills/`,
`.agents/skills/`, ...) from `storage/framework/defaults/ai/` and package `skills/`.

**This file is a map: it states non-negotiable rules and points to the owning skill.** Read the
relevant `SKILL.md` before non-trivial work rather than guessing an API.

---

## Project conventions (mandatory)

### Linting
- Use **pickier**, never eslint directly.
- Lint: `./buddy lint`. Errors fail CI, warnings do not. Auto-fix: `./buddy lint:fix <paths>` (scope to changed paths so unrelated files stay untouched). Reach for `bunx --bun pickier .` only for flags buddy does not expose.
- For intentional unused variables, prefer `// eslint-disable-next-line` over prefixing with `_`.

### Frontend
- Use **stx** for templating, never vanilla JS (`var`, `document._`, `window._`) in stx templates.
- Use **ts-css** utility classes (Tailwind-like).
- stx `<script>` tags may only contain stx-compatible code (signals, composables, directives).

### Dependencies
- **buddy-bot** handles dependency updates, not renovatebot.
- **better-dx** bundles shared dev tooling (`typescript`, `pickier`, `bun-plugin-dtsx`, `bun-git-hooks`, `@stacksjs/gitlint`, `bunfig`, `@types/bun`, ...). If `better-dx` is in a `package.json`, do not re-declare what it ships (declare runtime imports as `dependencies`), and ensure `bunfig.toml` sets `linker = "hoisted"`.
- Do not use Bun's `catalog:` protocol; declare explicit version ranges in `package.json`.

### Commits
- Use conventional commit messages (`fix:`, `feat:`, `chore:`, ...).
- Publish completed work to `origin/main` as Chris (`chris@stacksjs.com`), without
  coauthor trailers. Branch before editing on the default branch, integrate
  current `origin/main`, and use a normal fast-forward push. Never force-push.

### Shell
- Quote globs meant for the program (`grep -r x --include='*.ts' .`): unquoted, zsh stops the whole command with `no matches found`. Never name a shell variable `path` in zsh; it is `$PATH`.

### Requirements
- Bun >= 1.3.0, SQLite >= 3.47.2. TypeScript throughout.

---

## Repository map

| Path | What lives here |
|---|---|
| `app/` | Your application code (override model): `Actions/`, `Validators/`, `Jobs/`, `Listeners/`, `Middleware/`, `Mail/`, `Commands/`, `Models/`, `Skills/`, and top-level `Routes.ts`, `Validators.ts`, `Events.ts`, `Gates.ts`, `Scheduler.ts`, `Middleware.ts`, `Listener.ts` |
| `routes/` | Route files (`api.ts`, `web`, ...), registered via `app/Routes.ts` |
| `config/` | ~57 typed config files (`app.ts`, `database.ts`, `auth.ts`, `services.ts`, `queue.ts`, `cache.ts`, `email.ts`, `commerce.ts`, `cms.ts`, `payment.ts`, `ai.ts`, `cloud.ts`, `ui.ts`, `css.ts`, ...) |
| `database/` | `migrations/`, seeders, local SQLite files |
| `resources/` | stx frontend: `views/`, `components/`, `layouts/`, `partials/`, `functions/` |
| `storage/framework/` | Framework internals + **defaults** (`defaults/app/` including the 119 built-in `Models/`, `defaults/ai/` with agent skills, `core/` packages, `server/`, dashboard, auto-import manifests). Read-only unless working on the framework. In package apps, import defaults via `@stacksjs/defaults/<path>.ts` (no `.ts` in `.stx`). Machine-local caches (`framework/stx/`, `framework/runtime/`, `cloud/`) are gitignored and safe to delete |
| `tests/`, `cloud/`, `content/`, `docs/`, `locales/`, `public/` | Bun tests, AWS/cloud infra, CMS content, docs, i18n, static assets |

### The `app/` override model
Stacks resolves `app/` first and falls back to `storage/framework/defaults/app/` (897 default actions and 119 built-in models you can use or override). Prefer `extendModel()` over copying a full built-in model.

---

## Building features: feature → skill index

Start with `stacks-native` when choosing a capability (catalog + driver limits in `CATALOG.md` / `CAPABILITIES.md`; verify coverage with `buddy docs:native-skills --check`). Core packages own their skills under `storage/framework/core/<pkg>/skills/`; workflow, craft, and marketing skills live in `storage/framework/defaults/ai/skills/`; project skills live in `app/Skills/`. Docs: https://stacksjs.com/docs/skills.

### Backend / API / Domain / CLI
| Task | Skill |
|---|---|
| End-to-end new feature (model -> migration -> action -> route -> test) | `stacks-new-feature` |
| API, routes, request/response, OpenAPI, typed client, actions, middleware | `stacks-api`, `stacks-router`, `stacks-routes`, `stacks-actions`, `stacks-middleware` |
| Models, ORM, database, query builder, migrations | `stacks-models`, `stacks-orm`, `stacks-database`, `stacks-query-builder`, `stacks-migrations` |
| Auth, security, WAF, compliance, malware scanning | `stacks-auth`, `stacks-security`, `stacks-waf`, `stacks-compliance`, `stacks-malware` |
| Jobs, queues, scheduler, cron, events, listeners | `stacks-jobs`, `stacks-queue`, `stacks-scheduler`, `stacks-cron`, `stacks-events`, `stacks-listeners` |
| Mail, notifications, SMS, push, chat, realtime, search | `stacks-mail`, `stacks-email`, `stacks-notifications`, `stacks-sms`, `stacks-push`, `stacks-chat`, `stacks-realtime`, `stacks-search-engine` |
| Cache, storage, validation, errors, env, config, settings, logging, AI, HQ | `stacks-cache`, `stacks-storage`, `stacks-validation`, `stacks-error-handling`, `stacks-env`, `stacks-config`, `stacks-settings`, `stacks-logging`, `stacks-ai`, `stacks-hq` |
| Commerce, payments, CMS, admin dashboard (widgets (486 components)), i18n | `stacks-commerce`, `stacks-payments`, `stacks-cms`, `stacks-dashboard`, `stacks-i18n` |
| Utilities (strings, arrays, collections, objects, datetime, slugs) | `stacks-strings`, `stacks-arrays`, `stacks-collections`, `stacks-objects`, `stacks-datetime`, `stacks-slug` |
| Buddy CLI (`buddy list` / `docs/guide/buddy/commands.md`), scaffolding, custom commands | `stacks-buddy`, `stacks-cli`, `stacks-scaffolding` |
| Build, mobile/Craft, deploy, cloud, dev server, debugbar, diagrams | `stacks-build`, `stacks-mobile`, `stacks-deploy`, `stacks-cloud`, `stacks-development`, `stacks-server`, `stacks-debugbar`, `stacks-technical-diagrams` |
| Testing mechanics and TDD discipline | `stacks-testing`, `stacks-tdd` |

### Engineering craft & marketing
- **Engineering craft** (`stacks-flow` routes all craft workflows, including specs/tickets/triage/prose skills adapted from [mattpocock/skills](https://github.com/mattpocock/skills), [blader/humanizer](https://github.com/blader/humanizer), and [theclaymethod/unslop](https://github.com/theclaymethod/unslop); full map in `storage/framework/defaults/ai/skills/stacks-flow/upstream-skills.json`):
  - `stacks-new-app`, `stacks-grilling`, `stacks-plan-review`, `stacks-codebase-design`, `stacks-domain-modeling`, `stacks-tdd`, `stacks-investigate`, `stacks-upstream`, `stacks-review`, `stacks-browse`, `stacks-security-audit`, `stacks-guard`, `stacks-wizard`, `stacks-handoff`, `stacks-retro`, `stacks-writing-for-agents`, `stacks-humanizer`, `stacks-unslop`, `stacks-perfect-docs`.
- **Marketing:** read `stacks-marketing` to route all 53 marketing playbooks in `stacks-marketing/CATALOG.md` (copywriting, SEO/GEO, CRO, ads, email/SMS, launches, pricing, analytics, referrals). Drafting never authorizes sending, spending, publishing, or scheduling.

---

## Auto-imports

Read `storage/framework/auto-imports/RUNTIME.md` before adding imports in app code (refresh with `buddy generate:auto-imports` / `buddy setup:ai`). Full rules: `stacks-auto-imports`.

**stx templates (browser):** delivery uses eager runtime bindings, compiler bindings, and demand-inline composables. `storage/framework/browser-auto-imports.json` is ambient-only (`tsc`), not proof of browser delivery; see `stacks-composables/BROWSER.md`.

<!-- runtime-globals:begin - generated from the stx runtime and checked by
     core/composables/tests/skill-runtime-globals.test.ts. Every name between
     these markers must be attached to `window` by getCachedSignalsRuntime(),
     and every name it attaches must appear here. Do not edit from
     browser-auto-imports.json; see #2585. -->

- The `use*` composables, in full, because a half-remembered name is the
  whole problem: `useAsync`, `useAsyncData`, `useClickOutside`, `useColorMode`,
  `useCounter`, `useDark`, `useDebounce`, `useDebouncedValue`,
  `useEventListener`, `useEventSource`, `useFetch`, `useFocus`, `useHead`, `useInterval`,
  `useLocalStorage`, `useMutation`, `usePreferences`, `useQuery`, `useRef`, `useRoute`,
  `useSearchParams`, `useSeoMeta`, `useSessionStorage`, `useStore`,
  `useStream`, `useThrottle`, `useTimeout`, `useToast`, `useToggle`, `useWebSocket`.
- Signals and lifecycle: `state`, `derived`, `effect`, `batch`, `memo`, `nextTick`,
  `onMount`, `onDestroy`, `provide`, `defineStore`, `stx`.
- Shared asynchronous work: `sharedRequest`.
- Kept values: `keptState` is a state kept in localStorage between visits
  (name, initial value, and a scope option), so a phone tab draws last launch's
  data at once. Scope it to the signed-in account; a scope of false keeps
  nothing. `setKeptScope` sets the scope that kept values and cached queries
  use when they name none (the signed-in account), `flushKeptState` finishes
  writing what is kept (before signing out, or in a test), and
  `forgetKeptState` clears one scope, or every kept value, on sign-out.
  `cachedQuery` is a query kept per account and refreshed behind: it answers
  from the kept copy at once and replaces it with the fresh one.
- Server-rendered data: `clearServerData`. The page embeds its hydration payload
  in a `script[data-stx-server-data]` tag, which `useFetch` and `useQuery` read
  once on mount instead of refetching. `clearServerData(key)` drops one entry and
  `clearServerData()` drops all of it, so the next read goes to the network -
  which is what you want after a mutation has made the embedded copy stale.
- Routing and UI: `navigate`, `goBack`, `goForward`, `modal`, `drawer`, `toast`,
  `stxAlert`, `stxConfirm`.
- **Vue-compatible aliases onto the above**: `ref` (= `state`), `computed`
  (= `derived`), `reactive`, `watch`, `watchEffect`. Prefer `state` / `derived`
  / `effect` in new code (see `stacks-stx`).

<!-- runtime-globals:end -->

- Compiler/demand bindings also include `useMediaQuery`, `usePreferredReducedMotion`, `useForm`, `useCompletion`, `useIntersectionObserver`, `useScroll`, `useMouse`, `useParallax`. Bare stx `useForm(schema, initialValues)` differs from imported Stacks `useForm({ initialValues, schema, onSubmit })`.
- Browser auto-imports inject into STX script entries only (not imported `.ts` modules). Components in `resources/components/` and functions in `resources/functions/` resolve automatically. Keep browser-only code (`state()`, `useDark()`, `document`) OUT of `resources/functions/` (it breaks the server auto-import barrel); put it in `resources/composables/`.

**Server** (routes, `app/Actions/`, `app/Jobs/`, `app/Middleware/` - injected into `globalThis` after boot):
- All 119 models (`User`, `Product`, `Order`, ...) except `Error` and `Request` (which shadow built-ins - import explicitly). Prefer `ModelRow<typeof User>` (imported type) over `UserModel`.
- Exports from `app/Jobs/`, `app/Controllers/`, `resources/functions/`, plus framework helpers (`Action`, `route`, `response`, `schema`, `path`, `storage`, `log`, `Auth`, `defineModel`, ...).
- Keep explicit imports in `app/Models/` (migrations/seeds skip preloader), standalone scripts, framework packages, type-only imports, and `Job` from `@stacksjs/queue` (global `Job` is the model).

---

## Data layer: models, ORM, query builder, migrations

**Migrations are derived from models, never hand-written for model tables.** Models live in `app/Models/` and `storage/framework/defaults/app/Models/` (119 built-ins, grouped into `commerce/`, `Content/`, etc.). 274 migrations ship for the built-in models. See `stacks-models`, `stacks-orm`, `stacks-migrations`, `stacks-database`, `stacks-query-builder`.

```bash
buddy generate:migrations     # 1. diff models vs model-snapshot.<dialect>.json, emit SQL
buddy migrate                 # 2. apply pending migrations (--diff previews; --auth for auth tables)
buddy migrate:fresh --seed    #    (dev only) drop everything, re-migrate, seed
```

Commit the model, generated migration, and `storage/framework/database/model-snapshot.<dialect>.json` together. Never run `buddy migrate:regenerate` casually without diffing.

**Synchronous ORM & `db` execution:** `Product.find(id)`, `.first()`, `.get()`, `.all()`, `.count()`, `.create()`, `db.selectFrom(...).get()`, and synchronous `db.transaction(tx => ...)` return values directly on SQLite, MySQL, and Postgres (`await` on a value is harmless). Failures throw synchronously where called: use `try`/`catch`, NEVER `.catch()`. Writes return promises only on models declaring `useSoftDeletes`, `useAudit`, `useActivityLog`, or an `async` hook (keep `set:` hooks synchronous with `makeHashSync`). Generated `useApi` write routes fail closed (`security.api.rowScoping: 'deny'`) without an owner declaration.

---

## The buddy CLI

`./buddy`, `bud`, and `stacks` invoke the same CLI (`stx` belongs to the stx engine). Run `buddy list` or `buddy <cmd> --help`; full reference in `stacks-buddy`.

- **Multi-project:** `--project <name|path>`, `buddy projects[:add|remove|scan|prune]`, `buddy cd <name>`, `buddy admin [project]` (alias: `dashboard`), `buddy daemon[:status|start|stop|restart|logs]`
- **Dev & build:** `buddy dev [frontend|api|docs|dashboard|desktop]`, `buddy down` / `buddy up`, `buddy build [components|functions|views|docs|cli|server|stacks]`, `buddy generate[:types|:openapi|:migrations|:entries|:ide-helpers]`
- **Database:** `buddy migrate [--diff|--auth]`, `buddy migrate:fresh [--seed]`, `buddy seed`, `buddy generate:migrations`
- **Scaffold (`make:*`):** `make:model`, `make:migration`, `make:action`, `make:validator`, `make:component`, `make:view` (`make:page`), `make:auth`, `make:hq-service`, `make:job`, `make:middleware`, `make:notification`, `make:policy`, `make:resource`, `make:command`, `make:factory`, `make:function`, `make:lang`, `make:database`, `make:queue-table`, `make:stack`, `make:certificate`
- **Quality, env, cloud, mail:** `buddy lint [--fix]`, `buddy format[:check]`, `buddy test [--unit|--feature]`, `buddy typecheck`, `buddy env:get|set|encrypt|decrypt|keypair|rotate|check`, `buddy deploy`, `buddy cloud [--ssh|--diff|--invalidate-cache]`, `buddy domains:purchase|add|remove`, `buddy dns`, `buddy email:*`, `buddy mail:*`, `buddy install|upgrade|about|doctor`

Custom commands live in `app/Commands/*.ts` (auto-discovered, written with `defineCommand()` from `@stacksjs/cli`; see `stacks-cli`).

---

## Stack essentials (frontend)

- **Templating:** `.stx` Single File Components (`<script server|client>`, `<template>`, `<style>`; `@if`/`@foreach`/`@layout`; `{{ x }}`). Callable signals (`state`/`derived`/`effect`), NEVER `var`/`document.*`/`window.*`. See `stacks-stx`, `stacks-composables`.
- **CSS & Icons:** ts-css utilities (`dark:` is class-based via `useColorMode()`/`@appearanceBootstrap`); Iconify `i-{collection}-{name}` (hugeicons default; never hand-roll SVG icons or add npm icon packages). See `stacks-ts-css`.
- **Fonts, Images, Media:** `fonts` config + `font-display: swap` (no `next/font`); `<img>` + `@stacksjs/storage` (no `next/image`); `@stacksjs/video`, `@stacksjs/audio`, `@stacksjs/image` (no `ffmpeg`).
- **Motion:** no animation library (`framer-motion`/`gsap`). Use ts-css transitions, CSS keyframes, scroll-driven CSS, and motion composables gated with `usePreferredReducedMotion()`.

## Design & anti-slop skills (read SKILL.md before building UI)

| Task | Read |
|---|---|
| Premium / anti-slop frontend (start here; shared rules & pre-flight) | `stacks-design-taste` |
| High-variance + deterministic motion / Soft / Minimalist / Brutalist | `stacks-design-taste-codex`, `stacks-design-soft`, `stacks-design-minimalist`, `stacks-design-brutalist` |
| Upgrading existing UI / Truncation fix | `stacks-redesign`, `stacks-design-output` |
| Image-first UI / Reference images / Brandkit | `stacks-image-to-code`, `stacks-imagegen-web`, `stacks-imagegen-mobile`, `stacks-brandkit` |

---

## Hard rule: no em-dashes in user-visible output

Never emit an em-dash (`—`) or a separator en-dash (`–`) in any user-visible string (headlines, body copy, labels, buttons, alt text, captions). Use a regular hyphen `-`, a comma, or two sentences. Pre-flight failure.

## Before finishing

- Lint: `./buddy lint` (fix with `./buddy lint:fix <paths>`). Security scan (CI gate): `./buddy security:scan --fail-on high`.
- Typecheck: `./buddy typecheck` (app) or `bun run typecheck` (framework internals, TypeScript 7).
- Tests: `./buddy test` (app `tests/`) AND `bun test ./storage/framework/core/<package>/tests` (one package at a time when editing `storage/framework/core/<package>/`).
- Docs/skills/config/buddy changes: run every `docs:*:check` script in `package.json`.
- UI work: pass every box in `stacks-design-taste/references/preflight.md` (load only that file for the check).
