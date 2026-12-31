import { afterEach, beforeEach } from 'bun:test'
import { Database as SqliteDatabase } from 'bun:sqlite'
import { config } from '@stacksjs/config'
import type { RowOf, TableName } from '@stacksjs/database'
import {
  copyModelFiles,
  db,
  deleteFrameworkModels,
  dropSqliteTables,
  fetchSqliteFile,
  fetchTables,
  migrateAuditChains,
  migrateAuthTables,
  migrateNotificationTables,
  migrateRbacTables,
  migrateTraitTables,
  ensureBillableColumns,
  ensureUtcDatetimeColumns,
  ensureUtcTimestampDefaults,
  registerBeforeQueryHook,
  runDatabaseMigration,
} from '@stacksjs/database'
import { path } from '@stacksjs/path'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, resolve as resolvePath, sep } from 'node:path'
import process from 'node:process'
import { fs, globSync } from '@stacksjs/storage'
import { registerFactoryBeforeWriteHook } from './factory'

/**
 * Resolve the driver at call time off the live `config` proxy.
 *
 * The previous module-level `const driver = database.default || ''`
 * snapshot raced the async config-override loader: `import { database }`
 * is reassigned only when `overridesReady` resolves, so a helper module
 * that evaluates early froze whatever driver happened to be merged at
 * import time. Reading the proxy per call always reflects the merged
 * (and any test-pinned) value.
 */
function currentDriver(): string {
  return config.database?.default || ''
}

// Snapshot path used by the fast SQLite reset path. Resolved fresh each call
// so switching SQLite database files mid-process never reads or writes a stale
// snapshot next to a previous file. `.snapshot` extension keeps it inert to
// `.sqlite` globs.
function getSnapshotPath(): string {
  return `${fetchSqliteFile()}.snapshot`
}

type Guarantee = readonly [string, () => Promise<{ success: boolean, error?: string }>]

/**
 * Auth/oauth, notification, RBAC, and polymorphic-trait tables live outside the generated
 * model migrations (stacksjs/stacks#1948). Test databases need the same
 * guarantees as `buddy migrate`, in the same order, or feature tests hit
 * "no such table: oauth_access_tokens" / "no such column: email_verified_at".
 *
 * The order is `buddy migrate`'s: auth BEFORE the numbered migrations,
 * because 0000000098-revoke-legacy-long-lived-tokens.sql deletes from
 * oauth_access_tokens and fails on a database that has none. That failure
 * stopped the run there, so every app table after it was missing, and the
 * fast path snapshotted the half-built schema for every later test. Auth runs
 * again afterwards for its `users` ALTERs, which need the table the numbered
 * migrations create; the rest run after so a model-owned table stays
 * authoritative over the framework's fallback.
 *
 * All the migrators are CREATE TABLE IF NOT EXISTS plus defensive ALTERs, so
 * reruns are no-ops. Their failures surface on stderr but don't throw,
 * matching `buddy migrate`, so tests that never touch these tables aren't
 * broken by one failed guarantee.
 */
// Built per call, not once at load: the imports are live bindings, and a list
// made at module evaluation keeps whatever they were then, so a later
// `mock.module('@stacksjs/database')` never reached the migrators.
function guaranteesBefore(): Guarantee[] {
  return [['auth', migrateAuthTables]]
}

function guaranteesAfter(): Guarantee[] {
  return [
    ['auth', migrateAuthTables],
    ['notification', migrateNotificationTables],
    ['RBAC', migrateRbacTables],
    ['trait', migrateTraitTables],
    // After the trait tables, which create model_audits (stacksjs/stacks#3611).
    ['audit chain', migrateAuditChains],
    ['billable', ensureBillableColumns],
    ['utc-datetime', ensureUtcDatetimeColumns],
    ['utc-defaults', ensureUtcTimestampDefaults],
  ]
}

/**
 * Migrate a test database: the framework guarantees around the app's
 * migrations. A failed model migration throws. Reporting it and carrying on
 * left a database without the app's tables, which every test then failed
 * against with "no such table" far from the cause.
 */
async function migrateTestDatabase(): Promise<void> {
  await runGuarantees(guaranteesBefore())
  const result = await runDatabaseMigration()
  await runGuarantees(guaranteesAfter())
  if (result?.isErr)
    throw new Error(`[testing] Database migration failed: ${result.error instanceof Error ? result.error.message : String(result.error)}`)
}

async function runGuarantees(steps: Guarantee[]): Promise<void> {
  for (const [name, migrateTables] of steps) {
    try {
      const result = await migrateTables()
      if (!result.success)
        console.error(`[testing] Failed to migrate ${name} tables: ${result.error}`)
    }
    catch (error) {
      console.error(`[testing] Failed to migrate ${name} tables:`, error)
    }
  }
}

export async function setupDatabase(): Promise<void> {
  const driver = currentDriver()

  if (driver === 'mysql') {
    const rawName = config.database?.connections?.mysql?.name ?? 'stacks'
    const dbName = TEST_DATABASE_NAME.test(rawName) ? rawName : `${rawName}_testing`
    const quoted = quoteMysqlIdentifier(dbName)
    await db.unsafe(`CREATE DATABASE IF NOT EXISTS ${quoted}`).execute()
    await db.unsafe(`USE ${quoted}`).execute()
    await assertMysqlTestDatabase()
    await migrateTestDatabase()
  }
  // Postgres used to fall through here, so a fresh test database never got
  // its tables and every feature test failed with `relation "..." does not
  // exist` (stacksjs/stacks#3355).
  if (driver === 'postgres') {
    await assertPostgresTestDatabase()
    await migrateTestDatabase()
  }
}

