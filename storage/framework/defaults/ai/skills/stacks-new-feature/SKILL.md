---
name: stacks-new-feature
description: Use when building an end-to-end Stacks feature - vertical slice from model, migration, action, route, to test.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
argument-hint: "[feature name or spec]"
---

# Adding a New Feature to Stacks

Build features as vertical **tracer bullets** rather than horizontal layers.

## Slice First

Before writing code, break the feature into vertical slices:
- Each slice cuts end to end: `Model -> Migration -> Action -> Route -> Test -> Lint`.
- Each slice is demoable/verifiable on its own and fits in one fresh context window. Put prefactoring first.
- Name every slice's **blocking edges** (the unblocked set is the **frontier**). Present a numbered list (title, end-to-end outcome, blockers) and iterate until approved.
- Track slices in the project tracker (dependency order) or `.scratch/<feature>/issues/<NN>-<slug>.md` without fragile file paths or code snippets.

### Exception: wide refactors (expand and contract)
For mechanical changes with wide blast radius (renaming a column, retyping a shared symbol, changing a `storage/framework/core/` export):
1. **Expand:** add the new form beside the old so nothing breaks.
2. **Migrate:** move callers in package/directory batches blocked by Expand (CI stays green batch to batch).
3. **Contract:** delete the old form once no callers remain (blocked by all Migrate batches). If batches cannot pass alone, integrate them on a shared branch blocked by a final verify slice.

Credit: tracer-bullet and expand-contract framing adapted from Matt Pocock's `to-tickets` skill (MIT), <https://github.com/mattpocock/skills>.

## Per-Slice Loop

1. **Model (`app/Models/`):** define schema/traits/relations with `defineModel()` (or `extendModel()` for built-ins); no ORM class generation needed.
2. **Migration:** `buddy generate:migrations` -> review SQL -> `buddy migrate` (and `buddy seed` for factories). Commit model, migration, and snapshot together.
3. **Test first (`stacks-tdd`):** write the red feature test under `tests/feature/`.
4. **Action, Validators & Route:** use `useApi` CRUD (with an owner declaration for write routes) or add `app/Actions/` + `routes/api.ts` (use `createTypedRouter()` + `createTypedClient<AppRoutes>()` when a TS client calls it). Extract reusable or DB-backed request checks into `app/Validators/<Name>.ts` (`./buddy make:validator <Name>`, aliases in `app/Validators.ts`, built-ins `Unique`/`Exists`/`UniqueEmail`) and reference them by name in `Action.validations`.
5. **Verify:** `./buddy lint:fix <changed-paths>`, `./buddy typecheck`, `./buddy test`.

## When to Read References

- Open [references/vertical-slice-walkthrough.md](references/vertical-slice-walkthrough.md) for complete copy-ready code examples across all steps (`defineModel`, `CreateArticle`, `createTypedRouter`, `app/Events.ts`, `app/Mail/`, `app/Jobs/`, and `tests/feature/`).

## Gotchas

- App models belong in `app/Models/` (never edit `storage/framework/defaults/` in an app).
- `useApi` generates both API routes and dashboard views; generated write routes fail closed (`security.api.rowScoping: 'deny'`) without an owner declaration.
- `observe: true` emits `<model>:created`, `<model>:updated`, `<model>:deleted`.
- Scope auto-fix to changed files (`./buddy lint:fix <paths>`), and use conventional commits (`feat: add article management`).

## Downstream

> **Slice green?** Run `/stacks-review` before merging it, then take the next slice off the frontier. `/stacks-tdd` owns the red-green loop inside each slice, and `/stacks-plan-review` is where to return if slices stop making sense.
