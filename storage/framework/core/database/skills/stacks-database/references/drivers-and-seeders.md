# Database Drivers, Seeders, Locks, and Temporal Values

Deep reference for `stacks-database`. Load when working with Turso/libSQL, DynamoDB, Postgres UTC timestamps, model factories/application seeders, `lockRows`, `claimRowLease`, validator SQL type guards, or driver conformance limits.

## Table of Contents

- [Model factories and application seeders](#model-factories-and-application-seeders)
- [Turso / libSQL (`DB_CONNECTION=turso`)](#turso--libsql-db_connectionturso)
- [Driver conformance and topology](#driver-conformance-and-topology)
- [SQL fragments and temporal values](#sql-fragments-and-temporal-values)
- [Group row locks and external row leases](#group-row-locks-and-external-row-leases)
- [DynamoDB support and validator type guards](#dynamodb-support-and-validator-type-guards)

## Model factories and application seeders

Models opt into factory seeding via `traits.useSeeder`. Attribute factories receive `(faker, attributes)` (earlier-declared attributes on the same record); column names convert to `snake_case`, and password fields hash via bcrypt.

- Exports from `@stacksjs/database`: `seed(options?)` -> `SeedSummary`, `seedModel$(name, options?)`, `freshSeed`, `listSeedableModels`, `makeModelRecords`.
- When `app/Models/` defines models, seeding uses app models (override wins even if the app model opts out); pass `includeDefaults: true` to merge framework defaults.
- Options: `only`, `except`, `defaultCount`, `fresh`, `append`, `allowProtected`, `attachAccounts`, `includeDefaults`. Non-empty tables are skipped unless `append: true`; protected auth/OAuth tables have separate guards. Inspect `buddy seed --help` before bypassing guards.
- Application seeders default-export a class extending `Seeder`:

```ts
import { Seeder } from '@stacksjs/database'

export default class WorkspaceSeeder extends Seeder {
  static override order = 10
  static override tags = ['deploy']

  async run(): Promise<void> {
    // Find existing records before creating missing state.
  }
}
```

`runApplicationSeeders` runs by ascending `order`, then relative path. Model dependencies determine parent-first creation and reverse-dependency `fresh` truncation.

## Turso / libSQL (`DB_CONNECTION=turso`)

SQLite SQL over Hrana-over-HTTP (`TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`).

- Shares the SQLite dialect (`getDatabaseDialect() === 'sqlite'`), SQLite migration corpus, and `model-snapshot.sqlite.json` (switching between `sqlite` and `turso` needs no regeneration).
- Check `isLibsqlDriver(driver)` before touching any local file path (there is no local SQLite file). Migration locks use `stacks_migration_lock`.
- libSQL rejects SQLite's double-quoted string fallback, so missing columns error immediately instead of storing literals.
- Inside `transaction()`, write through `tx` (AsyncLocalStorage model joining is not measured on libSQL).

## Driver conformance and topology

Inspect `storage/framework/core/config/src/capabilities.ts` before committing to a driver:

- **Supported:** SQLite, MySQL, PostgreSQL (MySQL/Postgres require dialect-generated migrations; do not run the SQLite corpus on them).
- **Experimental:** SingleStore, Vitess, Turso (explicit topology limits; Turso has no embedded replicas or native file backups, and scheduler locks remain per-host).
- **Separate entity API:** DynamoDB (`@stacksjs/database` Dynamo helpers, not the SQL/ORM default).

## SQL fragments and temporal values

- Parameterized `sql` fragments compile through the query builder; never feed `.sql`/`.parameters` with `?` placeholders directly to PostgreSQL `unsafe()`. `whereRaw` does not accept bound fragments on that path.
- Use `sqlDateTime` / `parseSqlDateTime` for canonical timestamps and `parseSqlDate(value)` for `DATE` columns (`YYYY-MM-DD` safe across UTC and local-midnight driver `Date`s; `toISOString().slice(0, 10)` shifts dates east of UTC).
- **Postgres sessions run in UTC (`TimeZone=UTC`):** zone-less `sqlDateTime` values represent the same instant in `timestamp` and `timestamptz` on any server. `buddy migrate` reports framework `timestamptz` columns and converts them only with `STACKS_CONVERT_AWARE_TIMESTAMPS=1` (and optional `STACKS_AWARE_TIMESTAMPS_WRITTEN_IN=<IANA zone>` for pre-0.75.756 non-UTC rows).
- **Postgres zero-downtime migrations:** run with `pool.preparedStatements: false` so DDL changes do not invalidate cached prepared statements on a running API.

## Group row locks and external row leases

- **`lockRows(tx, table, ids, { key?, scope? })`** (`@stacksjs/database/runtime`): acquires unique numeric primary keys in deterministic sorted order to prevent deadlocks during transfers/merges/stock reservations, returning a map keyed by canonical numeric string.
- **`claimRowLease(table, ownerScope, { token, heartbeat }, ttlMs)`** (`@stacksjs/database/runtime`): atomically claims nullable token/heartbeat columns for external I/O. Returns `null` when busy or a lease with `renew()`, `release()`, `assertOwned()`, and `commit(work)`. Keep network I/O outside `commit()`.

## DynamoDB support and validator type guards

- **DynamoDB (`drivers/dynamodb.ts`):** `createDynamo(config)`, `dynamo`, `EntityQueryBuilder`, `generateKeyPattern`, `parseKeyPattern`, `buildKey`, `marshall`, `unmarshall`.
- **Validator SQL guards (`validators.ts`):** `checkValidator(validator, driver)` maps validator types (`isStringValidator`, `isNumberValidator`, `enumValidator`, `isBooleanValidator`, `isDateValidator`, `isFloatValidator`, `isDatetimeValidator`, `isTimestampValidator`, `isDecimalValidator`, `isIntegerValidator`, `isBigintValidator`, `isJsonValidator`, etc.) to dialect SQL types.
- **Compatibility type aliases (`types.ts`):** `Generated<T>`, `GeneratedAlways<T>`, `Insertable<T>`, `Selectable<T>`, `Updateable<T>`, `RawBuilder<T>`, `Sql`.
- **Re-exports from `bun-query-builder`:** `createQueryBuilder`, `setConfig`, `QueryBuilder`, `QueryBuilderConfig`, `Seeder`, `SupportedDialect`.
