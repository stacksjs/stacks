# Isolated Processes, Disposable Databases, and DynamoDB Testing

Deep reference for `stacks-testing`. Load when running tests in isolated child processes, provisioning disposable SQLite/Postgres databases, applying atomic test schemas, or testing DynamoDB tables.

## Table of Contents

- [Isolated processes (`runIsolated`)](#isolated-processes-runisolated)
- [Disposable databases (`withDisposableDatabase`)](#disposable-databases-withdisposabledatabase)
- [Atomic test schemas (`applyTestSchema`)](#atomic-test-schemas-applytestschema)
- [DynamoDB table testing](#dynamodb-table-testing)

## Isolated processes (`runIsolated`)

`bun test` runs every file in one shared process, so `mock.module()`, `globalThis`, env mutations, and booted framework singletons leak across files. Use `runIsolated()` from `@stacksjs/testing` (root export, zero framework boot cost) whenever a test needs a fresh process, a non-UTC `TZ`, or a different database driver:

```ts
import { assertIsolatedOk, disposablePostgresUrl, runIsolated, test, withDisposableDatabase } from '@stacksjs/testing'

for (const dialect of ['sqlite', 'postgres'] as const) {
  test.skipIf(dialect === 'postgres' && !disposablePostgresUrl())(`${dialect} checkout flow`, async () => {
    await withDisposableDatabase(dialect, async (database) => {
      const result = await runIsolated('tests/fixtures/checkout-flow.ts', {
        env: { APP_ENV: 'test', ...database.env },
        timeoutMs: 45_000,
        envFile: false,      // --no-env-file
        preload: [],         // replace bunfig preloads (none); or bunfig: 'tests/isolated/bunfig.toml'
      })
      assertIsolatedOk(result, 'checkout flow OK') // throws with stdout + stderr on failure
    })
  }, 50_000)
}
```

- **Return value:** `{ code, signal, stdout, stderr, timedOut, durationMs, command }`.
- **`mode: 'auto'`:** runs `*.test.*` / `*.spec.*` via `bun test`, anything else as a plain script.
- **`env`:** setting a key to `undefined` removes it from the child environment. Pass `database.env` last so it overrides inherited `DB_*` / `PG_*` / `POSTGRES_URL` / `DATABASE_URL`.
- **Process-group cleanup:** automatically reaps the child and its descendants on exit or timeout (POSIX process group SIGTERM -> SIGKILL after 2s; Windows Job Object).
- **`bunfig` vs `preload`:** mutually exclusive (throws TypeError). Relative `preload` paths inside a `bunfig.toml` resolve against child `cwd`, not the bunfig's directory.

## Disposable databases (`withDisposableDatabase`)

- **`withDisposableDatabase(dialect, fn, { url?, prefix? })`:**
  - `sqlite`: creates a file in a fresh temp directory and deletes the directory on exit.
  - `postgres`: runs `CREATE DATABASE` against `url` or `STACKS_TEST_POSTGRES_URL` (accepts only `localhost`, `127.0.0.1`, `::1`) and `DROP DATABASE ... WITH (FORCE)` in `finally` (test errors win over cleanup errors).
- **Direct `Bun.SQL` connections:** pass `new SQL(database.sqlOptions!)` rather than a raw URL string because Bun can let an inherited `PGDATABASE` env var override a URL's database name.
- **`createDisposableDatabase(...)`:** returns the handle with `.drop()` and `Symbol.asyncDispose` (`await using`) for setups spanning `beforeAll`/`afterAll`.

## Atomic test schemas (`applyTestSchema`)

- Import from `@stacksjs/testing/schema` inside standalone fixture scripts (the root barrel registers Bun test-runner hooks and is for `bun test` files).
- Applies trusted, transaction-compatible DDL statements atomically (one protocol batch on Postgres, one transaction on SQLite); any failure rolls back the entire batch.
- Use after configuring the disposable database; it does not order model dependencies or replace production migrations.

## DynamoDB table testing

Point `AWS_ENDPOINT_URL` at a running DynamoDB Local or real region (the framework does not auto-launch DynamoDB Local).

```typescript
import { createStacksTable, deleteStacksTable } from '@stacksjs/testing/dynamodb'

await createStacksTable()
// ...
await deleteStacksTable()
```

Table-level only (`createTable` / `deleteTable` / `describeTable`); there are no `assertDynamoHas` item-assertion helpers.