export async function refreshDatabase(): Promise<void> {
  await setupDatabase()

  const driver = currentDriver()
  if (driver === 'sqlite')
    await truncateSqliteFast()

  if (driver === 'mysql' || driver === 'postgres') {
    if (driver === 'mysql')
      await truncateMysql()
    else
      await truncatePostgres()
    // The guarantees seed rows as well as tables (the personal access client
    // in oauth_clients), and emptying every table took those too, so every
    // token issued in a test failed with "No personal access client found".
    // SQLite keeps them: its snapshot is taken after the guarantees ran. They
    // only add what is missing, so running them again is safe.
    await runGuarantees(guaranteesAfter())
  }
}

interface PostgresTable {
  tablename: string
}

function quotePostgresIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

function quoteMysqlIdentifier(name: string): string {
  return `\`${name.replaceAll('`', '``')}\``
}

/**
 * A database name says it is for tests when `test` or `testing` is a whole
 * word in it, separated by `_` or `-`: `app_test`, `test_app`, `app_testing`,
 * and the disposable `stacks_test_...`. A substring match would also accept
 * `app_latest`, `contest` or `protest_prod` and empty them.
 */
const TEST_DATABASE_NAME = /(?:^|[_-])test(?:ing)?(?:$|[_-])/i

/**
 * Refuse to migrate or empty a Postgres database whose name does not say it
 * is for tests (`TEST_DATABASE_NAME`). `truncatePostgres()` empties every
 * table in the schema, so pointing a test run at the development database by
 * mistake would wipe it.
 */
export async function assertPostgresTestDatabase(): Promise<void> {
  const rows = await db.unsafe('SELECT current_database() AS name').execute() as unknown as Array<{ name: string }>
  const name = rows[0]?.name ?? ''
  if (!TEST_DATABASE_NAME.test(name))
    throw new Error(`[testing] Refusing to reset Postgres database "${name}": its name does not have "test" or "testing" as a word (app_test, test_app, app_testing). Point DB_DATABASE at a test database.`)
}

/**
 * Empty every table in the current Postgres schema except the migration
 * ledger, in one statement.
 *
 * The tables come from the live schema, not from `fetchTables()`: that globs
 * every model file, framework defaults included, while an app's generated
 * Postgres corpus only creates tables for the models it uses, so a list built
 * from the models names tables that do not exist and the TRUNCATE fails.
 *
 * One statement naming every table satisfies the foreign keys between them,
 * so there is no CASCADE: that would also empty, without a word, any table
 * outside this list that references one of them. RESTART IDENTITY resets the
 * ids, so a test that expects the first row to be id 1 sees it again.
 */
export async function truncatePostgres(): Promise<void> {
  await assertPostgresTestDatabase()
  const rows = await db.unsafe(
    `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename <> 'migrations' ORDER BY tablename`,
  ).execute() as unknown as PostgresTable[]
  if (rows.length === 0)
    return

  const tables = rows.map(row => quotePostgresIdentifier(row.tablename)).join(', ')
  await db.unsafe(`TRUNCATE TABLE ${tables} RESTART IDENTITY`).execute()
}

/**
 * Refuse to migrate or truncate a MySQL database whose name does not say it is
 * for tests (`TEST_DATABASE_NAME`). Mirrors `assertPostgresTestDatabase()`.
 */
export async function assertMysqlTestDatabase(): Promise<void> {
  const rows = await db.unsafe('SELECT DATABASE() AS name').execute() as unknown as Array<{ name: string | null }>
  const name = rows[0]?.name ?? ''
  if (!TEST_DATABASE_NAME.test(name))
    throw new Error(`[testing] Refusing to reset MySQL database "${name}": its name does not have "test" or "testing" as a word (app_test, test_app, app_testing). Point DB_DATABASE at a test database.`)
}

export async function truncateMysql(): Promise<void> {
  await assertMysqlTestDatabase()
  const tables = await fetchTables()

  // MySQL refuses TRUNCATE on tables referenced by other tables' foreign
  // keys, so a child→parent table sequence used to fail with a
  // "cannot truncate" error and leave half the schema seeded with stale
  // rows. Disabling FK checks for the duration of the truncate is the
  // standard test-fixture pattern.
  await db.unsafe('SET FOREIGN_KEY_CHECKS = 0').execute()

  try {
    for (const table of tables) {
      await db.unsafe(`TRUNCATE TABLE ${quoteMysqlIdentifier(table)}`).execute()
    }
  }
  finally {
    await db.unsafe('SET FOREIGN_KEY_CHECKS = 1').execute()
  }
}

/**
 * Refuse to reset a SQLite file the test run did not create.
 *
 * `truncateSqlite()` drops every table. It used to act on
 * `database/stacks.sqlite` whatever the connection pointed at, so a test run
 * on a developer's machine emptied their real database (stacksjs/stacks#3362).
 * A file is accepted when it is the run's own (`STACKS_TEST_DATABASE_PATH`, set
 * by `bootTestEnvironment()`), lives under the system temporary directory, or
 * says in its name that it is for tests (`app_test.sqlite`,
 * `stacks_testing.sqlite`), the same rule as the Postgres guard.
 */
export function assertSqliteTestDatabase(file: string, owned: string | undefined = process.env.STACKS_TEST_DATABASE_PATH): void {
  if (file === ':memory:' || (owned && resolvePath(file) === resolvePath(owned)))
    return

  const temporary = [tmpdir(), realTmpdir()].map(dir => resolvePath(dir) + sep)
  if (temporary.some(dir => resolvePath(file).startsWith(dir)))
    return
  if (TEST_DATABASE_NAME.test(basename(file).replace(/\.(sqlite3?|db)$/i, '')))
    return

  throw new Error(
    `[testing] Refusing to reset the SQLite database at ${file}: this test run did not create it, and its name does not say it is for tests. `
    + 'Boot the suite with bootTestEnvironment() for a throwaway database, or point DB_DATABASE_PATH at a file whose name contains "test".',
  )
}

