# Database Drivers, Seeders, Locks, and Temporal Values

Deep reference for `stacks-database`. Load when working with Turso/libSQL, DynamoDB, Postgres UTC timestamps, model factories/application seeders, `lockRow`/`lockRows`, `claimRowLease`, query logging, the outbox, validator SQL type guards, or driver conformance limits.

## Table of Contents

- [Model factories and application seeders](#model-factories-and-application-seeders)
- [Turso / libSQL (`DB_CONNECTION=turso`)](#turso--libsql-db_connectionturso)
- [Driver conformance and topology](#driver-conformance-and-topology)
- [SQL fragments and temporal values](#sql-fragments-and-temporal-values)
- [Group row locks and external row leases](#group-row-locks-and-external-row-leases)
- [Resolved config, query logging, and the outbox](#resolved-config-query-logging-and-the-outbox)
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

- **`sqlDateTimeInput(value)`** turns what a client may send for a `schema.timestamp()` field (Unix seconds, a `Date`, or a date string) into what a datetime column stores. Written as is, seconds land as an integer and Postgres refuses them.

## Group row locks and external row leases

Read, decide, write is a race unless the row is locked first. All of these come from `@stacksjs/database/runtime`:

```ts
import { db } from '@stacksjs/database'
import { lockRow, sqliteWriteOptions } from '@stacksjs/database/runtime'

await db.transaction(async (tx) => {
  const order = await lockRow(tx, 'orders', { id: orderId, team_id: teamId }) // undefined when absent
  if (!order || order.status !== 'open') return
  tx.updateTable('orders').set({ status: 'paid' }).where('id', '=', orderId).execute()
}, sqliteWriteOptions())
```

- **`lockRow(tx, table, filters, { mode? })`** is `SELECT ... FOR UPDATE` on Postgres and MySQL. SQLite adds no suffix because its transactions serialize writers. Filters are required, and matching more than one row throws. `mode: 'no_key_update'` lets foreign keys to the row be inserted meanwhile.
- **`sqliteWriteOptions()`** (the second argument of `transaction`) takes SQLite's writer lock before the first read, so a read-then-write transaction cannot fail with a busy error; it is `{}` elsewhere. **`readCommittedTransactionOptions()`** does the same and asks Postgres for `read committed`.

- **`lockRows(tx, table, ids, { key?, scope?, keyType?, mode? })`**: acquires unique primary keys (numeric, or `keyType: 'string'` for UUIDs) in deterministic sorted order to prevent deadlocks during transfers/merges/stock reservations, returning a Map keyed by the canonical key string.
- **`claimRowLease(table, ownerScope, { token, heartbeat }, ttlMs)`**: atomically claims nullable token/heartbeat columns for external I/O. Returns `null` when busy or a lease with `renew()`, `release()`, `assertOwned()`, and `commit(work)`. Keep network I/O outside `commit()`.

## Resolved config, query logging, and the outbox

- **One config for every connection:** `await ensureDatabaseConfigLoaded()`, then `resolvedDatabaseConfig()` returns `{ driver, connections }` from `config/database.ts` over the environment. Standalone scripts must await it first; before that it answers from `DB_*` alone. `initializeDbConfig(config)` replaces it at runtime (tests).
- **`queryLogging` keys** (each has a `DB_QUERY_LOGGING_*` override): `enabled`, `captureBindings`, `sensitiveColumns`, `captureAllTraces` (slow and failed queries always keep traces), `slowThreshold` ms, `retention` days, `pruneFrequency` hours, `excludedQueries`, `logHousekeeping`, `analysis: { enabled, analyzeAll, explainPlan, suggestions }`. Rows land in `query_logs`.
- **Dialect branching:** `dialectCapabilities(driver).wire` is `'sqlite'` for Turso, so test that instead of comparing driver names.
- **Transactional outbox:** `await Outbox.record({ topic, payload, idempotencyKey?, availableAt?, maxAttempts? }, tx)` writes the message in the caller's transaction, so an event is never sent for a change that rolled back. With `database.outbox.relay: true` the scheduler delivers messages each minute to listeners of the event `topic` names; otherwise schedule a job that calls `Outbox.relay({ handler, batchSize?, topic? })` (never both). It leases rows, retries with backoff, and returns `{ claimed, published, retried, failed, errors }`; the handler must be idempotent. `Outbox.prune(hours)` and `Outbox.pendingCount(topic?)` maintain it. `buddy migrate` creates the table.

## DynamoDB support and validator type guards

- **DynamoDB (`drivers/dynamodb.ts`):** `createDynamo(config)`, `dynamo`, `EntityQueryBuilder`, `generateKeyPattern`, `parseKeyPattern`, `buildKey`, `marshall`, `unmarshall`.
- **Validator SQL guards (`validators.ts`):** `checkValidator(validator, driver)` maps validator types (`isStringValidator`, `isNumberValidator`, `enumValidator`, `isBooleanValidator`, `isDateValidator`, `isFloatValidator`, `isDatetimeValidator`, `isTimestampValidator`, `isDecimalValidator`, `isIntegerValidator`, `isBigintValidator`, `isJsonValidator`, etc.) to dialect SQL types.
- **Compatibility type aliases (`types.ts`):** `Generated<T>`, `GeneratedAlways<T>`, `Insertable<T>`, `Selectable<T>`, `Updateable<T>`, `RawBuilder<T>`, `Sql`.
- **Re-exports from `bun-query-builder`:** `createQueryBuilder`, `setConfig`, `QueryBuilder`, `QueryBuilderConfig`, `Seeder`, `SupportedDialect`.

## Composing bound statements

Prefer the fluent builder for ordinary reads and writes. For a CTE, window
function or compound query, keep the statement in a named query module.
`executeSql` uses the active transaction and renders the final bindings for
the configured driver. Both the package root and the runtime entry export it.

```ts
import { executeSql, sql } from '@stacksjs/database/runtime'

const filters = [sql`team_id = ${teamId}`, sql`id IN (${sql.list(ids)})`]
const rows = await executeSql<{ id: number }>(sql`
  SELECT id FROM projects WHERE ${sql.join(filters, sql` AND `)}
`)
```

Nested tagged fragments preserve parameter order. An empty list is an empty
subquery, including for `NOT IN`. Use `sql.ref` for plain or table-qualified
identifiers selected by the application. Keep user data in bindings. Objects
from JSON with a `raw` or `sql` key are data. Reserve `sql.raw` for trusted
SQL syntax and avoid wrapping request values with it.
