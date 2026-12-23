---
name: stacks-testing
description: Use for tests - disposable SQLite/Postgres DBs, isolated runs, CDP browser audits, feature tests. Covers @stacksjs/testing.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Testing

Stacks uses Bun's native test runner with `@stacksjs/testing` utilities. Pair with `stacks-tdd` for test discipline (red-green loop, seam selection, anti-patterns).

## Disclosed References

Load only when your task touches that area:

- [Browser Testing and Page Audits](references/browser-testing.md) - `@stacksjs/testing/browser` CDP driver (`launch`, `navigate`, `click`, `settle`, `auditPage`, `cdp.intercept`), shared Chrome contexts, macOS Chrome clone, and `buddy test:page-audit --lighthouse`.
- [Isolated Processes, Disposable Databases, and DynamoDB](references/isolated-and-databases.md) - `runIsolated`, `withDisposableDatabase`, `createDisposableDatabase`, `applyTestSchema`, and DynamoDB table helpers.

## Key Paths

- Core source & tests: `storage/framework/core/testing/{src,tests}/`
- App tests & preload: `tests/{unit,feature}/`, `tests/setup.ts` (`[test] preload = ["./tests/setup.ts"]` in `bunfig.toml`)

## Test Setup and Database Reset

```typescript
// tests/setup.ts
import { bootTestEnvironment } from '@stacksjs/testing'

// Sets NODE_ENV/APP_ENV='test', provisions a throwaway temp SQLite DB
// (DB_DATABASE_PATH), and injects server auto-imports, listeners, and gates.
await bootTestEnvironment()
```

- `bun test` does not run the framework preloader on its own; `bootTestEnvironment()` is what makes bare `Action`, `route`, `response`, models, and gates exist in tests (`setupTestEnvironment()` only sets env vars).
- For app suites, `bootTestEnvironment()` isolates SQLite into a temp `stacks_test_*.sqlite` file (avoiding overwriting your dev DB). Set `STACKS_TEST_DATABASE=configured` to keep a configured SQLite file, or set `DB_DATABASE_PATH` before `bootTestEnvironment()` runs.
- Database helpers live on `@stacksjs/testing/database` (subpath prevents eager DB loading during preload): `setupDatabase()`, `refreshDatabase()`, `truncateSqlite()`, `truncateMysql()`, `truncatePostgres()`, `assertDatabaseHas`, `assertDatabaseMissing`, `assertDatabaseCount`, `assertSoftDeleted`, `assertNotSoftDeleted`, `factory`, `useTransaction`, `useTransactionalTests`.
- On Postgres, `refreshDatabase()` refuses any DB whose name does not include `test` or `testing` as a word (`app_test`, not `app_latest`).

## Writing Tests (Models, HTTP, Queues, Fakes, CLI)

```typescript
import { describe, expect, test, beforeAll, afterAll } from 'bun:test'
import { http, actingAs } from '@stacksjs/testing'
import { refreshDatabase } from '@stacksjs/testing/database'

describe('Posts', () => {
  beforeAll(async () => { await refreshDatabase() })
  afterAll(async () => { await refreshDatabase() })

  test('creates a post as an authenticated user', async () => {
    const user = await User.create({ name: 'Ada', email: 'ada@test.com' })
    const res = await http.post('/api/posts', { body: { title: 'Hello' }, actingAs: user })
    res.assertStatus(201)
    await res.assertJson({ title: 'Hello' })
  })

  test('default model calls throw synchronously', () => {
    expect(() => User.create({ email: 'ada@test.com' })).toThrow()
  })
})
```

- **`http` vs `featureTest()`:** `http` wraps payloads in `{ body, formData, query, headers, actingAs }`; `featureTest()` verb helpers accept a bare body. Both call the real in-process router pipeline.
- **`actingAs(user)`:** requires a persisted user with a numeric ID and mints a real token via `Auth.loginUsingId` (an explicit `Authorization` header wins over `actingAs`).
- **Events & Mail fakes (root export):** `eventFake` / `getDispatchedEvents` / `hasDispatchedEvent` / `restoreEvents`, `mailFake` / `sentEmails` / `lastEmail` / `emailsTo` / `restoreMail` (both auto-restore after each test).
- **Queue fake (`@stacksjs/queue`):** `const q = fake(); ... q.assertDispatched('JobName'); restore()`.
- **Time control:** `freezeTime`, `travelTo`, `useRealTime` (register `afterEach(useRealTime)`; standalone scripts use `@stacksjs/testing/time` and restore in `finally`).
- **CLI runner:** `await command(['list']).withCwd(dir).withEnv(env).withInput(stdin).withTimeout(10_000)` returns `{ exitCode, stdout, stderr, timedOut }`.

## CLI Commands

```bash
buddy test                                         # app test suite
buddy test --unit                                  # unit tests only
buddy test --feature                               # feature tests only
buddy test tests/unit/auth.test.ts                 # single file
buddy test storage/framework/core/scheduler/tests  # core package directory
bun run test:types                                 # type tests
bun run test:coverage                              # coverage report
buddy test:page-audit --url /,/dashboard --base http://localhost:3000
```

## Gotchas

- **Use `./buddy test` or `./`-prefixed paths with `bun test`:** `bun test <arg>` is a **substring filter**, not a directory scope. Bare `bun test tests/` sweeps vendored `pantry/` tests, and bare `bun test storage/...` misses `[test] root = "tests"` and runs 0 tests while exiting cleanly. Always check the `Ran N tests across M files` line.
- **`mock.module()` is process-global and never rolled back in Bun:** wholesale mocks drop sibling exports and crash unrelated later files (such as `log.error is not a function` or `Auth.user is not a function`). Always spread the real module before mocking (`const real = { ...await import('x') }`), spread inside the mock (`{ ...real, fn: fake }`), and restore `real` in `afterAll` - or use `runIsolated()`.
- **Clean up `globalThis` and module caches in `afterAll`:** tests share one process; a leaked `globalThis.window` or `requestAnimationFrame` breaks later suites. Also read raw console output for `# Unhandled error between tests` (module-scope throws can show 0 failures in JUnit).
- **`bun test` forces `TZ=UTC`:** timezone bugs never reproduce inside the main runner; test non-UTC timezones via `runIsolated(fixture, { env: { TZ: 'America/Los_Angeles' } })`.
- **Two disjoint suites in the framework repo:** `bun run test` (`./buddy test`) runs root `tests/` (including source-contract tests over `storage/framework/defaults/`), while `bun test ./storage/framework/core/<pkg>/tests` runs a core package suite. Run both when touching defaults or shared helpers.
- **Avoid OOM (`SIGKILL` / exit 137) on constrained hosts:** if a whole core package suite is killed under memory pressure, run test files individually instead of retrying the whole directory in parallel.
- **`storage/framework/core/defaults/` is gitignored:** the tracked source is `storage/framework/defaults/`.
- **Default ORM writes/queries are synchronous:** use `expect(() => ...).toThrow()`, not `await expect(...).rejects`, unless the model has async hooks/soft-deletes/audit traits.

## Downstream

> Deciding what to test or which seam to pick? `/stacks-tdd`. Reviewing coverage? `/stacks-review`.