function realTmpdir(): string {
  try { return realpathSync(tmpdir()) }
  catch { return tmpdir() }
}

export async function truncateSqlite(): Promise<void> {
  const sqlitePath = fetchSqliteFile()
  assertSqliteTestDatabase(sqlitePath)

  if (!fs.existsSync(sqlitePath)) {
    fs.mkdirSync(path.dirname(sqlitePath), { recursive: true })
    fs.writeFileSync(sqlitePath, '', { flag: 'a' })
  }

  await dropSqliteTables()
  await deleteFrameworkModels()

  // App model overrides (`app/Models/*.ts`) take precedence over framework
  // defaults with the same filename so `copyModelFiles` never clobbers an
  // overridden model (e.g. `app/Models/User.ts`) with the default copy.
  const seenModels = new Set<string>()
  const modelFiles = globSync([path.userModelsPath('*.ts'), path.defaultsPath('app/Models/**/*.ts')], { absolute: true })
    .filter((file) => {
      const name = basename(file)
      if (seenModels.has(name))
        return false

      seenModels.add(name)
      return true
    })

  for (const file of modelFiles) {
    await copyModelFiles(file)
  }

  // Runs before `truncateSqliteFast()` snapshots the schema, so the
  // fast-restore path keeps the framework tables too.
  await migrateTestDatabase()
}

/**
 * Snapshot-based SQLite reset. The very first call falls through to the
 * legacy `truncateSqlite()` path (drop, recopy models, migrate) AND
 * captures the resulting empty-but-migrated DB to a `.snapshot` file.
 * Every subsequent call just copies that snapshot back over the live
 * file — orders of magnitude faster than running migrations end to end
 * for each test, and dramatically cheaper than the per-test model file
 * recopy.
 *
 * The snapshot is invalidated automatically when:
 *   - any model file is newer than the snapshot
 *   - any migration file is newer than the snapshot
 *
 * — re-capturing in those cases keeps schema changes correct without
 * the user remembering to clear it.
 */
export async function truncateSqliteFast(): Promise<void> {
  const sqlitePath = fetchSqliteFile()
  assertSqliteTestDatabase(sqlitePath)
  const snapPath = getSnapshotPath()

  const snapshotIsStale = (() => {
    if (!fs.existsSync(snapPath)) return true

    const snapMtime = fs.statSync(snapPath).mtimeMs
    // Migrations are generated as `.sql`. Watching only `*.ts` meant a newly
    // generated migration never invalidated the snapshot, so its table was
    // missing from every test until a model file happened to change. The
    // directory itself is watched for a removed or renamed migration.
    const watched = [
      path.userMigrationsPath(),
      ...globSync(
        [
          path.userModelsPath('*.ts'),
          path.defaultsPath('app/Models/**/*.ts'),
          path.userMigrationsPath('**/*.ts'),
          path.userMigrationsPath('**/*.sql'),
        ],
        { absolute: true },
      ),
    ]

    for (const f of watched) {
      try {
        if (fs.statSync(f).mtimeMs > snapMtime) return true
      }
      catch { /* file vanished — ignore */ }
    }

    return false
  })()

  if (snapshotIsStale) {
    // Slow path — same as before, then capture.
    await truncateSqlite()

    try {
      // In WAL mode the freshly migrated schema may still live in the
      // `-wal` sidecar; `copyFileSync` only copies the main DB file, so
      // an un-checkpointed snapshot captures an empty/partial schema
      // that poisons every fast-path restore. Checkpoint first so the
      // main file is complete.
      await db.unsafe('PRAGMA wal_checkpoint(TRUNCATE)').execute()
      fs.copyFileSync(sqlitePath, snapPath)
    }
    catch {
      // If we can't write the snapshot (permissions, full disk, etc.)
      // just continue — the slow path still produced a usable DB.
    }

    return
  }

  // Fast path — restore from the snapshot through SQLite itself.
  await restoreSqliteSnapshot(snapPath)
}

interface SqliteObject {
  name: string
  type: string
}

interface SqliteSchemaRow {
  type: string
  name: string
  sql: string | null
}

function quoteSqliteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

/** Run one statement; `execute()` answers in place on SQLite and with a promise elsewhere. */
async function sqliteRun(statement: string): Promise<void> {
  await db.unsafe(statement).execute()
}

async function sqliteRows<T>(statement: string): Promise<T[]> {
  const result = await db.unsafe(statement).execute() as unknown
  return (Array.isArray(result) ? result : ((result as { rows?: T[] } | undefined)?.rows ?? [])) as T[]
}

/**
 * Make the live SQLite database identical to `snapshotPath`, on the open
 * connection (stacksjs/stacks#3587).
 *
 * The fast path used to `copyFileSync` the snapshot over the live file. Every
 * connection already open on it - the `db` facade's, the model executor's,
 * an app's own - still held the old file: on macOS the copy gives the path a
 * new vnode and the next statement failed with `SQLITE_IOERR_VNODE` ("disk
 * I/O error"), and the old `-wal`/`-shm` sidecars were left describing a file
 * that no longer existed. Two test files that each called `refreshDatabase()`
 * failed together and passed alone.
 *
 * Restoring through SQLite keeps the file, so every open handle stays valid
 * and the WAL stays consistent: the snapshot is attached, the live schema is
 * dropped, and the snapshot's tables, rows, indexes, views and triggers are
 * recreated in one transaction. Prepared statements on other handles are
 * re-prepared by SQLite when they see the schema change.
 */
