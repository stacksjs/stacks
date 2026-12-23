---
name: stacks-database
description: Use for DB connections, sync/typed SQL, seeding, SQLite/Turso/MySQL/Postgres/DynamoDB. Covers @stacksjs/database.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript, SQLite >= 3.47.2
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Database

`@stacksjs/database` provides the lazy `db` query facade, `Database` connection manager, cross-dialect SQL helpers, seeders, and migration runner on top of `bun-query-builder`.

## Disclosed References

Load only when your task touches that area:

- [Drivers, Seeders, Locks, and Temporal Values](references/drivers-and-seeders.md) - model factories & `Seeder` classes, Turso/libSQL, driver conformance, `sqlDateTime`/`parseSqlDate`, Postgres UTC & `preparedStatements: false`, `lockRow`/`lockRows`, `sqliteWriteOptions`, `claimRowLease`, `Outbox`, `resolvedDatabaseConfig`, DynamoDB, and validator type guards.
- [Audit hash chains](AUDIT-CHAINS.md) - hash-chained audit tables (append, verify, export, prune).
- [TLS to the database server](TLS.md) - `DB_SSL` and compliance TLS policy.
- [Database backups](BACKUPS.md) - `buddy db:backup`, encryption, offsite copies, and restore tests.

## Key Paths

- Core package: `storage/framework/core/database/src/` (narrow query/transaction entry: `@stacksjs/database/runtime`)
- Configs: `config/database.ts`, `config/query-builder.ts`
- Migrations: `database/migrations/` (274 migration files, `.sql` format)
- ORM implementation: `storage/framework/core/orm/` and `storage/framework/orm/`

## Global `db` Instance and Sync Execution Contract

`db` initializes lazily on first use. **`db` queries and `transaction()` return values directly (not promises) on SQLite, MySQL, and Postgres:**

```typescript
import { db } from '@stacksjs/database'

const users = db.selectFrom('users').where('active', '=', true).get()
const newest = db.selectFrom('users').orderBy('created_at', 'desc').first()
const changed = db.updateTable('users').set({ active: false }).where('id', '=', 7).execute()

const orderId = db.transaction((tx) => {
  const order = tx.insertInto('orders').values({ customer_id: 7 }).returning('id').first()
  tx.insertInto('order_lines').values({ order_id: order.id, sku: 'A-1' }).execute()
  return order.id
}) // committed by this line; throws roll back synchronously
```

- `await` on a returned value is harmless (`await value === value`).
- **Errors throw synchronously where called:** use `try`/`catch` (never `.catch()`, which throws `catch is not a function`). In tests use `expect(() => ...).toThrow()`.
- `db.unsafe(sql, params)` and `db.file(path)` stay unexecuted until `.execute()` or `await`.
- An `async` transaction callback returns a Promise; write synchronous callbacks whenever everything inside is a DB call. Inside `db.transaction()`, both `tx.*` and `db.*` / `Model.*` join the active transaction via `AsyncLocalStorage` (SQLite/Postgres/MySQL).
- **Primary reads:** use `db.primary.selectFrom(...)` for reads that cannot tolerate replica lag (such as auth/session revocation checks).
- **Transaction callbacks:** call `assertActiveTransaction()` from `@stacksjs/database/runtime` before registering non-SQL post-commit work (`isInTransaction()` alone does not validate ownership/savepoints).
- Set `models: { execution: 'async' }` in `config/query-builder.ts` only if you explicitly want promises everywhere.

## `Database` Class and Factories

- `new Database(options)`: `.driver`, `.connection`, `.isInitialized`, `.query`, `.initialize()`, `.switchDriver(driver, conn)`, `.close()`.
- Factories: `Database.fromConfig(config, env?)`, `Database.fromEnv()`, `createDatabase`, `createSqliteDatabase`, `createTursoDatabase`, `createPostgresDatabase`, `createMysqlDatabase`.
- Driver helpers: `detectDriver()`, `validateDriverConfig(driver, cfg)`, `getConfigFromEnv(driver)`, `getConnectionString(driver, cfg)`, `getConnectionDefaults(driver, env?)`.

## SQL Template Tag and Dialect Helpers

```typescript
import { sql, sqlHelpers } from '@stacksjs/database'

const q = sql`SELECT * FROM users WHERE id = ${userId}` // { sql: '... ?', parameters: [userId] }
sql.raw('NOW()')          // trusted raw SQL only
sql.ref('users.name')     // identifier reference

const h = sqlHelpers('sqlite') // isPostgres, isMysql, isSqlite, now, boolTrue, boolFalse, autoIncrement, primaryKey, param(1), params(...)
```

## Configuration (`config/database.ts` & `config/query-builder.ts`)

- `config/database.ts`: `default` (`env.DB_CONNECTION || 'sqlite'`), `connections` (`sqlite`, `turso`, `mysql`, `singlestore`, `vitess`, `postgres`, `dynamodb`), `migrations`, `migrationLocks`, and `queryLogging` (`enabled` off in prod by default, `captureBindings` redacts credentials, `sensitiveColumns`, `slowThreshold`, `logHousekeeping`).
- `config/query-builder.ts`: `dialect`, `timestamps`, `pagination`, `relations`, `transactionDefaults` (2 retries, `read committed`, exponential backoff + jitter), `softDeletes: { enabled: false }` (keep raw QB soft-delete filter disabled so raw `db.selectFrom()` does not break tables without `deleted_at`; model queries apply `useSoftDeletes` themselves).

## CLI Commands

- `buddy generate:migrations` / `buddy migrate` / `buddy migrate:fresh --seed` / `buddy seed`
- `buddy db:backup` / `db:backups` / `db:restore` / `db:restore-test` / `db:backup-key`

## Gotchas

- **Sync throws, never `.catch()`:** calling `.catch()` on a synchronous `db.*` or `Model.*` return throws `TypeError: catch is not a function`; wrap in `try`/`catch`.
- **Default `.env` vs shipped config:** shipped `config/database.ts` defaults to `sqlite`, while some scaffolded `.env` templates point `DB_CONNECTION=postgres`; set `DB_CONNECTION=sqlite` + `DB_DATABASE_PATH=database/stacks.sqlite` for zero-server local dev.
- **Read, then write needs a lock:** call `lockRow(tx, ...)` before deciding on a row another request can change (stock, balances, one-time codes); see the reference.
- **SQLite WAL/SHM sidecars:** when copying or replacing a `.sqlite` file, always remove its `-wal` and `-shm` sidecar files too or SQLite replays stale state over your copy.
- **Never point tests at your dev SQLite file:** dev DBs often hold real local data; `bootTestEnvironment()` isolates tests to a temp SQLite file (see `stacks-testing`).
- **`resetDatabase()` drops ALL tables** (including auth/jobs); `freshSeed()` truncates via `deleteFrom()`. Dev only.
- **Model-driven schema:** edit `app/Models/` and run `buddy generate:migrations`; see `stacks-migrations` before running `migrate:regenerate` or `migrate:align`.
