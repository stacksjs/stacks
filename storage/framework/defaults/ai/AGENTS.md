# AGENTS.md

Guidance for every AI coding agent working in this Stacks application. This is
the starter version. Edit it freely: once you change it, `buddy setup:ai` and
`buddy upgrade` leave it alone. While it is unedited they keep it current.

---

## Find it before you build it

Stacks ships most of what an app needs. Look here first, in this order:

1. **The skill for the area.** `buddy setup:ai` links them into `.claude/skills/`
   and `.agents/skills/`; each `SKILL.md` names the reference files to open next.
   Start with `stacks-native` when you do not know which one.
2. **Who exports a name:** `rg -w <name>` in `stacks-native/CATALOG.md`.
3. **Whether it needs an import:** `rg -w <name> storage/framework/auto-imports/RUNTIME.md`.
4. **A signature:** `rg -lw <name> node_modules/@stacksjs/*/dist -g '*.d.ts'`.

These are lookups. Do not load a catalog, a lock file, or a model snapshot whole.

## Rules

- **Models are the schema.** Describe tables in `app/Models/` with `defineModel()`,
  run `./buddy generate:migrations`, review the SQL, then `./buddy migrate`. Never
  hand-write a migration for a model's table. Commit the model, the migration, and
  the model snapshot together. `extendModel()` adds to a built-in model.
- **Database calls are synchronous.** `User.find(1)` and `db.selectFrom('users').get()`
  return values and throw where they are called. Use `try`/`catch`, never `.catch()`.
- **Override, do not fork.** A file under `app/` wins over the same path in the
  framework defaults. Never edit `storage/framework/`.
- **`useApi` before a custom action** for plain CRUD. Its writes answer 404 until the
  model declares who owns a row.
- **Reusable validation lives in `app/Validators/`.** Reference custom validators by name or
  alias in `Action.validations` (built-ins: `Unique`, `Exists`, `UniqueEmail`; scaffold with
  `./buddy make:validator <Name>`, register aliases in `app/Validators.ts`, see
  `stacks-validation`).
- **Money is integer minor units** (cents), never floats.
- **Templates are stx**, with signals (`state`, `derived`, `effect`) and composables.
  No `var`, `document.*`, or `window.*` in a template.
- **Styling is ts-css utilities.** Icons are Iconify classes (`i-hugeicons-home-01`),
  never hand-drawn SVG or an npm icon package. No animation library, no ffmpeg:
  use CSS, the motion composables, and `@stacksjs/{video,audio,image}`.
- **Lint with pickier** through `./buddy lint`, never eslint. For an intentionally unused
  variable use `// eslint-disable-next-line`, not an underscore prefix.
- **Copy uses regular hyphens.** No em-dashes or separator en-dashes in anything a
  visitor reads.
- **A framework bug is fixed in the framework** (`stacks-upstream`), not worked
  around here.
- **Quote globs for the program** (`--include='*.ts'`): zsh, the macOS default, stops the whole
  command at an unquoted one. Never name a shell variable `path` there; it is `$PATH`.
- Conventional commit messages (`fix:`, `feat:`, `chore:`), header at most 72 characters.
- Only commit or push when asked.

Requires Bun >= 1.3.0 and SQLite >= 3.47.2. TypeScript throughout.

---

## Repository map

| Path | What lives here |
|---|---|
| `app/` | `Actions/`, `Validators/`, `Models/`, `Jobs/`, `Listeners/`, `Middleware/`, `Mail/`, `Commands/`, `Skills/`, plus `Routes.ts`, `Validators.ts`, `Events.ts`, `Gates.ts`, `Scheduler.ts` |
| `routes/` | Route files, registered in `app/Routes.ts` |
| `config/` | Typed configuration, one file per subsystem |
| `resources/` | stx frontend: `views/`, `components/`, `layouts/`, `partials/`; `functions/` is shared with the server, so browser-only code goes in `composables/` |
| `database/` | Migrations, seeders, local SQLite files |
| `storage/framework/` | Generated files and framework defaults, read-only |
| `tests/` | Bun tests; `tests/setup.ts` boots an isolated database |

---

## Skills by situation

One skill documents each part of the framework: `stacks-models`, `stacks-orm`,
`stacks-router`, `stacks-actions`, `stacks-auth`, `stacks-queue`, `stacks-stx`,
`stacks-email`, `stacks-payments`, `stacks-deploy`, and so on. Read it before
non-trivial work in that area. The rest shape how the work happens:

| Situation | Skill |
|---|---|
| Not sure which skill fits | `stacks-flow` |
| Structure a new app | `stacks-new-app` |
| Build a feature end to end, test first | `stacks-new-feature`, `stacks-tdd` |
| Something is broken, flaky or slow | `stacks-investigate` |
| The bug is in a dependency | `stacks-upstream` |
| Design or improve a page | `stacks-design-taste`, `stacks-redesign` |
| Check it in a real browser | `stacks-browse` |
| Review a diff | `stacks-review` |
| Question, plan or scope an idea | `stacks-grilling`, `stacks-plan-review`, `stacks-codebase-design` |
| Settle names and record decisions | `stacks-domain-modeling` |
| Turn a decision into a spec and tickets, then build them | `stacks-to-spec`, `stacks-to-tickets`, `stacks-implement-spec` |
| A step only a person can take | `stacks-wizard` |
| Rewrite or audit prose | `stacks-humanizer`, `stacks-unslop` |
| Marketing: copy, SEO, ads, launches | `stacks-marketing` |
| Write a skill or any document an agent reads | `stacks-writing-for-agents` |

A project skill in `app/Skills/<name>/SKILL.md` shadows a bundled one of the same
name after `buddy setup:ai`.

---

## Before finishing

- `./buddy lint` (fix with `./buddy lint:fix <paths>`)
- `./buddy typecheck`
- `./buddy test`, or one file with `bun test ./tests/feature/orders.test.ts` (keep the `./`)
- UI work: every box in `stacks-design-taste/references/preflight.md`