export async function restoreSqliteSnapshot(snapshotPath: string): Promise<void> {
  // A snapshot copied from a WAL-mode database is itself in WAL mode, and
  // attaching it would give it `-wal`/`-shm` sidecars of its own. It is only
  // ever read, so a rollback journal is right for it.
  const snapshotFile = new SqliteDatabase(snapshotPath)

  try {
    snapshotFile.run('PRAGMA journal_mode = DELETE')
  }
  finally {
    snapshotFile.close()
  }
  // Nothing else opens the snapshot, and a rollback-journal database has no
  // use for the sidecars Bun's SQLite can leave behind on close.
  for (const sidecar of ['-wal', '-shm'])
    fs.rmSync(`${snapshotPath}${sidecar}`, { force: true })

  const [foreignKeys] = await sqliteRows<{ foreign_keys: number }>('PRAGMA foreign_keys')
  // Not changeable inside a transaction, and the rows are copied table by
  // table, so a child can land before its parent.
  await sqliteRun('PRAGMA foreign_keys = OFF')
  await sqliteRun(`ATTACH DATABASE '${snapshotPath.replaceAll('\'', '\'\'')}' AS stacks_snapshot`)

  try {
    // Shadow tables belong to their virtual table: dropping or creating the
    // virtual table drops or creates them.
    const live = (await sqliteRows<SqliteObject>('PRAGMA main.table_list'))
      .filter(object => !object.name.startsWith('sqlite_') && object.type !== 'shadow')
    const snapshot = (await sqliteRows<SqliteObject>('PRAGMA stacks_snapshot.table_list'))
      .filter(object => !object.name.startsWith('sqlite_') && object.type !== 'shadow')
    const schema = await sqliteRows<SqliteSchemaRow>(
      'SELECT type, name, sql FROM stacks_snapshot.sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE \'sqlite_%\' ORDER BY rowid',
    )
    const hasSequence = (await sqliteRows<{ name: string }>(
      'SELECT name FROM stacks_snapshot.sqlite_master WHERE name = \'sqlite_sequence\'',
    )).length > 0

    await sqliteRun('BEGIN IMMEDIATE')

    try {
      for (const object of live.filter(o => o.type === 'view'))
        await sqliteRun(`DROP VIEW IF EXISTS main.${quoteSqliteIdentifier(object.name)}`)
      for (const object of live.filter(o => o.type !== 'view'))
        await sqliteRun(`DROP TABLE IF EXISTS main.${quoteSqliteIdentifier(object.name)}`)

      const tables = new Set(snapshot.filter(o => o.type === 'table' || o.type === 'virtual').map(o => o.name))
      for (const row of schema.filter(r => r.type === 'table' && tables.has(r.name)))
        await sqliteRun(row.sql!)

      for (const name of tables) {
        const table = quoteSqliteIdentifier(name)
        await sqliteRun(`INSERT INTO main.${table} SELECT * FROM stacks_snapshot.${table}`)
      }

      if (hasSequence) {
        await sqliteRun('DELETE FROM main.sqlite_sequence')
        await sqliteRun('INSERT INTO main.sqlite_sequence SELECT * FROM stacks_snapshot.sqlite_sequence')
      }

      for (const type of ['index', 'view', 'trigger']) {
        for (const row of schema.filter(r => r.type === type))
          await sqliteRun(row.sql!)
      }

      await sqliteRun('COMMIT')
    }
    catch (error) {
      await sqliteRun('ROLLBACK').catch(() => {})
      throw error
    }
  }
  finally {
    await sqliteRun('DETACH DATABASE stacks_snapshot').catch(() => {})
    if (foreignKeys?.foreign_keys)
      await sqliteRun('PRAGMA foreign_keys = ON')
  }
}

/**
 * Wrap each test in a database transaction that rolls back on completion.
 *
 * The fastest possible test isolation: instead of dropping/recopying
 * the schema between tests, every test runs inside `BEGIN; … ROLLBACK;`
 * so the row state at the end of one test is invisible to the next
 * (and to the `--fresh` snapshot path entirely).
 *
 * Caveats — read these before reaching for this helper:
 *   1. Code under test that issues its own `BEGIN`/`COMMIT` will commit
 *      against the outer transaction and the rollback won't undo it
 *      (Postgres doesn't support nested transactions natively).
 *   2. Multi-statement tests that test "commit visibility across
 *      connections" need the slower `refreshDatabase()` path because
 *      the rolled-back transaction never reached the disk.
 *   3. SQLite WAL mode is required for concurrent connections to see
 *      each other within the same DB file; the framework configures
 *      this by default.
 *
 * Use as a `beforeEach`/`afterEach` pair from your test setup:
 *
 * @example
 * ```ts
 * import { beforeEach, afterEach } from 'bun:test'
 * import { useTransactionalTests } from '@stacksjs/testing/database'
 *
 * const tx = useTransactionalTests()
 * beforeEach(tx.begin)
 * afterEach(tx.rollback)
 * ```
 */
