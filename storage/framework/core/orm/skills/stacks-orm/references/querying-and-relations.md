# ORM Querying, Writes, Relations, Transactions, and Locking Reference

## Contents
- [Synchronous reads and execution transport](#synchronous-reads-and-execution-transport)
- [Writes, observers, hooks, and `modelWorkSettled()`](#writes-observers-hooks-and-modelworksettled)
- [Write semantics and mass assignment](#write-semantics-and-mass-assignment)
- [Relationships, pivots, and traits](#relationships-pivots-and-traits)
- [Transactions and savepoints](#transactions-and-savepoints)
- [Pagination, search, and runtime boundaries](#pagination-search-and-runtime-boundaries)
- [Locked rows (`withLockedRow`) and stored credentials (`rowToken`)](#locked-rows-withlockedrow-and-stored-credentials-rowtoken)
- [Source and retained evidence](#source-and-retained-evidence)

## Synchronous reads and execution transport

Every model read returns its value directly on SQLite, MySQL, and Postgres (`await` on a value is harmless):
- Methods: `find`, `findOrFail`, `findMany`, `first`, `firstOrFail`, `last`, `all`, `get`, `count`, `exists`, `pluck`, `sum`, `avg`, `min`, `max`, `paginate`, `simplePaginate`, `cursorPaginate`, eager `with()`, and encrypted attribute reads.
- Failures throw in place (`try`/`catch`, never `.catch()` or `.then()`; in tests use `expect(() => User.findOrFail(0)).toThrow()`, not `.rejects`).
- Transport: SQLite runs in place; MySQL/Postgres run on Bun's driver (via a worker thread unless running on `stacksjs/bun` where the driver waits on the calling thread; `models: { transport: 'worker' }` keeps the worker). Set `models: { execution: 'async' }` in `config/query-builder.ts` to make MySQL/Postgres calls return promises so the event loop stays free.
- The one model read/write that returns a promise on a sync model: while a transaction with an `async` callback is open in the process, a model call needing a lock it holds returns a promise instead of blocking the thread the commit needs.

## Writes, observers, hooks, and `modelWorkSettled()`

```ts
// Sync write (returns row directly)
const order = Order.create({ total: 1200 })
order.update({ total: 1500 })
Order.delete(order.id)

// Async write (model declares useSoftDeletes, useAudit, useActivityLog, or async setter/hook)
const note = await Note.create({ title: 'Draft' })
```

| Declaration | When it runs |
|---|---|
| `traits.observe` | listeners run in place, in order; row returns after them |
| `traits.useSearch` | index update starts with write and finishes after it |
| `traits.broadcastOn` | broadcast starts with write and finishes after it |
| sync `set: { ... }`, `hooks: { ... }` | in place, as part of the write |

- Before-listeners (`saving`, `creating`, `updating`, `deleting`) cancel by returning `false` or throwing. Keep before-listeners synchronous (an `async` before-listener turns that write into a promise and warns once per event). Async after-listeners run after the row returns.
- Writes are typed as promises (`modelWritesWait(definition)` at runtime, `ModelWritesWait<typeof Model>` in types) whenever the model declares `traits.useSoftDeletes` / `softDeletable`, `traits.useAudit`, `traits.useActivityLog`, or an `async` `set:` / `hooks:` member (`create`, `createMany`, `firstOrCreate`, `updateOrCreate`, `update`, `save`, `delete`, `forceDelete`, and query `.delete()`). Reads never wait.
- Password setters use `makeHashSync` from `@stacksjs/security` (~250ms for bcrypt 12 rounds) so `User.create()` returns a row; if you switch to `async` + `makeHash`, `await` writes and use `saveAsync()` / `updateAsync()` on instances.
- Background post-write work (search index, broadcasts, async after-listeners) logs failures without failing the write. Before `process.exit()` in scripts, flush it with:

```ts
import { modelWorkSettled } from '@stacksjs/orm'

Product.create({ name: 'Widget' })
await modelWorkSettled() // rejects if any background work failed
process.exit(0)
```

## Write semantics and mass assignment

- Ordinary writes enforce mass-assignment rules, declared validation, setters, casts, encryption, and lifecycle hooks. Partial updates validate only supplied fields; quiet writes still validate. `ModelValidationError` carries HTTP 422 + per-field errors.
- Use instance `update`/`delete` or static `update(id, data)` / `delete(id)` for a single row; `firstOrCreate` and `updateOrCreate` for lookup-or-write. Do not confuse static `Model.update(id, data)` with a fluent query builder `.update(...)` terminator.
- `forceCreate`, `forceUpdate`, and `forceFill` bypass mass-assignment guards only (never validation or encryption). Use scoped `withoutValidation` for controlled imports/backfills, and `withoutEvents`/quiet helpers to skip events without disabling rules. See `stacks-models` (`references/model-capabilities.md`).

## Relationships, pivots, and traits

- Declare relationships on the model instead of maintaining foreign keys or pivot schemas by hand.
- `belongsToMany` relations (e.g., `build.sourceReleases()`, `post.tags()`) expose `attach`, `detach`, `sync`, `syncWithoutDetaching`, and `toggle`:
  - `attach` skips existing pairs; `sync` replaces membership; `syncWithoutDetaching` preserves existing links; `detach()` removes all links for the parent.
  - Both `sync` and `syncWithoutDetaching` accept an ID array or a record keyed by related ID with declared `pivot.columns` values (supports defaults, timestamps, uniqueness).
  - When eager-loaded, call `build.pivot('sourceReleases')` to mutate pivots while preserving the loaded collection accessor; pivot changes are transactional and invalidate the loaded collection on the instance.
- Traits expose methods for tags, categories, comments (`commentable`, not guessed plurals), likes, soft deletes, audit/activity, 2FA, billing, and search. Avoid underscore-prefixed internals.
- Soft-deleted model queries are trait-aware (separate from process-wide raw query-builder scoping). CMS category records and commerce `Category` records are distinct domains.

## Transactions and savepoints

```ts
import { transaction } from '@stacksjs/orm'

await transaction(async (tx) => {
  const created = await tx.insertInto('work_items')
    .values({ title: 'Verify the change', user_id: ownerId })
    .returningAll()
    .executeTakeFirst()
  if (!created)
    throw new Error('Work item was not created')
  return created
})
```

- On SQLite, PostgreSQL, and MySQL, `Model` calls inside `transaction()` automatically join the active transaction via AsyncLocalStorage (`#3269`) and observe uncommitted `tx` writes (tested in `core/orm/tests/model-writes-in-transaction.test.ts`). Use `tx` directly for raw query-builder writes and experimental Turso/libSQL.
- `savepoint` provides nested rollback points; `transactional` wraps a function. Options: retries, isolation, read-only mode, `onRollback`, `afterRollback` (verify dialect support in `transaction.ts`).
- Native transaction scope can defer supported queue/lifecycle side effects until commit without rebinding queries; a post-commit effect failure does not roll back committed rows.

## Pagination, search, and runtime boundaries

- ORM pagination returns canonical full, simple, or cursor paginators (never an invented `{ paging }` envelope). HTTP derives page/limit/URLs; jobs/CLI pass them explicitly (`stacks-pagination`, `orm/tests/paginator-request.test.ts`).
- `useSearch` provides search builders and document projection; search pagination differs from DB pagination, related dot paths need loaded relation data, and hidden attributes stay excluded.
- Boundaries:
  - Import `db` from `@stacksjs/database/runtime` in request handlers (root `@stacksjs/database` includes migration tooling).
  - Import `defineModel` and schema helpers explicitly; model globals load lazily on server boot and feature-disabled models are not usable merely because an ambient type exists.
  - Do not invent `UserRequest` or runtime `UserModel` globals.
  - Generated CRUD ownership/policy enforcement is a route contract, not automatic tenant scoping on raw SQL queries; never interpolate unchecked request identifiers or operators.

## Locked rows (`withLockedRow`) and stored credentials (`rowToken`)

- `withLockedRow(table, scope, async (row, tx) => ..., { tx? })` locks and reads a single scoped row on one reserved connection, returning `null` if missing. Use `tx` inside the callback for all related reads/writes, or pass `{ tx }` to join an enclosing transaction. Empty or non-unique scopes are refused. Operates at the query-builder seam (model casts, fillable checks, and hooks are caller-owned).
- `rowToken({ table, scope, column, action, tx?, timestampColumn? })` manages stored share/feed link credentials (`read` returns live token, `enable` preserves it, `rotate` replaces it, `disable` clears it) under a row lock. Missing owners throw `RowTokenNotFoundError` (404). Default timestamp column is `updated_at` (`false` if none). Caller must select identifiers/scope and authorize the owner; this is for stored public-link secrets, not hashed expiring auth tokens.

## Source and retained evidence

- Runtime: `core/orm/src/{define-model,extend-model,model-types,transaction,model-registry,ownership,auto-crud}.ts`, `traits/`, `utils/`.
- Evidence tests: `model-validation`, `mass-assignment`, `force-create-guarded`, `casting`, `belongs-to-many`, `observed-writes`, `model-policy-wiring`, `paginator-request`, and inference type tests.
