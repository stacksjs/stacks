---
name: stacks-orm
description: Use for querying/writing models, transactions, relations, ModelRow types across 119 built-in models.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks ORM

`defineModel` produces an immediately usable query surface over `bun-query-builder`. Model-driven migrations manage schema; there are no generated per-model ORM classes. The framework declares 119 models on disk, gated by feature configuration at runtime.

## Typed Models & Synchronous Execution

```ts
import WorkItem from '../app/Models/WorkItem'
import type { ModelCreateData, ModelRow } from '@stacksjs/orm'

type WorkItemRow = ModelRow<typeof WorkItem>
type NewWorkItem = ModelCreateData<typeof WorkItem>

const item = WorkItem.find(id)                                   // row | undefined
const must = WorkItem.findOrFail(id)                             // throws ModelNotFoundError
const open = WorkItem.where('done', false).orderBy('id', 'desc').get()
const total = WorkItem.count()
```

- **Reads return values in place** on SQLite, MySQL, and Postgres (`await` on a value is harmless). Failures throw synchronously: use `try`/`catch` (and `expect(() => ...).toThrow()`), never `.catch()`.
- **Writes return values in place** unless the model declares `useSoftDeletes`/`softDeletable`, `useAudit`, `useActivityLog`, or an `async` `set:`/`hooks:` member - those writes return promises (`modelWritesWait(def)` / `ModelWritesWait<typeof Model>`). Keep `set:` hooks synchronous (e.g. `makeHashSync`) unless async is deliberate; when in doubt, `await` the write.
- **Transactions:** `transaction(async (tx) => ...)` binds `Model` calls inside the callback to the active transaction via AsyncLocalStorage on SQLite, PostgreSQL, and MySQL (`#3269`). Use `tx` for raw query-builder writes and experimental Turso/libSQL.
- **Scripts:** call `await modelWorkSettled()` before `process.exit(0)` so background `useSearch`/`broadcastOn`/async after-listeners flush cleanly.

## Core Surfaces

- **Schema & overrides:** read `stacks-models` for `defineModel`, `extendModel`, traits, ownership, and relations.
- **Pivots:** `belongsToMany` relations expose `attach`, `detach`, `sync`, `syncWithoutDetaching`, `toggle`, and `instance.pivot('relationName')` when eager-loaded.
- **Escape hatches:** `forceCreate`, `forceUpdate`, `forceFill` bypass mass-assignment only (not validation/encryption); `withoutValidation` and `withoutEvents` are explicit scoped helpers.
- **Locking & link tokens:** `withLockedRow(table, scope, cb, { tx? })` and `rowToken({ table, scope, column, action, tx? })` (throws `RowTokenNotFoundError` 404).

## When to Read References

- Open [references/querying-and-relations.md](references/querying-and-relations.md) for execution transport (`config/query-builder.ts` `models.execution` / `models.transport`), observer/hook timing tables, pivot options, savepoints, pagination vs `useSearch`, `withLockedRow`/`rowToken` contracts, and source/test paths.

## Gotchas

- `app/Models/` shadows framework defaults by file name; use `extendModel` for additive overrides so future framework fixes keep flowing.
- Raw `db.selectFrom(...)` queries bypass model casts, encryption, hidden fields, and lifecycle hooks; prefer the model API unless intentionally dropping to SQL.
- Import `db` from `@stacksjs/database/runtime` in request handlers instead of `@stacksjs/database` (the root pulls in migration tooling).
- Do not invent `UserRequest` or a runtime `UserModel` global; prefer `ModelRow<typeof User>` and `ModelCreateData<typeof User>`.
- `withLockedRow` rejects empty or non-unique scopes and operates at the query-builder seam (no model casts/hooks); pass `{ tx }` to join an enclosing transaction.
- `paginate(perPage, page)` takes page size first (reverse of upstream `bun-query-builder`); see `stacks-pagination`.