export function useTransactionalTests(): {
  begin: () => Promise<void>
  rollback: () => Promise<void>
} {
  let active: { rollback: () => Promise<void> } | null = null
  return {
    begin: async () => {
      // We deliberately don't reuse `db.transaction(fn)` because that
      // closes the transaction synchronously when `fn` returns, but
      // `beforeEach` returns immediately before the test body runs.
      // Instead, run the transaction via raw SQL and stash a rollback
      // callback that the matching `afterEach` calls.
      //
      // Behind the scenes bun-query-builder wraps each statement in
      // its own connection by default; we use a savepoint here to
      // make the rollback safe even when the underlying driver is
      // already inside a transaction (some drivers wrap CLI commands
      // in implicit transactions on connect).
      const savepoint = `stacks_test_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
      await sqliteRun(`SAVEPOINT ${savepoint}`)
      active = {
        rollback: async () => {
          await sqliteRun(`ROLLBACK TO SAVEPOINT ${savepoint}`)
          await sqliteRun(`RELEASE SAVEPOINT ${savepoint}`)
        },
      }
    },
    rollback: async () => {
      if (!active) return

      try {
        await active.rollback()
      }
      finally {
        active = null
      }
    },
  }
}

/**
 * Database assertions (stacksjs/stacks#2581).
 *
 * Documented for a long time and never implemented, so every sample teaching
 * them imported from `@stacksjs/testing` and failed. They live HERE rather than
 * at the package root for the reason the file header gives: the root
 * deliberately does not import `@stacksjs/database`, because doing so eagerly
 * deadlocks bun's module loader outside the framework's preloader.
 *
 * Each throws rather than returning a boolean. A test asserting on a database
 * wants the row it was expecting in the failure message - `expect(true).toBe(
 * true)` on a helper that returned false tells nobody anything - so the message
 * carries the table, the criteria, and what was actually there.
 */

/** Column/value pairs a row must match. Every pair is ANDed. */
export type RowCriteria = Record<string, unknown>

type CriteriaValue<V> = V extends Date ? Date | string : V

/**
 * Column/value pairs narrowed to the columns and value types of `T` when `T`
 * is a registered table in `ModelSchema`, `DatabaseSchema`, or `FrameworkSchema`,
 * falling back to `RowCriteria` for ad-hoc test tables.
 */
export type TableCriteria<T extends TableName> = {
  [K in keyof RowOf<T>]?: CriteriaValue<RowOf<T>[K]>
}

function describeCriteria(criteria: RowCriteria): string {
  const pairs = Object.entries(criteria).map(([column, value]) => `${column}=${JSON.stringify(value)}`)
  return pairs.length > 0 ? pairs.join(', ') : '(no criteria)'
}

/** Rows in `table` matching every pair in `criteria`. */
async function matching(table: string, criteria: RowCriteria): Promise<Record<string, unknown>[]> {
  await ensureLazyDatabaseRefreshed()
  let query = db.selectFrom(table).selectAll()
  for (const [column, value] of Object.entries(criteria))
    query = query.where(column, '=', value as never)
  return await query.execute() as unknown as Record<string, unknown>[]
}

/**
 * Assert at least one row in `table` matches `criteria`.
 *
 * @example
 * ```ts
 * await assertDatabaseHas('users', { email: 'john@example.com' })
 * ```
 */
export async function assertDatabaseHas<T extends TableName>(table: T, criteria: TableCriteria<T>): Promise<void> {
  const rows = await matching(table, criteria as RowCriteria)
  if (rows.length > 0)
    return

  // The count of rows in the table is the useful second fact: zero means the
  // write never happened, and non-zero means it happened differently.
  const total = await matching(table, {})
  throw new Error(
    `Expected ${table} to have a row matching ${describeCriteria(criteria as RowCriteria)}, but none did `
    + `(${total.length} row(s) in the table).`,
  )
}

/**
 * Assert no row in `table` matches `criteria`.
 *
 * @example
 * ```ts
 * await assertDatabaseMissing('users', { id: user.id })
 * ```
 */
export async function assertDatabaseMissing<T extends TableName>(table: T, criteria: TableCriteria<T>): Promise<void> {
  const rows = await matching(table, criteria as RowCriteria)
  if (rows.length === 0)
    return

  throw new Error(
    `Expected ${table} to have no row matching ${describeCriteria(criteria as RowCriteria)}, but found ${rows.length}: `
    + `${JSON.stringify(rows.slice(0, 3))}${rows.length > 3 ? ' …' : ''}`,
  )
}

/**
 * Assert exactly `count` rows in `table` match `criteria`.
 *
 * Omit `criteria` to count the whole table.
 *
 * @example
 * ```ts
 * await assertDatabaseCount('orders', 3)
 * await assertDatabaseCount('orders', 2, { product_id: 1 })
 * ```
 */
export async function assertDatabaseCount<T extends TableName>(table: T, count: number, criteria: TableCriteria<T> = {}): Promise<void> {
  if (!Number.isInteger(count) || count < 0)
    throw new TypeError(`assertDatabaseCount expects a non-negative integer, got ${count}`)

  const rows = await matching(table, criteria as RowCriteria)
  if (rows.length === count)
    return

  throw new Error(
    `Expected ${count} row(s) in ${table} matching ${describeCriteria(criteria as RowCriteria)}, found ${rows.length}.`,
  )
}

/**
 * Assert a matching row exists and is soft-deleted.
 *
 * Soft deletion is `deleted_at` being set - the column the `useSoftDeletes`
 * trait adds. A row that is not there at all fails differently from one that is
 * there and not deleted, because those are different bugs: the first means the
 * delete removed the row outright, the second that it did nothing.
 *
 * @example
 * ```ts
 * await assertSoftDeleted('users', { id: user.id })
 * ```
 */
export async function assertSoftDeleted<T extends TableName>(table: T, criteria: TableCriteria<T>): Promise<void> {
  const rows = await matching(table, criteria as RowCriteria)
  if (rows.length === 0) {
    throw new Error(
      `Expected ${table} to have a soft-deleted row matching ${describeCriteria(criteria as RowCriteria)}, but no row matched at all `
      + '- a hard delete removes the row rather than setting deleted_at.',
    )
  }

  const live = rows.filter(row => row.deleted_at === null || row.deleted_at === undefined)
  if (live.length === 0)
    return

  throw new Error(
    `Expected every ${table} row matching ${describeCriteria(criteria as RowCriteria)} to be soft-deleted, `
    + `but ${live.length} of ${rows.length} still has a null deleted_at.`,
  )
}

/**
 * Assert a matching row exists and is NOT soft-deleted.
 *
 * @example
 * ```ts
 * await assertNotSoftDeleted('users', { id: user.id })
 * ```
 */
export async function assertNotSoftDeleted<T extends TableName>(table: T, criteria: TableCriteria<T>): Promise<void> {
  const rows = await matching(table, criteria as RowCriteria)
  if (rows.length === 0)
    throw new Error(`Expected ${table} to have a row matching ${describeCriteria(criteria as RowCriteria)}, but none did.`)

  const deleted = rows.filter(row => row.deleted_at !== null && row.deleted_at !== undefined)
  if (deleted.length === 0)
    return

  throw new Error(
    `Expected no ${table} row matching ${describeCriteria(criteria as RowCriteria)} to be soft-deleted, `
    + `but ${deleted.length} of ${rows.length} has a deleted_at set.`,
  )
}

/**
 * Wrap every test in this file in a transaction that is rolled back after it
 * (stacksjs/stacks#2581).
 *
 * The self-wiring form of {@link useTransactionalTests}, and the one six
 * documentation pages have always shown. It registers its own `beforeEach` and
 * `afterEach`, so a suite says what it wants once:
 *
 * ```ts
 * import { useTransaction } from '@stacksjs/testing/database'
 *
 * describe('Order', () => {
 *   useTransaction()
 *
 *   it('creates an order', async () => {
 *     // ...rolled back when this returns
 *   })
 * })
 * ```
 *
 * Call it at the top of a `describe`, or at the top of the file for every test
 * in it - `beforeEach` is scoped by where it is registered, and so is this.
 *
 * Prefer {@link useTransactionalTests} when the hooks need to interleave with
 * others in a particular order; this is the common case, not the only one.
 */
export function useTransaction(): void {
  const tx = useTransactionalTests()
  beforeEach(tx.begin)
  afterEach(tx.rollback)
}

// =============================================================================
// Refresh Database Handle (`useRefreshDatabase`)
// =============================================================================

export interface UseRefreshDatabaseOptions {
  /**
   * Ensure Stacks auth/oauth tables are migrated alongside application tables.
   * Defaults to `true`.
   */
  auth?: boolean
  /**
   * Whether to automatically register a `beforeEach` refresh hook in `bun:test`.
   * Defaults to `true`.
   */
  registerHooks?: boolean
  /** Custom refresh implementation. Defaults to {@link refreshDatabase}. */
  refresh?: () => Promise<void>
}

export interface SeedOptions {
  /** Use `INSERT OR IGNORE` / `ON CONFLICT DO NOTHING` (handy for composite-key pivot tables). */
  onConflictIgnore?: boolean
}

export interface RefreshDatabaseHandle {
  /** The active `@stacksjs/database` query builder connection. */
  connection: typeof db
  /** Run a full refresh (plus auth table migration when `auth: true`). */
  refresh: () => Promise<void>
  /**
   * Insert one or more rows into `table` (including composite-key pivot tables
   * without an `id` column), normalizing JS booleans to `0`/`1` on SQLite.
   */
  seed: {
    <TTable extends TableName, TRow extends TableCriteria<TTable> = TableCriteria<TTable>>(
      table: TTable,
      rows: TRow | readonly TRow[],
      options?: SeedOptions,
    ): Promise<TRow[]>
    // Only an explicit row type may opt out of schema inference.
    <TRow extends Record<string, unknown> = never>(
      table: TableName,
      rows: NoInfer<TRow> | readonly NoInfer<TRow>[],
      options?: SeedOptions,
    ): Promise<TRow[]>
  }
  /**
   * Truncate the listed tables, or every user table in the active database
   * (excluding `migrations` and internal SQLite tables).
   */
  truncate: (tables?: readonly TableName[]) => Promise<void>
}

const SAFE_SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

function assertSafeIdentifier(name: string, kind: 'table' | 'column'): string {
  if (!SAFE_SQL_IDENT_RE.test(name))
    throw new TypeError(`[testing] Invalid SQL ${kind} identifier: "${name}"`)

  return name
}

function normalizeSeedValue(value: unknown, driver: string): unknown {
  if (value === undefined)
    return null
  if (typeof value === 'boolean')
    return driver === 'sqlite' ? (value ? 1 : 0) : value
  if (value instanceof Date)
    return value.toISOString()
  if (value !== null && typeof value === 'object' && !(value instanceof Uint8Array))
    return JSON.stringify(value)

  return value
}

/**
 * Ergonomic test-database lifecycle helper returning `{ seed, truncate, refresh, connection }`.
 *
 * - Normalizes boolean values to `0`/`1` for SQLite bindings in `seed()`.
 * - Supports pivot tables without an `id` primary key (and `onConflictIgnore`).
 * - Optionally ensures auth tables (`migrateAuthTables()`) when `auth: true` (default).
 */
export function useRefreshDatabase(options: UseRefreshDatabaseOptions = {}): RefreshDatabaseHandle {
  const includeAuth = options.auth !== false
  const registerHooks = options.registerHooks !== false
  const refreshFn = options.refresh ?? refreshDatabase

  async function refresh(): Promise<void> {
    await refreshFn()

    if (includeAuth) {
      const authResult = await migrateAuthTables()
      if (!authResult.success)
        throw new Error(`[testing] Failed to migrate auth tables: ${authResult.error ?? 'unknown error'}`)
    }
  }

  async function truncate(tables?: readonly TableName[]): Promise<void> {
    const driver = currentDriver() || 'sqlite'
    let targetTables: string[]

    if (tables && tables.length > 0) {
      targetTables = tables.map(name => assertSafeIdentifier(name, 'table'))
    }
    else if (driver === 'postgres') {
      await truncatePostgres()
      return
    }
    else if (driver === 'mysql') {
      await truncateMysql()
      return
    }
    else {
      const rows = await sqliteRows<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'migrations' ORDER BY name`,
      )
      targetTables = rows.map(row => row.name)
    }

    if (targetTables.length === 0)
      return

    if (driver === 'postgres') {
      const quoted = targetTables.map(quotePostgresIdentifier).join(', ')
      await db.unsafe(`TRUNCATE TABLE ${quoted} RESTART IDENTITY CASCADE`).execute()
      return
    }

    if (driver === 'mysql') {
      await db.unsafe('SET FOREIGN_KEY_CHECKS = 0').execute()

      try {
        for (const table of targetTables)
          await db.unsafe(`TRUNCATE TABLE ${quoteMysqlIdentifier(table)}`).execute()
      }
      finally {
        await db.unsafe('SET FOREIGN_KEY_CHECKS = 1').execute()
      }

      return
    }

    const [fkRow] = await sqliteRows<{ foreign_keys: number }>('PRAGMA foreign_keys')
    await sqliteRun('PRAGMA foreign_keys = OFF')

    try {
      const hasSeq = (await sqliteRows<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'`,
      )).length > 0

      for (const table of targetTables) {
        await sqliteRun(`DELETE FROM ${quoteSqliteIdentifier(table)}`)
        if (hasSeq)
          await db.unsafe('DELETE FROM sqlite_sequence WHERE name = ?', [table]).execute()
      }
    }
    finally {
      if (fkRow?.foreign_keys)
        await sqliteRun('PRAGMA foreign_keys = ON')
    }
  }

  const seed = (async (
    table: TableName,
    rows: Record<string, unknown> | readonly Record<string, unknown>[],
    seedOptions: SeedOptions = {},
  ): Promise<Record<string, unknown>[]> => {
    const safeTable = assertSafeIdentifier(table, 'table')
    const list = (Array.isArray(rows) ? rows : [rows]) as Record<string, unknown>[]
    if (list.length === 0)
      return []

    const driver = currentDriver() || 'sqlite'
    const inserted: Record<string, unknown>[] = []

    for (const row of list) {
      const entries = Object.entries(row).filter(([, value]) => value !== undefined)
      const columns = entries.map(([col]) => assertSafeIdentifier(col, 'column'))
      const values = entries.map(([, val]) => normalizeSeedValue(val, driver))

      if (columns.length === 0) {
        const sql = driver === 'mysql'
          ? `INSERT ${seedOptions.onConflictIgnore ? 'IGNORE ' : ''}INTO ${quoteMysqlIdentifier(safeTable)} () VALUES ()`
          : `INSERT ${seedOptions.onConflictIgnore && driver === 'sqlite' ? 'OR IGNORE ' : ''}INTO ${quoteSqliteIdentifier(safeTable)} DEFAULT VALUES${seedOptions.onConflictIgnore && driver === 'postgres' ? ' ON CONFLICT DO NOTHING' : ''}`
        await db.unsafe(sql).execute()
        inserted.push({ ...row })
        continue
      }

      if (driver === 'postgres') {
        const quotedCols = columns.map(quotePostgresIdentifier).join(', ')
        const placeholders = columns.map((_, idx) => `$${idx + 1}`).join(', ')
        const conflict = seedOptions.onConflictIgnore ? ' ON CONFLICT DO NOTHING' : ''
        await db.unsafe(
          `INSERT INTO ${quotePostgresIdentifier(safeTable)} (${quotedCols}) VALUES (${placeholders})${conflict}`,
          values,
        ).execute()
        inserted.push({ ...row })
        continue
      }

      if (driver === 'mysql') {
        const quotedCols = columns.map(quoteMysqlIdentifier).join(', ')
        const placeholders = columns.map(() => '?').join(', ')
        const ignore = seedOptions.onConflictIgnore ? 'IGNORE ' : ''
        await db.unsafe(
          `INSERT ${ignore}INTO ${quoteMysqlIdentifier(safeTable)} (${quotedCols}) VALUES (${placeholders})`,
          values,
        ).execute()
        inserted.push({ ...row })
        continue
      }

      const quotedCols = columns.map(quoteSqliteIdentifier).join(', ')
      const placeholders = columns.map(() => '?').join(', ')
      const ignore = seedOptions.onConflictIgnore ? 'OR IGNORE ' : ''
      await db.unsafe(
        `INSERT ${ignore}INTO ${quoteSqliteIdentifier(safeTable)} (${quotedCols}) VALUES (${placeholders})`,
        values,
      ).execute()

      // Attach auto-increment id when the table declares an integer `id` column
      // and the caller did not pass one (leaving pivot tables untouched).
      if (!('id' in row)) {
        const colInfo = await sqliteRows<{ name: string, pk: number }>(`PRAGMA table_info(${quoteSqliteIdentifier(safeTable)})`)
        const hasSingleIdPk = colInfo.some(col => col.name === 'id' && col.pk === 1)
          && colInfo.filter(col => col.pk > 0).length === 1

        if (hasSingleIdPk) {
          const [rowidRow] = await sqliteRows<{ id: number }>('SELECT last_insert_rowid() AS id')

          if (rowidRow && typeof rowidRow.id === 'number' && rowidRow.id > 0) {
            inserted.push({ ...row, id: rowidRow.id })
            continue
          }
        }
      }

      inserted.push({ ...row })
    }

    return inserted
  }) as RefreshDatabaseHandle['seed']

  if (registerHooks) {
    try {
      beforeEach(async () => {
        await refresh()
      })
    }
    catch {
      // Called outside `bun test` - caller can invoke `refresh()` manually.
    }
  }

  return {
    connection: db,
    refresh,
    seed,
    truncate,
  }
}

