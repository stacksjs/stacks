---
name: stacks-lint
description: Use when linting or formatting a Stacks project - always use Pickier via ./buddy lint or bunx --bun pickier, never ESLint directly.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
argument-hint: "[paths or --fix]"
---

# Stacks Linting

Use `./buddy lint`, `./buddy lint:fix` and `./buddy format`. The code-style
commands call Pickier's SDK directly. Pickier is the linter and formatter;
it does not wrap ESLint. ESLint-style disable comments are compatibility syntax.

## Commands

- `./buddy lint`: report errors and warnings; errors fail the command. In a terminal it
  draws each finding. Piped, it prints each error on one line first, then up to 40
  warnings, or counts by rule beyond that, so there is no need for `tail` or `grep`.
  `--verbose` brings the drawings back.
- `./buddy lint --max-warnings 0`: require zero errors and warnings.
- `./buddy lint:fix --max-warnings 0`: fix supported findings and enforce the warning budget.
- `./buddy format`: write formatting; `./buddy format --check` checks without writing.
- `./buddy lint --stx`: run the stx conformance checks configured under `stx` in `config/code-style.ts`.

All four take paths and lint only what you name: `./buddy lint:fix app/Jobs/Foo.ts`
fixes that file, `./buddy lint app/Jobs docs` covers those two directories, and
naming none covers the project. Scope `lint:fix` this way whenever you are
fixing something specific, because its project-wide run also applies rules you
are not working on (class ordering across `resources/`, markdown in `docs/`),
and those land in your diff. A path that matches nothing is an error rather
than a silent fallback to the project, so a typo cannot widen the run.
`--stx` grades the project against the config baselines and refuses paths.

For direct CLI use, run `bunx --bun pickier .`, adding `--fix` for supported
fixes. Re-run without `--fix` to confirm remaining findings. Only apply fixes
that preserve the source behavior; investigate false positives at Pickier's source.

## Configuration and discovery

Pickier discovers its own configuration (`pickier.config.ts`, `.config/pickier.ts`,
and other supported names). `config/code-style.ts` is the framework's policy;
applications may supply their own Pickier config. An explicit CLI `--config`
selects that file. Keep the command and CI on the same policy.

Buddy discovers tracked files plus untracked files allowed by `.gitignore`.
Its extension and path predicate lives in `@stacksjs/actions/lint/files`;
Code-style discovery includes ts, js, stx, json, md, yaml, yml and sql, including
ts-css checks in tracked and newly created STX templates,
`pickier/no-handrolled-migrations` (enabled by default so all database schemas
live in `./app/models`), `pickier/no-inline-route-handlers` (disallowing
multi-line inline closures in `routes/` and auto-extracting them into
`app/Actions/*Action.ts` on `--fix`), `pickier/stacks-route-hygiene` (flagging
redundant `request: any`, manual `new URL(request.url)`, raw SQL, and manual
JSON responses), and `style/padding-line-between-statements` (logical blank-line
spacing around blocks and early-exit guards). Use Pickier directly to include shell sources. Generated framework
assets belong to the upstream framework's checks, not application edits.

## Conventions

Use two spaces, single quotes and no optional semicolons. Use ts-css classes
and stx signals/directives in templates. Fix real findings in source, rather than
turning off rules to obtain a clean report. For intentional unused variables,
prefer a targeted `// eslint-disable-next-line` over an underscore prefix.

```ts
// config/code-style.ts (consolidated from legacy config/lint.ts)
export default {
  pluginRules: { 'markdown/no-bare-urls': 'off' },
  stx: { /* STX conformance thresholds for ./buddy lint --stx */ },
}
```

## Gotchas

- **CI runs `./buddy lint`, where only errors fail.** Projects carry many formatting warnings, so do not chase a zero total. Keep the files you changed clean: `./buddy lint --max-warnings 0 <changed-files>`, which includes ts-css class order in `.stx` files.
- **`/* ... */` block comments inside function bodies:** some Pickier versions falsely flag function parameters as `no-unused-vars` after a `/* */` block comment inside the body; use `//` comments inside functions and reserve `/* */` for docblocks.
- `config/code-style.ts` replaced `config/lint.ts`. Even `--minimal` apps keep `config/code-style.ts` so `./buddy lint` passes out of the box.
- Running `./buddy lint:fix` with no path arguments reformats unrelated `resources/` and `docs/` files; pass explicit paths when fixing a scoped diff.
- `--stx` grades the whole project against `config/code-style.ts` baselines and refuses explicit file paths.
- Never install or invoke ESLint or Prettier directly; Pickier owns both linting and formatting.

## Source

- Actions: `storage/framework/core/actions/src/lint/lint.ts`
- CLI: `storage/framework/core/buddy/src/commands/lint.ts`
- Discovery: `storage/framework/core/actions/src/lint/files.ts`
- Formatter/linter: the first-party Pickier repository