// =============================================================================
// Lazily Refresh Database
// =============================================================================

export interface LazyRefreshDatabaseOptions {
  /** Custom refresh implementation. Defaults to {@link refreshDatabase}. */
  refresh?: () => Promise<void>
  /**
   * When `true`, runs the full `refresh()` at most once per suite (on the first
   * DB touch) and isolates each DB-touching test with a savepoint rollback in
   * `afterEach`. When `false` (default), runs `refresh()` lazily once per test
   * that actually touches the database.
   */
  useTransaction?: boolean
  /**
   * Whether to register `beforeEach` / `afterEach` hooks automatically via
   * `bun:test`. Defaults to `true`.
   */
  registerHooks?: boolean
}

export interface LazyDatabaseController {
  /** Trigger the deferred database refresh if pending for the current test. */
  ensureRefreshed: () => Promise<void>
  /** Whether the database has been refreshed for the current test. */
  isRefreshed: () => boolean
  /** Total number of times the underlying `refresh()` has executed. */
  refreshCount: () => number
  /** Mark a new test as pending lazy refresh (called by `beforeEach`). */
  beginTest: () => void
  /** Clean up after a test (rolls back transaction if active; called by `afterEach`). */
  endTest: () => Promise<void>
  /** Unregister this controller as the active lazy-refresh handler. */
  reset: () => Promise<void>
}

let activeLazyController: LazyDatabaseController | null = null
let unregisterLazyBeforeQueryHook: (() => void) | null = null

function attachLazyBeforeQueryHook(): void {
  if (unregisterLazyBeforeQueryHook)
    return

  unregisterLazyBeforeQueryHook = registerBeforeQueryHook(async () => {
    await ensureLazyDatabaseRefreshed()
  })
}

function detachLazyBeforeQueryHook(): void {
  unregisterLazyBeforeQueryHook?.()
  unregisterLazyBeforeQueryHook = null
}

/**
 * Ensure the lazy database refresh (if registered via
 * {@link lazilyRefreshDatabase}) has executed before a database query runs.
 * Safe to call repeatedly — concurrent calls coalesce onto one refresh, and
 * subsequent calls within the same test are immediate no-ops.
 */
export async function ensureLazyDatabaseRefreshed(): Promise<void> {
  if (!activeLazyController)
    return

  await activeLazyController.ensureRefreshed()
}

/** Whether a lazy database refresh is currently armed and waiting for first DB use. */
export function isLazyDatabasePending(): boolean {
  return activeLazyController !== null && !activeLazyController.isRefreshed()
}

/** Disable any active {@link lazilyRefreshDatabase} controller. */
export function resetLazyRefreshDatabase(): void {
  activeLazyController = null
  detachLazyBeforeQueryHook()
}

// Wire factory().create() / createMany() to trigger lazy DB refresh automatically.
registerFactoryBeforeWriteHook(async () => {
  await ensureLazyDatabaseRefreshed()
})

/**
 * Defer {@link refreshDatabase} until the first database query or factory write
 * actually touches the database in a test. Pure unit tests in the same suite
 * pay zero database setup overhead.
 *
 * @example
 * ```ts
 * import { describe, it } from 'bun:test'
 * import { lazilyRefreshDatabase, assertDatabaseHas, factory } from '@stacksjs/testing/database'
 *
 * describe('Users', () => {
 *   lazilyRefreshDatabase()
 *
 *   it('pure math test never touches DB', () => {
 *     expect(1 + 1).toBe(2)
 *   })
 *
 *   it('creates a user lazily refreshing DB first', async () => {
 *     await factory('User').create({ email: 'a@b.com' })
 *     await assertDatabaseHas('users', { email: 'a@b.com' })
 *   })
 * })
 * ```
 */
export function lazilyRefreshDatabase(options: LazyRefreshDatabaseOptions = {}): LazyDatabaseController {
  const refreshFn = options.refresh ?? refreshDatabase
  const transactional = options.useTransaction ?? false
  const registerHooks = options.registerHooks ?? true
  const tx = transactional ? useTransactionalTests() : null

  let suiteRefreshed = false
  let testRefreshed = false
  let txActive = false
  let totalRefreshes = 0
  let inFlight: Promise<void> | null = null
  let isRefreshing = false

  const controller: LazyDatabaseController = {
    beginTest() {
      testRefreshed = false
      txActive = false
      inFlight = null
      activeLazyController = controller
      attachLazyBeforeQueryHook()
    },

    async endTest() {
      if (tx && txActive) {
        try {
          await tx.rollback()
        }
        finally {
          txActive = false
        }
      }

      testRefreshed = false
      inFlight = null
    },

    async ensureRefreshed() {
      if (testRefreshed || isRefreshing)
        return
      if (inFlight)
        return inFlight

      inFlight = (async () => {
        isRefreshing = true

        try {
          if (transactional) {
            if (!suiteRefreshed) {
              await refreshFn()
              suiteRefreshed = true
              totalRefreshes++
            }

            if (tx && !txActive) {
              await tx.begin()
              txActive = true
            }
          }
          else {
            await refreshFn()
            totalRefreshes++
          }

          testRefreshed = true
        }
        finally {
          isRefreshing = false
          inFlight = null
        }
      })()

      await inFlight
    },

    isRefreshed() {
      return testRefreshed
    },

    refreshCount() {
      return totalRefreshes
    },

    async reset() {
      await controller.endTest()
      suiteRefreshed = false

      if (activeLazyController === controller) {
        activeLazyController = null
        detachLazyBeforeQueryHook()
      }
    },
  }

  activeLazyController = controller
  attachLazyBeforeQueryHook()

  if (registerHooks) {
    try {
      beforeEach(() => {
        controller.beginTest()
      })
      afterEach(async () => {
        await controller.endTest()
      })
    }
    catch {
      // Called outside `bun test` — caller can invoke `beginTest`/`endTest` manually.
    }
  }

  return controller
}

export {
  clearFactoryDefinitions,
  defineFactory,
  defineFactoryState,
  Factory,
  FACTORY_MODEL_SYMBOL,
  FactoryBuilder,
  factory,
} from './factory'

export type {
  FactoryDefinitionFn,
  FactoryDefinitionOptions,
  FactoryHookFn,
  FactoryPersister,
  FactorySequenceItem,
  FactoryStateFn,
  FactoryStateInput,
  ModelFactory,
  PivotDataInput,
  RowAttributes,
} from './factory'
