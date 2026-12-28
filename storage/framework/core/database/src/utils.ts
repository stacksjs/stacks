/**
 * Database utilities using bun-query-builder
 *
 * This module provides the database connection and query builder
 * configured using the stacks database config.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import process from 'node:process'
import { isPromise, isProxy } from 'node:util/types'
import type { QueryHooks } from '@stacksjs/query-builder'
import { loadQueryBuilder, SQLITE_BOOTSTRAP_PRAGMAS } from './query-builder-lazy'

type QueryBuilderModule = typeof import('@stacksjs/query-builder')

const getQueryBuilderConfig = (): QueryBuilderModule['config'] => loadQueryBuilder().config
const createQueryBuilder: QueryBuilderModule['createQueryBuilder'] = (...args) => loadQueryBuilder().createQueryBuilder(...args)
const registerPersistentQueryHooks: QueryBuilderModule['registerPersistentQueryHooks'] = hooks => loadQueryBuilder().registerPersistentQueryHooks(hooks)
const resetQueryBuilderConnection: QueryBuilderModule['resetConnection'] = () => loadQueryBuilder().resetConnection()
export const setConfig: QueryBuilderModule['setConfig'] = (config) => {
  ensureQueryBuilderBootstrapped()
  return loadQueryBuilder().setConfig(config)
}
export const applySqlitePragmas: QueryBuilderModule['applySqlitePragmas'] = (instance) => {
  ensureQueryBuilderBootstrapped()
  return loadQueryBuilder().applySqlitePragmas(instance)
}
export { SQLITE_BOOTSTRAP_PRAGMAS }
const settle: QueryBuilderModule['settle'] = gen => loadQueryBuilder().settle(gen)
const standingFor: QueryBuilderModule['standingFor'] = (fn, target) => loadQueryBuilder().standingFor(fn, target)
const wait: QueryBuilderModule['wait'] = value => loadQueryBuilder().wait(value)

// Use default values to avoid circular dependencies initially
// These can be overridden later once config is fully loaded
// Read from environment variables first
import { SQL } from 'bun'
import { closeDatabaseConnectionsAndPending, retireDatabaseConnections } from './connection-lifecycle'
import type { PendingDatabaseConnectionClosures } from './connection-lifecycle'
import { runInTransactionScope } from './transaction-context'
import { env as envVars } from '@stacksjs/env/runtime'
import type { QueryBuilderDialect } from './dialect'
import type { FrameworkSchema } from './framework-schema'
import type { DatabaseConnectionName, DatabaseSchema, ModelSchema } from './index'
import type { PoolConfig, ReadPolicyConfig, ReplicaConfig } from './driver-config'
import { resolvePoolConfig } from './pool-defaults'
import { getConnectionDefaults } from './defaults'
import { isLibsqlDriver, isMysqlWire, isVitessSharded, normalizeDatabaseDriver, setConfiguredDatabaseDriver, toQueryBuilderDialect } from './dialect'
import { relativeMigrationDirectory, resolveMigrationDirectory, snapshotDirForQueryBuilder } from './migration-path'
import { configureDatabaseRoutingContext, contextInTransaction, markContextWrote, replicaConnectionKey, replicaConnectionUrl, replicaSqlOptions, resolveReplicaConnection, runInDatabaseRoutingContext, selectReplica, shouldRouteToReplica, withDatabaseRoutingContext, withTransactionContext } from './replicas'
import type { DatabaseTls } from './tls'
import { resolveDatabaseTls } from './tls'
import { aggregateFunctions } from './types'
import { closeNamedConnections, namedConnection, setNamedConnectionSource } from './named-connections'
import { isDestructiveCommandsProhibited, prohibitDestructiveCommands } from './destructive-commands'
import type { PretendedQuery } from './pretend'
import { extractBuilderSql, isPretending, pretend, recordPretendedQuery } from './pretend'
import type { SlowQueryCallback, WhenQueryingForLongerThanOptions } from './slow-query'
import { hasActiveQueryObservers, onSlowQueryRegistryChange, recordQueryExecution, whenQueryingForLongerThan } from './slow-query'
import { checkStraySqliteTransaction, clearStraySqliteTransaction, configureSqliteTransactionGuard, inspectSqliteDatabase, recoverFailedSqliteCommit, recoverLeakedSqliteTransaction, resetSqliteTransactionGuard, startLongSqliteTransactionWatchdog } from './sqlite-transaction-guard'
import { sqlStatementsOf } from './sql-statements'

export { configureSqliteTransactionGuard, resetSqliteTransactionGuard }
export type { SqliteTransactionGuardEvent, SqliteTransactionGuardEventKind, SqliteTransactionGuardOptions } from './sqlite-transaction-guard'

interface DbConnectionConfig {
  database?: string
  /** A libSQL server (`turso`): `libsql://…`, `https://…`, or `http://…` for `turso dev`. */
  url?: string
  /** Turso database token. A secret: never logged. */
  authToken?: string
  name?: string
  host?: string
  username?: string
  password?: string
  port?: number
  prefix?: string
  pool?: PoolConfig
  replicas?: ReplicaConfig[]
  sharded?: boolean
}

interface DbConfig {
  /** The chosen dialect, from `config/database.ts`. */
  default?: string
  connections: {
    sqlite: DbConnectionConfig
    mysql: DbConnectionConfig
    singlestore: DbConnectionConfig
    vitess: DbConnectionConfig
    postgres: DbConnectionConfig
    turso?: DbConnectionConfig
  }
  reads?: ReadPolicyConfig
  safety?: { lockTimeoutMs?: number }
}

const sqliteDefaults = getConnectionDefaults('sqlite', envVars)
const mysqlDefaults = getConnectionDefaults('mysql', envVars)
const postgresDefaults = getConnectionDefaults('postgres', envVars)

let appEnv: string = envVars.APP_ENV || 'local'
let dbDriver: string = normalizeDatabaseDriver(envVars.DB_CONNECTION || 'sqlite')
let queryBuilderDialect: QueryBuilderDialect = toQueryBuilderDialect(dbDriver)
let queryLoggingEnabled = envVars.DB_QUERY_LOGGING_ENABLED ?? !isProductionEnvironment(appEnv)
/**
 * Every connection as the environment alone describes it.
 *
 * The baseline an application's `config/database.ts` is merged over, per
 * connection and per field, so a connection the app does not define - or a
 * field it leaves out - still comes from `DB_*` rather than vanishing.
 */
const envDbConfig = (): DbConfig => ({
  connections: {
    sqlite: { database: sqliteDefaults.database, prefix: '' },
    mysql: { name: mysqlDefaults.database, host: mysqlDefaults.host, username: mysqlDefaults.username, password: mysqlDefaults.password, port: mysqlDefaults.port, prefix: '' },
    singlestore: { name: mysqlDefaults.database, host: mysqlDefaults.host, username: mysqlDefaults.username, password: mysqlDefaults.password, port: mysqlDefaults.port, prefix: '' },
    // vtgate's port, not mysqld's — see VitessConfig in ./driver-config.
    vitess: { name: mysqlDefaults.database, host: mysqlDefaults.host, username: mysqlDefaults.username, password: mysqlDefaults.password, port: 15306, prefix: '', sharded: isVitessSharded() },
    postgres: { name: postgresDefaults.database, host: postgresDefaults.host, username: postgresDefaults.username, password: postgresDefaults.password, port: postgresDefaults.port, prefix: '' },
    turso: { url: envVars.TURSO_DATABASE_URL || '', authToken: envVars.TURSO_AUTH_TOKEN || '', prefix: '' },
  },
})

let dbConfig: DbConfig = envDbConfig()
let queryBuilderSettings: { verbose?: boolean, sqlite?: { pragmas?: string[] } } = {}

// Named connections (`db.connection('addresses')`) read the same resolved
// config, so a connection declared in `config/database.ts` is found here.
setNamedConnectionSource({
  connections: () => dbConfig.connections as unknown as Record<string, unknown>,
  dialect: () => queryBuilderDialect,
})

// Test-only config mutex (stacksjs/stacks#1862 follow-up) ------------------
//
// `initializeDbConfig` mutates process-wide state (`dbConfig`, `dbDriver`,
// `appEnv`, and the cached `_dbInstance` below). Bun's test runner evaluates
// multiple test files' top-level code — including their `beforeAll`/`it`
// callbacks — concurrently in one process, so two files that each want
// their own isolated sqlite database and both call `initializeDbConfig()`
// can interleave: file B's call clobbers file A's config (and nulls the
// shared `_dbInstance`) while file A's own hooks/tests are still mid-flight,
// silently pointing file A's queries at file B's database instead.
//
// There's no per-file isolation of this state today — that would need
// AsyncLocalStorage-scoped config threaded through bun:test's hook
// scheduling, which bun:test doesn't expose a seam for — so instead, any
// test file that calls `initializeDbConfig` with its own database should
// hold this lock for its *entire* lifetime: acquire first thing in
// `beforeAll`, release last thing in `afterAll` (wrap the release in a
// `finally` so a thrown cleanup error can't leave the lock stuck and hang
// every subsequent file). That serializes just the subset of files that
// mutate this shared config against each other, while every other test
// file keeps running fully concurrently.
let dbConfigLockTail: Promise<void> = Promise.resolve()

/**
 * How long one file may hold the config lock before the queue moves on without
 * it. Generous, because a holder is a whole test file: it should never be
 * reached by a file that is merely slow, only by one that has stopped.
 */
const DB_CONFIG_LOCK_MAX_HOLD_MS = 60_000

export function acquireDbConfigLock(): Promise<() => void> {
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })

  const acquired = dbConfigLockTail.then(() => {
    // Armed on acquisition rather than on request, so a long queue does not
    // start the clock on files that are still waiting their turn.
    //
    // The advice above - always release from a `finally` - is still the right
    // way to use this, but it cannot be the only thing standing between one
    // file and every file after it. A holder that never releases, because it
    // crashed or its own hook timed out before `afterAll` ran, used to strand
    // the chain permanently: the next file's `beforeAll` waited on a promise
    // nothing would ever resolve, and bun reported it as a hook timeout in a
    // file that had done nothing wrong. That is what this watchdog is for.
    const watchdog = setTimeout(() => {
      console.warn(
        `[database] the db config lock was held for over ${DB_CONFIG_LOCK_MAX_HOLD_MS / 1000}s. `
        + 'Releasing it so the queue can proceed - a test file most likely failed before its afterAll ran.',
      )
      release()
    }, DB_CONFIG_LOCK_MAX_HOLD_MS)
    // Never keep the process alive just to watch a lock.
    ;(watchdog as { unref?: () => void }).unref?.()

    void held.then(() => clearTimeout(watchdog))

    return release
  })

  // `catch` keeps the chain alive: a rejection anywhere in it would otherwise
  // reject every future acquisition rather than just the file that failed.
  dbConfigLockTail = dbConfigLockTail.then(() => held).catch(() => {})

  return acquired
}

// Function to initialize the config when it's available
/**
 * The slice of the app config this reads, written out rather than left as
 * `any`. It is called with the whole config object, so naming only what it
 * consumes keeps it callable from anywhere while still checking the four
 * paths it walks.
 */
export interface DbConfigSource {
  app?: { env?: string }
  database?: {
    default?: string
    /*
     * Every connection optional, because that is how the app config declares
     * them - `config/database.ts` types each dialect as optional even though
     * it supplies them all. The stored `DbConfig` below requires all five, so
     * these two shapes were never the same type; the parameter being `any` is
     * what let them be assigned to one another without anybody noticing.
     */
    connections?: Partial<DbConfig['connections']>
    reads?: DbConfig['reads']
    safety?: DbConfig['safety']
    queryLogging?: { enabled?: boolean }
  }
  queryBuilder?: {
    verbose?: boolean
    sqlite?: {
      pragmas?: string[]
    }
  }
}

let _explicitDbConfigApplied = false

function applyDbConfig(config: DbConfigSource | null | undefined): void {
  if (config?.app?.env)
    appEnv = config.app.env

  if (config?.database?.default) {
    dbDriver = normalizeDatabaseDriver(config.database.default)
    // So every pass that renders DDL resolves the configured driver rather
    // than `DB_CONNECTION`. See `resolvedDatabaseDriver` in ./dialect.
    setConfiguredDatabaseDriver(dbDriver)
  }

  queryBuilderDialect = toQueryBuilderDialect(dbDriver)

  // Merged over the environment's baseline, per connection and per field,
  // rather than replacing it. Replacing it dropped every connection the
  // config did not name, so their `DB_*` values were ignored, and left the
  // migration runner - which read the environment directly - pointed at a
  // different database from the app whenever the two disagreed
  // (`database: 'database/myapp.sqlite'` in config, nothing in `.env`).
  if (config?.database?.connections) {
    const baseline = envDbConfig()
    const supplied = config.database.connections as Partial<Record<string, DbConnectionConfig>>
    const connections: Record<string, DbConnectionConfig> = { ...baseline.connections }

    for (const [name, connection] of Object.entries(supplied)) {
      if (connection && typeof connection === 'object')
        connections[name] = { ...(connections[name] ?? {}), ...connection }
    }

    dbConfig = { ...(config.database as DbConfig), connections: connections as DbConfig['connections'] }
  }

  if (config?.queryBuilder) {
    queryBuilderSettings = {
      ...(config.queryBuilder.verbose !== undefined ? { verbose: config.queryBuilder.verbose } : {}),
      ...(config.queryBuilder.sqlite ? { sqlite: { ...config.queryBuilder.sqlite } } : {}),
    }
  }

  configureDatabaseRoutingContext(getReplicas().length > 0)

  queryLoggingEnabled = config?.database?.queryLogging?.enabled
    ?? envVars.DB_QUERY_LOGGING_ENABLED
    ?? !isProductionEnvironment(appEnv)

  _queryBuilderBootstrapped = true
  syncDatabaseQueryHooks()

  // Update bun-query-builder config
  updateQueryBuilderConfig()

  // Drop the cached query-builder instance so the next `db` access renders
  // SQL for the overridden dialect. The connection itself is rebuilt by
  // bun-query-builder's signature check, but the cached instance keeps
  // rendering with the dialect captured at creation — a config override
  // from mysql back to sqlite otherwise executes `NOW()`-style SQL against
  // the sqlite connection (cross-file test interference).
  _dbInstance = null

  // Retire old replica builders cleanly instead of leaking open connection pools
  // when initializeDbConfig() reconfigures database hosts.
  if (_replicaInstances.size > 0) {
    retireDatabaseConnections(
      _retiredConnectionClosures,
      [..._replicaInstances.values()],
      error => console.error(`[database] Failed to close retired replica connection: ${(error as Error).message}`),
    )
    _replicaInstances = new Map()
  }
}

export function initializeDbConfig(config: DbConfigSource | null | undefined): void {
  _explicitDbConfigApplied = true
  applyDbConfig(config)
}

// Simple functions with defensive defaults
function getEnv(): string {
  return appEnv
}

function isProductionEnvironment(value: string): boolean {
  return value === 'production' || value === 'prod'
}

function getDriver(): string {
  return dbDriver
}

function getDatabaseConfig(): DbConfig {
  return dbConfig
}

/**
 * The database this process talks to: the driver and every connection, as
 * resolved from `config/database.ts` over the environment.
 *
 * One answer for everything that opens a connection. The migration runner
 * used to build its own from `DB_*` alone, so an app whose config named a
 * different SQLite file was migrated in one file and served from another.
 * Await `ensureDatabaseConfigLoaded()` first: until the app's config has
 * loaded, this is the environment's baseline.
 */
export function resolvedDatabaseConfig(): { driver: string, connections: DbConfig['connections'], safety: DbConfig['safety'] } {
  return { driver: dbDriver, connections: dbConfig.connections, safety: dbConfig.safety }
}

/**
 * Get the dialect type for bun-query-builder.
 *
 * Collapses through the capability table rather than an if-chain: Stacks
 * tracks dialects that bun-query-builder has no separate renderer for
 * (they diverge only in DDL), and those must be handed down as the dialect
 * whose SQL they actually speak. Unknown values still fall back to sqlite,
 * matching the previous behavior.
 */
function getDialect(): QueryBuilderDialect {
  return queryBuilderDialect
}

/** The initialized database's SQL dialect, including application config overrides. */
export { getDialect as getDatabaseDialect }

/**
 * Get database configuration for bun-query-builder
 */
interface QueryBuilderDatabaseConfig {
  database: string
  username?: string
  password?: string
  host?: string
  port?: number
  url?: string
  authToken?: string
  /** Ask the server for TLS. See `resolveDatabaseTls()`. */
  ssl?: boolean
}

/**
 * The connection settings handed to bun-query-builder.
 *
 * `url` and `authToken` are always present, `undefined` unless the driver is
 * `turso`: `setConfig` MERGES the database section, so leaving the keys out
 * when switching back to a file would keep the libSQL URL - and every query
 * would keep going to the server.
 */
function getDbConfig(): QueryBuilderDatabaseConfig {
  return { url: undefined, authToken: undefined, ssl: undefined, ...getDriverDbConfig() }
}

/**
 * TLS for a connection to `host` on the app's driver (stacksjs/stacks#3616).
 * bun-query-builder appends `?ssl=true` for `ssl: true`, which Bun's driver
 * reads as TLS `require`: encrypted, with the certificate not checked.
 */
function connectionTls(host: string | undefined): DatabaseTls {
  return resolveDatabaseTls({ driver: getDriver(), host })
}

/**
 * Refuse to connect when `DB_SSL` turns TLS off where the compliance profile
 * requires it (stacksjs/stacks#3616): the app's server, or one of its read
 * replicas, on another host where the app is deployed. Runs before the first
 * query opens the connection, and `buddy serve` runs it at boot, so the app
 * stops with the reason rather than running on a setting it cannot have.
 */
export function assertDatabaseTls(): void {
  const driver = getDriver()
  if (driver !== 'postgres' && !isMysqlWire(driver))
    return

  for (const host of [getDriverDbConfig().host, ...getReplicas().map(replica => replica.host)]) {
    const { refusal } = connectionTls(host)
    if (refusal)
      throw new Error(refusal)
  }
}

function getDriverDbConfig(): QueryBuilderDatabaseConfig {
  const driver = getDriver()
  const database = getDatabaseConfig()
  const env = getEnv()

  // Turso / libSQL: SQLite's SQL over Hrana-over-HTTP. bun-query-builder keeps
  // the sqlite dialect and selects its libSQL transport from the URL.
  if (isLibsqlDriver(driver)) {
    const turso = database.connections?.turso
    const url = turso?.url || envVars.TURSO_DATABASE_URL || ''
    if (!url) {
      throw new Error(
        '[database] DB_CONNECTION=turso needs the database URL: set TURSO_DATABASE_URL '
        + '(libsql://<db>-<org>.turso.io, or http://127.0.0.1:8080 for `turso dev`) or connections.turso.url in config/database.ts.',
      )
    }

    return {
      database: url,
      url,
      authToken: turso?.authToken || envVars.TURSO_AUTH_TOKEN || undefined,
    }
  }

  if (driver === 'sqlite') {
    const defaultName = env !== 'testing' ? 'database/stacks.sqlite' : 'database/stacks_testing.sqlite'
    return {
      database: database.connections?.sqlite?.database ?? defaultName,
    }
  }

  if (driver === 'mysql') {
    const host = database.connections?.mysql?.host ?? '127.0.0.1'
    return {
      database: database.connections?.mysql?.name || 'stacks',
      host,
      username: database.connections?.mysql?.username ?? 'root',
      password: database.connections?.mysql?.password ?? '',
      port: database.connections?.mysql?.port ?? 3306,
      ssl: connectionTls(host).ssl,
    }
  }

  // SingleStore reuses the MySQL connection shape (wire protocol + port 3306).
  if (driver === 'singlestore') {
    const host = database.connections?.singlestore?.host ?? '127.0.0.1'
    return {
      database: database.connections?.singlestore?.name || 'stacks',
      host,
      username: database.connections?.singlestore?.username ?? 'root',
      password: database.connections?.singlestore?.password ?? '',
      port: database.connections?.singlestore?.port ?? 3306,
      ssl: connectionTls(host).ssl,
    }
  }

  // Vitess is dialed through vtgate on the MySQL wire protocol; `name` is a
  // keyspace rather than a database, but it occupies the same slot.
  if (driver === 'vitess') {
    const host = database.connections?.vitess?.host ?? '127.0.0.1'
    return {
      database: database.connections?.vitess?.name || 'stacks',
      host,
      username: database.connections?.vitess?.username ?? 'root',
      password: database.connections?.vitess?.password ?? '',
      port: database.connections?.vitess?.port ?? 15306,
      ssl: connectionTls(host).ssl,
    }
  }

  if (driver === 'postgres') {
    const dbName = database.connections?.postgres?.name ?? 'stacks'
    const finalDbName = env === 'testing' ? `${dbName}_testing` : dbName

    const host = database.connections?.postgres?.host ?? '127.0.0.1'
    return {
      database: finalDbName,
      host,
      username: database.connections?.postgres?.username ?? '',
      password: database.connections?.postgres?.password ?? '',
      port: database.connections?.postgres?.port ?? 5432,
      ssl: connectionTls(host).ssl,
    }
  }

  return { database: ':memory:' }
}

/**
 * Update bun-query-builder configuration
 */
/**
 * Where the model snapshot lives, relative to the project root.
 *
 * Exported and referenced by every `setConfig` call rather than repeated at
 * each one: `setConfig` replaces the query-builder config wholesale, so a call
 * site that omits this silently reverts the snapshot to the library default
 * and writes `.qb` into the project root. That has now happened twice from two
 * different call sites, which is a sign the value wants one home.
 */
export const QB_SNAPSHOT_DIR = 'storage/framework/database'

/**
 * The snapshot directory to hand to `setConfig`, resolved at call time.
 *
 * Read fresh on every call rather than frozen into a module constant: on a
 * Capistrano-style deploy `DB_SNAPSHOT_PATH` points at a shared directory that
 * outlives the release, and a value captured at import time would miss an env
 * loaded after this module (stacksjs/stacks#2351).
 */
export function qbSnapshotDir(): string {
  return snapshotDirForQueryBuilder()
}

let migrationDirOrigin: { value: string | undefined } | undefined

/**
 * The user's directory, captured before either connection setup or migration
 * generation writes a resolved corpus into shared query-builder config.
 * Capturing only in the generator was too late after MySQL connection setup:
 * a later Postgres generation inherited the MySQL directory (#2949).
 */
export function qbMigrationDir(): string | undefined {
  migrationDirOrigin ??= { value: getQueryBuilderConfig().migrationDir }
  return migrationDirOrigin.value
}

/**
 * Process-wide query-builder soft-delete filtering must stay disabled.
 *
 * The raw query builder has no model definition, so it cannot know whether
 * the selected table carries the `useSoftDeletes` trait or even has a
 * `deleted_at` column. ModelQueryBuilder applies the trait-aware scope, and
 * the generated REST routes apply it from the model definition. Enabling
 * this global filter would incorrectly scope every raw table query.
 */
export const RAW_QUERY_SOFT_DELETE_CONFIG = {
  enabled: false,
  column: 'deleted_at',
  defaultFilter: true,
} as const

export interface DatabaseQueryLogEvent {
  query: {
    sql: string
    parameters?: unknown[]
  }
  queryDurationMillis: number
  error?: unknown
}

export function createDatabaseQueryHooks(dispatch: (event: DatabaseQueryLogEvent) => void | Promise<void>): QueryHooks {
  function forward(event: DatabaseQueryLogEvent): void {
    try {
      void Promise.resolve(dispatch(event)).catch(() => {})
    }
    catch {
      // Query diagnostics must never change the query result.
    }
  }

  return {
    onQueryEnd: event => forward({
      query: {
        sql: event.sql,
        parameters: event.params,
      },
      queryDurationMillis: event.durationMs,
    }),
    onQueryError: event => forward({
      query: {
        sql: event.sql,
        parameters: event.params,
      },
      queryDurationMillis: event.durationMs,
      error: event.error,
    }),
  }
}

let queryLoggerModule: Promise<typeof import('./query-logger')> | undefined

function forwardDatabaseQuery(event: DatabaseQueryLogEvent): void {
  // Notify slow-query listeners and Pulse bridge immediately in the caller's
  // ALS context (preserving per-request cumulative duration budgets).
  if (typeof event.query?.sql === 'string' && event.query.sql) {
    recordQueryExecution({
      sql: event.query.sql,
      durationMs: event.queryDurationMillis ?? 0,
      connection: getDriver(),
      bindings: Array.isArray(event.query.parameters) ? event.query.parameters : undefined,
    })
  }

  const forwardedEvent = { ...event, __observedBySlowQuery: true }

  // Keep delivery asynchronous without resolving the same module per query.
  // Failed imports remain retryable, so an unavailable logger cannot poison
  // diagnostics for the rest of the process.
  // Diagnostics run later and own their persistence, not the caller's
  // transaction connection or SQLite transaction ownership. Preserve other
  // ALS state (request/recursion).
  sqliteTxOwner.exit(() => transactionConnection.exit(() => {
    queryLoggerModule ??= import('./query-logger').catch((error) => {
      queryLoggerModule = undefined
      throw error
    })
    void queryLoggerModule
      .then(({ logQuery }) => logQuery(forwardedEvent))
      .catch(() => {})
  }))
}

let unregisterDatabaseQueryHooks: (() => void) | undefined

function syncDatabaseQueryHooks(): void {
  const shouldInstall = !isProductionEnvironment(appEnv) || queryLoggingEnabled || hasActiveQueryObservers()

  if (shouldInstall && !unregisterDatabaseQueryHooks) {
    unregisterDatabaseQueryHooks = registerPersistentQueryHooks(createDatabaseQueryHooks(forwardDatabaseQuery))
  }
  else if (!shouldInstall && unregisterDatabaseQueryHooks) {
    unregisterDatabaseQueryHooks()
    unregisterDatabaseQueryHooks = undefined
  }
}

onSlowQueryRegistryChange(() => syncDatabaseQueryHooks())

/**
 * The active connection's pool: its declared block over the framework's
 * defaults, with DB_POOL_* from the environment on top (see pool-defaults).
 *
 * SQLite is excluded on purpose: it is embedded and single-connection, so
 * a pool block there is a config mistake rather than something to honor.
 */
function getPoolConfig(): PoolConfig | undefined {
  const driver = getDriver()
  // libSQL requests are stateless HTTP calls Bun's fetch pools itself.
  if (driver === 'sqlite' || isLibsqlDriver(driver))
    return undefined

  const connections = getDatabaseConfig().connections as Record<string, DbConnectionConfig | undefined>
  return resolvePoolConfig(connections?.[driver]?.pool, envVars)
}

/** Replicas declared on the active connection. */
const EMPTY_REPLICAS: ReplicaConfig[] = []

function getReplicas(): ReplicaConfig[] {
  const driver = getDriver()
  // Turso replicates behind one URL; there is no replica list to route to.
  if (driver === 'sqlite' || isLibsqlDriver(driver))
    return EMPTY_REPLICAS

  const connections = getDatabaseConfig().connections as Record<string, DbConnectionConfig | undefined>
  return connections?.[driver]?.replicas ?? EMPTY_REPLICAS
}

/** The app's read-routing policy. */
function getReadPolicy(): ReadPolicyConfig {
  return getDatabaseConfig().reads ?? {}
}

/** Whether the active database connection declares at least one read replica. */
export function hasReadReplicas(): boolean {
  return getReplicas().length > 0
}

/**
 * Whether an ORM/DB read issued right now should automatically route to a read
 * replica under the active database configuration and routing context.
 */
export function shouldRouteCurrentReadToReplica(): boolean {
  if (activeTransactionConnection())
    return false

  const replicas = getReplicas()
  if (replicas.length === 0)
    return false

  return shouldRouteToReplica({ policy: getReadPolicy(), replicas })
}

export { runInDatabaseRoutingContext, withDatabaseRoutingContext }

/**
 * Translate the framework's millisecond pool knobs onto Bun's SQL driver
 * options, which are named differently and measured in seconds.
 *
 * `min` and `autoReconnect` are accepted on `PoolConfig` but not forwarded
 * — Bun's driver manages both itself, and passing unknown keys through
 * would be silently ignored anyway. Keeping them out of the mapping makes
 * that deliberate rather than accidental.
 */
function toBunPoolOptions(pool?: PoolConfig): Record<string, number | boolean> {
  if (!pool)
    return {}

  const options: Record<string, number | boolean> = {}
  if (pool.max !== undefined)
    options.max = pool.max
  if (pool.idleTimeoutMs !== undefined)
    options.idleTimeout = Math.round(pool.idleTimeoutMs / 1000)
  if (pool.acquireTimeoutMs !== undefined)
    options.connectionTimeout = Math.round(pool.acquireTimeoutMs / 1000)
  if (pool.maxLifetimeMs !== undefined)
    options.maxLifetime = Math.round(pool.maxLifetimeMs / 1000)
  if (pool.preparedStatements !== undefined)
    options.prepare = pool.preparedStatements
  return options
}

function updateQueryBuilderConfig(): void {
  const dialect = getDialect()
  const dbConfigForQb = getDbConfig()
  const pool = getPoolConfig()

  const dbSqlitePragmas = (dbConfig.connections.sqlite as { pragmas?: string[] } | undefined)?.pragmas
  const qbSqlitePragmas = queryBuilderSettings.sqlite?.pragmas
  const sqlitePragmas = (Array.isArray(qbSqlitePragmas) || Array.isArray(dbSqlitePragmas))
    ? [...new Set([...(Array.isArray(qbSqlitePragmas) ? qbSqlitePragmas : []), ...(Array.isArray(dbSqlitePragmas) ? dbSqlitePragmas : [])])]
    : undefined
  const verbose = queryBuilderSettings.verbose !== undefined
    ? Boolean(queryBuilderSettings.verbose)
    : process.env.DB_VERBOSE === 'true'

  loadQueryBuilder().setConfig({
    dialect: dialect as Parameters<typeof setConfig>[0]['dialect'],
    ...(sqlitePragmas ? { sqlite: { pragmas: sqlitePragmas } } : {}),
    vitess: {
      sharded: isVitessSharded(dbConfig.connections.vitess?.sharded),
    },
    // bun-query-builder accepts `pool` on its database config and maps it
    // onto Bun's driver options itself, so the block is handed down as-is
    // rather than pre-translated here. `toBunPoolOptions` exists for the
    // replica connections below, which are constructed directly.
    //
    // `setConfig` merges this section, so the lock timeout a migration set in
    // this process is named here to clear it: the app's own queries wait.
    database: { ...dbConfigForQb, ...(pool ? { pool } : {}), ...{ sessionParameters: undefined } },
    verbose,
    // Must match the value migrations.ts sets. setConfig replaces the config
    // wholesale, so omitting this here silently reverts the snapshot to the
    // library default and writes a second copy to `.qb` in the project root -
    // the exact directory moving it was meant to remove.
    snapshotDir: qbSnapshotDir(),
    migrationDir: relativeMigrationDirectory(resolveMigrationDirectory(toQueryBuilderDialect(dialect), { configured: qbMigrationDir(), snapshotDir: qbSnapshotDir() })),
    timestamps: {
      createdAt: 'created_at',
      updatedAt: 'updated_at',
      defaultOrderColumn: 'created_at',
    },
    softDeletes: RAW_QUERY_SOFT_DELETE_CONFIG,
  })
}

let _queryBuilderBootstrapped = false

/**
 * Push Stacks' env/config defaults and query-logging hooks into
 * `@stacksjs/query-builder` on first database use instead of eagerly at
 * `@stacksjs/database/runtime` import time. If a caller already configured a
 * connection directly on `@stacksjs/query-builder`, hooks are still installed
 * without clobbering their dialect or database settings.
 */
export function ensureQueryBuilderBootstrapped(): void {
  if (_queryBuilderBootstrapped)
    return

  _queryBuilderBootstrapped = true
  syncDatabaseQueryHooks()
  if (!loadQueryBuilder().isConnectionConfigured?.())
    updateQueryBuilderConfig()
}

/**
 * Lazy query builder instance - only created when first accessed.
 * This ensures the database connection is not made at module load time
 * which can cause issues in compiled binaries.
 */
let _dbInstance: ReturnType<typeof createQueryBuilder> | null = null

let _configInitPromise: Promise<void> | null = null

function ensureConfigLoaded(): Promise<void> {
  if (!_configInitPromise) {
    _configInitPromise = (async () => {
      try {
        const { config, overridesReady } = await import('@stacksjs/config/runtime')
        // `config.database` is a Proxy read (see `readMerged()` in
        // @stacksjs/config) that falls back to framework defaults until the
        // project's own `config/database.ts` has actually finished loading.
        // `overridesReady` is the signal for that — awaiting it here closes
        // a race where a fast one-shot script (e.g. a `bun -e` script or a
        // CLI command issuing its first query very early in boot) reads the
        // proxy before the project override lands, locks in the framework's
        // default connection settings via `initializeDbConfig`, and never
        // retries since `_dbInstance` is only invalidated from inside
        // `initializeDbConfig` itself.
        await overridesReady.catch(() => {})

        if (config && !_explicitDbConfigApplied) {
          applyDbConfig(config)
          // Reset instance so next access uses updated config
          _dbInstance = null
        }
      }
      catch {
        // Config not available, use defaults from env vars
      }
    })()
  }

  return _configInitPromise
}

export async function ensureDatabaseConfigLoaded(): Promise<void> {
  await ensureConfigLoaded()
}

/**
 * What a server runs at boot (stacksjs/stacks#3616): the app's database
 * config, loaded, then {@link assertDatabaseTls}. A setting the compliance
 * profile does not allow stops the server before it listens, with the reason,
 * rather than failing every request that queries.
 */
export async function assertDatabaseTlsAtBoot(): Promise<void> {
  await ensureConfigLoaded()
  assertDatabaseTls()
}

// SQLite bootstrap pragmas (stacksjs/stacks#1951) are mirrored in
// `./query-builder-lazy` and `applySqlitePragmas` delegates lazily to
// `@stacksjs/query-builder`, so importing `@stacksjs/database/runtime` does
// not eagerly pull `bun-query-builder` + `bunfig` before the first query.

/**
 * SQLite transaction serialization (stacksjs/stacks#1953).
 *
 * Bun.SQL's sqlite adapter is a single shared connection and
 * bun-query-builder tracks transaction depth per-connection, so two
 * CONCURRENT `db.transaction()` calls interleave: the second BEGIN is
 * issued as a savepoint inside the first caller's transaction (or fails
 * outright with "cannot start a transaction within a transaction"), and
 * the first COMMIT destroys the second caller's savepoint ("no such
 * savepoint: qb_sp_N"). Either way the loser 500s on perfectly legal
 * work — e.g. two near-simultaneous registrations for different emails.
 * Queue transactions through a promise-chain mutex so they run one at a
 * time instead of colliding. MySQL/Postgres pool connections, so they
 * are unaffected; the patch is only applied for the sqlite dialect.
 *
 * Same-async-context NESTING is exempt from the queue: a nested
 * `db.transaction()` inside an open transaction's callback is the
 * sequential savepoint case bun-query-builder handles correctly, and
 * queueing it would deadlock — the inner call would wait for the outer
 * transaction (its own caller) to finish.
 */
interface SqliteTransactionOwner {
  parent?: SqliteTransactionOwner
  accepting: boolean
  transactions: number
  /** The transactions its completion has enrolled and not yet finished. None when there are none. */
  completionTail?: Promise<void>
}

const sqliteTxOwner = new AsyncLocalStorage<SqliteTransactionOwner>()
/** The transaction that holds the shared connection, and those queued behind it. None when it is free. */
let sqliteTxTail: Promise<void> | undefined
/** Number of outermost SQLite transactions currently executing on the shared connection. */
let activeSqliteOuterTransactions = 0
/** Number of outermost SQLite transactions currently waiting in `sqliteTxTail`. */
let queuedSqliteTransactions = 0
/** The dispatch-scoped (unserialized) transaction method for each primary builder instance. */
const unserializedSqliteTransactions = new WeakMap<RawQueryBuilder, RawQueryBuilder['transaction']>()

function isLocalSqliteDialect(): boolean {
  return getDialect() === 'sqlite' && !isLibsqlDriver(getDriver())
}

function runOwnedSqliteTransaction<T>(run: (isOuter: boolean) => T, parent?: SqliteTransactionOwner): T {
  const owner: SqliteTransactionOwner = { parent, accepting: true, transactions: 0 }
  activeSqliteOuterTransactions++
  return sqliteTxOwner.run(owner, () => settle(function* (): Generator<unknown, T, unknown> {
    try {
      return (yield* wait(run(true))) as T
    }
    finally {
      // Lingering continuations must acquire a fresh lock. Already-enrolled
      // completion transactions finish before we release the shared connection.
      owner.accepting = false

      try {
        if (owner.completionTail)
          yield* wait(owner.completionTail)
      }
      finally {
        activeSqliteOuterTransactions--

        // Final safety net in case an after-commit callback left a raw SQLite
        // transaction open after the outermost transaction finished.
        if (activeSqliteOuterTransactions === 0 && isLocalSqliteDialect() && _dbInstance) {
          const sqliteDb = inspectSqliteDatabase(_dbInstance)

          if (sqliteDb?.inTransaction) {
            recoverLeakedSqliteTransaction({
              kind: 'leaked-after-transaction',
              database: sqliteDb,
              resetConnection: resetDatabaseConnection,
              resetAfterRollback: true,
            })
          }
        }
      }
    }
  }))
}

/**
 * A transaction on a free connection runs where it is called: nothing else
 * can touch the connection while it runs, because nothing else runs at all.
 * If its callback has to wait, the transaction is a promise and the connection
 * is held until it settles; a transaction that arrives meanwhile queues behind
 * it, and is a promise too, whatever its own callback does.
 */
function serializeSqliteTransaction<T>(run: (isOuter: boolean) => T): T {
  let owner = sqliteTxOwner.getStore()
  // A child's late continuation can still belong to an active ancestor's
  // completion. Queueing it globally would make that ancestor wait on itself.
  while (owner && !owner.accepting)
    owner = owner.parent
  if (owner?.accepting && owner.transactions > 0)
    return sqliteTxOwner.run(owner, () => run(false))

  // Completion still owns the connection, but its new transactions are not
  // savepoints. Give siblings a local queue instead of bypassing serialization
  // or deadlocking behind their enclosing completion's global lock.
  const completionOwner = owner?.accepting ? owner : undefined
  const tailNow = (): Promise<void> | undefined => completionOwner ? completionOwner.completionTail : sqliteTxTail
  const setTail = (tail: Promise<void> | undefined): void => {
    if (completionOwner) completionOwner.completionTail = tail
    else sqliteTxTail = tail
  }
  // Keep the chain alive after a rollback: the rejection still surfaces to
  // this transaction's caller. The connection is free again once the last one
  // queued on it has settled, and it is marked free in the first reaction to
  // that: this one, registered before the caller is handed the promise. So the
  // caller's own next line already finds it free.
  const hold = (pending: PromiseLike<unknown>): void => {
    const release = (): void => {
      if (tailNow() === tail)
        setTail(undefined)
    }
    const tail: Promise<void> = Promise.resolve(pending).then(release, release)
    setTail(tail)
  }

  const ahead = tailNow()

  if (!ahead) {
    const result = runOwnedSqliteTransaction(run, completionOwner)
    if (isPromise(result))
      hold(result)
    return result
  }

  queuedSqliteTransactions++
  const result = ahead.then(() => {
    queuedSqliteTransactions--
    return runOwnedSqliteTransaction(run, completionOwner)
  })
  hold(result)
  return result as T
}

/**
 * Return the active SQLite transaction owner for the current async context,
 * or `undefined` when outside any open SQLite transaction. Used by the
 * query logger to keep transaction-scoped log batches isolated from
 * background log flushes queued behind `sqliteTxTail`.
 */
export function activeSqliteTransactionOwner(): object | undefined {
  if (!isLocalSqliteDialect())
    return undefined

  let owner = sqliteTxOwner.getStore()
  while (owner && !owner.accepting)
    owner = owner.parent
  return owner?.accepting && owner.transactions > 0 ? owner : undefined
}

/**
 * Queue a non-transaction SQLite write behind any active `db.transaction()`
 * started in another async context (stacksjs/stacks#3757).
 *
 * When no competing SQLite transaction is open, or when called from inside the
 * active transaction's async context, `run()` executes synchronously in place
 * so Stacks' sync DB/ORM fast path stays promise-free. When another context
 * holds an open async `db.transaction()`, this chains onto `sqliteTxTail`
 * inside a completion-style owner so the write waits without blocking the JS
 * thread, runs in FIFO order before later queued transactions, and never
 * deadlocks if hooks issue nested writes or transactions.
 */
export function serializeSqliteWrite<T>(run: () => T): T {
  if (!isLocalSqliteDialect())
    return run()

  let owner = sqliteTxOwner.getStore()
  while (owner && !owner.accepting)
    owner = owner.parent
  if (owner?.accepting && owner.transactions > 0)
    return run()

  const completionOwner = owner?.accepting ? owner : undefined
  const tailNow = (): Promise<void> | undefined => completionOwner ? completionOwner.completionTail : sqliteTxTail
  const ahead = tailNow()
  if (!ahead)
    return run()

  const setTail = (tail: Promise<void> | undefined): void => {
    if (completionOwner) completionOwner.completionTail = tail
    else sqliteTxTail = tail
  }

  const hold = (pending: PromiseLike<unknown>): void => {
    const release = (): void => {
      if (tailNow() === tail)
        setTail(undefined)
    }
    const tail: Promise<void> = Promise.resolve(pending).then(release, release)
    setTail(tail)
  }

  const writeOwner: SqliteTransactionOwner = { parent: completionOwner, accepting: true, transactions: 0 }
  const result = ahead.then(() => sqliteTxOwner.run(writeOwner, () => settle(function* (): Generator<unknown, T, unknown> {
    try {
      return (yield* wait(run())) as T
    }
    finally {
      writeOwner.accepting = false
      if (writeOwner.completionTail)
        yield* wait(writeOwner.completionTail)
    }
  })))
  hold(result)
  return result as T
}

function resolveUnserializedTransaction(instance: RawQueryBuilder): RawQueryBuilder['transaction'] {
  return unserializedSqliteTransactions.get(instance) ?? (instance.transaction as RawQueryBuilder['transaction'])
}

function applySqliteTransactionSerialization(instance: RawQueryBuilder): void {
  // Patch the instance's own property (not the proxy) so internal callers
  // like `transactional()` — which invokes `this.transaction(...)` — are
  // serialized too.
  const original = (instance.transaction as (...args: unknown[]) => unknown).bind(instance)
  unserializedSqliteTransactions.set(instance, original as RawQueryBuilder['transaction'])
  ;(instance).transaction = ((...args: unknown[]) =>
    serializeSqliteTransaction((isOuter) => {
      if (!isOuter)
        return original(...args)

      clearStraySqliteTransaction()

      let targetInstance = instance
      let targetTransaction = original

      // A previous transaction may have reset the shared SQLite handle while
      // this call was queued behind it. Re-acquire the live builder instead of
      // running against the retired connection.
      if (targetInstance !== _dbInstance) {
        targetInstance = getDb()
        targetTransaction = resolveUnserializedTransaction(targetInstance) as (...args: unknown[]) => unknown
      }

      if (isLocalSqliteDialect()) {
        const sqliteDb = inspectSqliteDatabase(targetInstance)

        if (sqliteDb?.inTransaction) {
          const wasReset = recoverLeakedSqliteTransaction({
            kind: 'leaked-before-transaction',
            database: sqliteDb,
            resetConnection: resetDatabaseConnection,
          })

          if (wasReset) {
            targetInstance = getDb()
            targetTransaction = resolveUnserializedTransaction(targetInstance) as (...args: unknown[]) => unknown
          }
        }
      }

      const result = targetTransaction(...args)

      if (isPromise(result) && isLocalSqliteDialect()) {
        const stopWatchdog = startLongSqliteTransactionWatchdog(() => queuedSqliteTransactions)
        void Promise.resolve(result).then(stopWatchdog, stopWatchdog)
      }

      return result
    })) as RawQueryBuilder['transaction']
}

/**
 * Open the after-commit dispatch scope for every `db.transaction()` call.
 *
 * `runInTransactionScope` is what `isInTransaction()` and
 * `enqueueAfterCommit()` read, and it was only ever opened by
 * `@stacksjs/orm`'s `transaction()`. The raw builder's own
 * `db.transaction()` got SQLite serialization and replica routing but not
 * this - so a `job(...).dispatch()` inside its callback saw
 * `isInTransaction() === false` and dispatched immediately instead of
 * buffering until commit (stacksjs/stacks#2539).
 *
 * That is not merely early. A rollback then leaves the side effect done: the
 * row can roll back with the shared SQLite connection, but a Redis push or an
 * HTTP call cannot, which is exactly what after-commit buffering exists to
 * prevent. The queue's own comments describe `db.transaction(...)` as
 * activating it.
 *
 * Applied BEFORE the routing patch, so routing stays the outermost wrapper as
 * documented below and the buffered callbacks flush while the routing context
 * is still open. Flushing outside it would send an after-commit read to a
 * replica, which can lag the commit that callback is predicated on.
 *
 * The ORM delegates here so this wrapper alone owns completion. Nested calls
 * share the buffer. Each callback handle is instrumented too, since
 * bun-query-builder creates a new builder for nested transactions/savepoints.
 */
const dispatchScopedBuilders = new WeakSet<object>()

interface TransactionConnectionScope {
  connection: RawQueryBuilder
  parent?: TransactionConnectionScope
  active: boolean
  nested: boolean
}

const transactionConnection = new AsyncLocalStorage<TransactionConnectionScope>()

function activeTransactionConnection(): RawQueryBuilder | undefined {
  const scope = transactionConnection.getStore()
  if (!scope) return

  assertTransactionConnection(scope)
  return scope.connection
}

/**
 * Require a live native transaction owner before registering non-SQL work.
 * Uses the same closed-callback and overlapping-savepoint checks as `db`.
 * This checks ownership only; callers retain their own domain/scope validation.
 */
export function assertActiveTransaction(): void {
  if (!activeTransactionConnection())
    throw new Error('An active database transaction is required.')
}

function assertTransactionConnection(scope: TransactionConnectionScope): void {
  for (let owner: TransactionConnectionScope | undefined = scope; owner; owner = owner.parent) {
    if (!owner.active)
      throw new Error('Database work cannot continue from a closed transaction callback.')
  }

  // Sibling savepoints share one connection, not independent transactions.
  // Reject overlap rather than let one rollback erase another caller's work.
  if (scope.nested)
    throw new Error('Await the active nested transaction before issuing more database work.')
}

/** Check retained fluent/lazy statements when invoked, not only when built. */
function guardTransactionQuery<T>(value: T): T {
  const scope = transactionConnection.getStore()
  if (!scope || !value || typeof value !== 'object' || typeof (value as { execute?: unknown }).execute !== 'function')
    return value

  const wrappers = new WeakMap<object, object>()
  const wrap = (target: object): object => {
    const cached = wrappers.get(target)
    if (cached) return cached

    const proxy = new Proxy(target, {
      get(object, property) {
        const member = Reflect.get(object, property, object)
        if (typeof member !== 'function') return member

        return (...args: unknown[]) => {
          assertTransactionConnection(scope)
          if (transactionConnection.getStore() !== scope)
            throw new Error('A transaction query must execute in the callback that created it.')

          // Fluent helpers pass their raw builder to callbacks (tap, when,
          // pipe, $call). Keep that escape hatch inside the same ownership.
          const guardedArgs = args.map(arg => typeof arg === 'function'
            ? function (this: unknown, ...values: unknown[]) {
                return Reflect.apply(arg, this, values.map(value => value && typeof value === 'object'
                  && typeof Reflect.get(value, 'execute') === 'function' ? wrap(value) : value))
              }
            : arg)
          const result = Reflect.apply(member, object, guardedArgs)
          if (result === object) return proxy

          if (result && typeof result === 'object' && !isPromise(result)
            && (typeof Reflect.get(result, 'execute') === 'function' || typeof Reflect.get(result, 'next') === 'function'))
            return wrap(result)

          return result
        }
      },
    })
    wrappers.set(target, proxy)
    return proxy
  }
  return wrap(value) as T
}

function applyTransactionDispatchScope(instance: RawQueryBuilder): void {
  if (dispatchScopedBuilders.has(instance))
    return

  dispatchScopedBuilders.add(instance)

  let defaultOptions: NonNullable<Parameters<RawQueryBuilder['transaction']>[1]> = {}
  const setDefaults = instance.setTransactionDefaults.bind(instance)
  instance.setTransactionDefaults = (defaults) => {
    setDefaults(defaults)
    defaultOptions = { ...defaultOptions, ...defaults }
  }

  for (const method of ['transaction', 'savepoint'] as const) {
    const original = instance[method].bind(instance) as RawQueryBuilder['transaction']
    instance[method] = ((callback: (tx: RawQueryBuilder) => unknown, options?: Parameters<RawQueryBuilder['transaction']>[1]) => {
      const active = activeTransactionConnection()
      // Retained db.transaction functions and pre-created transactional()
      // helpers must resolve the connection at invocation, not capture root.
      if (active && active !== instance)
        return (active[method] as (...args: unknown[]) => unknown)(callback, options)

      const parent = transactionConnection.getStore()
      const effectiveOptions = { ...defaultOptions, ...options }
      const afterCommit = method === 'transaction' ? effectiveOptions.afterCommit : undefined
      // Upstream invokes these synchronous observers after rollback, before
      // original() settles. Their parent connection is usable at that point.
      const parentObserver = <TArgs extends unknown[]>(listener?: (...args: TArgs) => void) => listener
        ? (...args: TArgs) => {
            const nested = parent?.nested
            if (parent) parent.nested = false
            try { listener(...args) }
            finally { if (parent) parent.nested = nested! }
          }
        : undefined
      // Written to answer where it is called: a callback that does commits in
      // place, and its after-commit work has run by the next line. A callback
      // that has to wait makes the whole of this a promise, as it always was.
      return settle(function* (): Generator<unknown, unknown, unknown> {
        const result = yield* wait(runInTransactionScope(runAttempt => settle(function* (): Generator<unknown, unknown, unknown> {
          const owner = sqliteTxOwner.getStore()
          if (owner) owner.transactions++
          if (parent) parent.nested = true
          try {
            // bun-query-builder runs the callback in the async context
            // `transaction()` was called from, even when a pooled driver
            // starts it from another, and adds the scope that puts model
            // writes in the transaction. Binding it here as well restored the
            // context from before that scope, so `User.update()` inside the
            // callback stayed outside the transaction (stacksjs/stacks#3269).
            // The builder is handed this wrapper, not the caller's callback,
            // so it is told here what it could otherwise see for itself:
            // whether that callback is `async` and will hold the transaction
            // open across an `await`.
            let callbackCompleted = false
            let commitFailed = false
            const runCallback = standingFor((tx: RawQueryBuilder) => runAttempt(() => {
              callbackCompleted = false
              applyTransactionDispatchScope(tx)
              const scope: TransactionConnectionScope = { connection: tx, parent, active: true, nested: false }
              return transactionConnection.run(scope, () => settle(function* (): Generator<unknown, unknown, unknown> {
                try {
                  const value = yield* wait(callback(tx))
                  callbackCompleted = true
                  return value
                }
                finally { scope.active = false }
              }))
            }), callback)
            const guardOuterSqliteAfterTransaction = (threw: boolean): void => {
              if (parent || method !== 'transaction' || !isLocalSqliteDialect())
                return

              if (threw && callbackCompleted)
                commitFailed = true
              const sqliteDb = inspectSqliteDatabase(instance)
              if (!sqliteDb)
                return

              if (sqliteDb.inTransaction) {
                recoverLeakedSqliteTransaction({
                  kind: 'leaked-after-transaction',
                  database: sqliteDb,
                  resetConnection: resetDatabaseConnection,
                  resetAfterRollback: true,
                })
              }
              else if (commitFailed) {
                recoverFailedSqliteCommit({
                  database: sqliteDb,
                  resetConnection: resetDatabaseConnection,
                })
              }
            }
            const wrappedRetry = parentObserver(effectiveOptions.onRetry)
            const onRetry = method === 'transaction'
              ? (...retryArgs: Parameters<NonNullable<typeof effectiveOptions.onRetry>>) => {
                  if (callbackCompleted) {
                    commitFailed = true
                    callbackCompleted = false
                  }

                  wrappedRetry?.(...retryArgs)
                }
              : undefined

            try {
              const value = yield* wait((original as (...args: unknown[]) => unknown)(runCallback, method === 'transaction' ? {
                ...options,
                afterCommit: undefined,
                onRollback: parentObserver(effectiveOptions.onRollback),
                afterRollback: parentObserver(effectiveOptions.afterRollback),
                onRetry,
              } : options))
              guardOuterSqliteAfterTransaction(false)
              return value
            }
            catch (error) {
              guardOuterSqliteAfterTransaction(true)
              throw error
            }
          }
          finally {
            if (parent) parent.nested = false
            if (owner) owner.transactions--
          }
        })))
        // Observer failures happen after the real commit. They must not make
        // the dispatch scope discard work or make the driver retry that commit.
        yield* wait(afterCommit?.())
        return result
      })
    }) as RawQueryBuilder['transaction']
  }
}

/**
 * Mark the routing context as "inside a transaction" for the duration of
 * every `db.transaction()` call.
 *
 * Without this, rule 2 in `./replicas` could not be enforced: a SELECT
 * issued inside a transaction callback would look like any other read and
 * could be routed to a replica, where it would miss the transaction's own
 * uncommitted writes and run outside its isolation entirely.
 *
 * Patched onto the instance's own property rather than a wrapper object so
 * internal callers reach it too — `transactional()` invokes
 * `this.transaction(...)`, which would bypass a wrapper.
 */
function applyTransactionRoutingContext(instance: RawQueryBuilder): void {
  const original = (instance.transaction as (...args: unknown[]) => unknown).bind(instance)
  ;(instance).transaction = ((...args: unknown[]) =>
    withTransactionContext(() => original(...args))) as RawQueryBuilder['transaction']
}

const connectionScopes = new WeakMap<object, object>()

/** Opaque identity for connection-local setup. A reset or transaction gets its own scope. */
export function databaseConnectionScope(): object {
  const instance = getDb()
  let scope = connectionScopes.get(instance)

  if (!scope) {
    scope = Object.freeze({})
    connectionScopes.set(instance, scope)
  }

  return scope
}

function getDb(): ReturnType<typeof createQueryBuilder> {
  if (_databaseClosePromise)
    throw new Error('Database connections are shutting down')

  const active = activeTransactionConnection()
  if (active) return active

  if (_dbInstance && isLocalSqliteDialect()) {
    const sqliteDb = inspectSqliteDatabase(_dbInstance)

    if (sqliteDb) {
      checkStraySqliteTransaction(_dbInstance, sqliteDb, {
        isTransactionActive: () => activeSqliteOuterTransactions > 0 || sqliteTxTail !== undefined,
        isCurrentInstance: inst => _dbInstance === inst,
        resetConnection: resetDatabaseConnection,
      })
    }
  }

  if (!_dbInstance) {
    // The config is not set again here. Module load and every config reload
    // (initializeDbConfig) already set it, so setting it here only replaced a
    // query-builder config the application chose after that with the one
    // DB_CONNECTION names: the generated routes then wrote to SQLite while the
    // live connection was MySQL.
    // stacksjs/stacks#1951 — the wrapped createQueryBuilder applies the
    // sqlite bootstrap pragmas to the freshly captured connection, so every
    // instance recreation (config reload nulls `_dbInstance`, and a config
    // change can swap bun-query-builder's signature-keyed singleton) is
    // re-bootstrapped without an explicit call here.
    ensureQueryBuilderBootstrapped()
    assertDatabaseTls()
    _dbInstance = createQueryBuilder()
    applyTransactionDispatchScope(_dbInstance)
    // stacksjs/stacks#1953 — re-applied on every instance recreation
    // (config reload nulls `_dbInstance`). Pragmas themselves are applied
    // inside the wrapped createQueryBuilder (#1951), so only the
    // transaction serialization patch is needed here. It must surround the
    // completion wrapper too: observers and queued effects use the same
    // SQLite connection and must not land inside another caller's transaction.
    if (getDialect() === 'sqlite')
      applySqliteTransactionSerialization(_dbInstance)
    // Applied after the sqlite patch so the routing context is the
    // outermost wrapper — a read issued while queued behind another
    // transaction is then treated as in-transaction and stays on the
    // primary, which is the conservative direction to be wrong in.
    applyTransactionRoutingContext(_dbInstance)
  }

  return _dbInstance
}

/**
 * Query builders bound to a replica, keyed by the full resolved connection
 * identity so per-replica credential overrides cannot reuse the wrong pool.
 *
 * Cached because a builder owns a connection pool — rebuilding one per
 * read would open a fresh pool on every SELECT. Cleared alongside
 * `_dbInstance` whenever the config changes, so a reconfigured replica
 * list cannot keep serving reads from the old hosts.
 */
let _replicaInstances = new Map<string, ReturnType<typeof createQueryBuilder>>()
let _databaseClosePromise: Promise<void> | null = null
const _retiredConnectionClosures: PendingDatabaseConnectionClosures = new Set()

/**
 * Discard every cached database client after the underlying query-builder
 * connection is reset.
 *
 * The Stacks `db` proxy caches a query-builder instance, while
 * bun-query-builder separately caches the SQL connection captured by that
 * instance. Resetting only the lower cache leaves the proxy pointing at a
 * closed SQLite handle. Migration flows reconfigure the lower layer between
 * reset and replay, so both caches must be invalidated as one operation.
 */
export function resetDatabaseConnection(): void {
  clearStraySqliteTransaction()
  const connections = [
    ...(_dbInstance ? [_dbInstance] : []),
    ..._replicaInstances.values(),
  ]
  if (connections.length > 0)
    retireDatabaseConnections(_retiredConnectionClosures, connections, error => console.error(`[database] Failed to close retired connection: ${(error as Error).message}`))
  resetQueryBuilderConnection()
  lastGeneralSqliteStatement = undefined
  lastParameterizedSqliteSelect = undefined
  lastUnparameterizedSqliteSelect = undefined
  _dbInstance = null
  _replicaInstances = new Map()
}

/**
 * Close every framework-owned database pool and wait until it has drained.
 *
 * Unlike resetDatabaseConnection(), this is a shutdown boundary. New queries
 * are rejected while the cached primary and replica builders close so they
 * cannot attach themselves to a pool that is already draining.
 */
export function closeDatabaseConnection(): Promise<void> {
  if (_databaseClosePromise)
    return _databaseClosePromise

  clearStraySqliteTransaction()
  const connections = [
    ...(_dbInstance ? [_dbInstance] : []),
    ..._replicaInstances.values(),
  ]
  _dbInstance = null
  _replicaInstances = new Map()
  lastGeneralSqliteStatement = undefined
  lastParameterizedSqliteSelect = undefined
  lastUnparameterizedSqliteSelect = undefined

  const closing = (async () => {
    try {
      await Promise.all([
        closeDatabaseConnectionsAndPending(connections, _retiredConnectionClosures),
        closeNamedConnections(),
      ])
    }
    finally {
      // The builders above own the same primary SQL pool cached by upstream.
      // Clear that lower cache only after close() has finished so its lazy
      // proxy cannot create and close a replacement connection by mistake.
      resetQueryBuilderConnection()
    }
  })()

  _databaseClosePromise = closing
  void closing.then(
    () => {
      if (_databaseClosePromise === closing)
        _databaseClosePromise = null
    },
    () => {
      if (_databaseClosePromise === closing)
        _databaseClosePromise = null
    },
  )
  return closing
}

/**
 * Build (or reuse) a query builder pointed at `replica`.
 *
 * The builder is created with an injected `SQL` connection, which is the
 * seam bun-query-builder provides for exactly this: the process-wide
 * config still supplies the dialect and rendering rules — correct, since a
 * replica runs the same engine as its primary — while the connection
 * itself points somewhere else.
 */
function getReplicaDb(replica: ReplicaConfig): ReturnType<typeof createQueryBuilder> {
  if (_databaseClosePromise)
    throw new Error('[database] Cannot open a replica connection while database connections are closing.')

  const primary = getDbConfig()
  const resolved = resolveReplicaConnection(replica, primary)
  const key = replicaConnectionKey(resolved)

  const cached = _replicaInstances.get(key)
  if (cached)
    return cached

  // The replica's own host decides its TLS: the rule is the primary's, and it
  // asks about each server (stacksjs/stacks#3616). Replicas used to connect
  // without TLS whatever DB_SSL said.
  const tls = connectionTls(resolved.host)
  if (tls.refusal)
    throw new Error(tls.refusal)

  const scheme = isMysqlWire(getDriver()) ? 'mysql' : 'postgres'
  const url = replicaConnectionUrl(scheme, resolved, tls.ssl)

  ensureQueryBuilderBootstrapped()
  const sql = new SQL(url, replicaSqlOptions(scheme, toBunPoolOptions(getPoolConfig()), resolved.database))
  const instance = createQueryBuilder({ sql })
  _replicaInstances.set(key, instance)
  return instance
}

/**
 * The builder a read should use right now.
 *
 * Falls back to the primary whenever routing is not permitted — no
 * replicas configured, auto-routing off, inside a transaction, or after a
 * write in this async context. See `./replicas` for why each of those
 * carve-outs exists.
 */
function getReadDb(): ReturnType<typeof createQueryBuilder> {
  const active = activeTransactionConnection()
  if (active) return active

  const replicas = getReplicas()
  if (replicas.length === 0)
    return getDb()

  const policy = getReadPolicy()

  if (!shouldRouteToReplica({ policy, replicas }))
    return getDb()

  const replica = selectReplica(replicas, policy.strategy)
  return replica ? getReplicaDb(replica) : getDb()
}

/**
 * Explicitly replica-routed handle: `db.read.selectFrom('users')`.
 *
 * Unlike automatic routing this ignores `reads.autoRoute` — asking for
 * `db.read` IS the statement that this particular query tolerates a stale
 * result. It still respects the transaction carve-out, because a read
 * inside a transaction must see that transaction's own writes no matter
 * how it was requested.
 */
function getExplicitReadDb(): ReturnType<typeof createQueryBuilder> {
  const active = activeTransactionConnection()
  if (active) return active

  const replicas = getReplicas()
  if (!replicas.length || contextInTransaction())
    return getDb()

  const replica = selectReplica(replicas, getReadPolicy().strategy)
  return replica ? getReplicaDb(replica) : getDb()
}

/** Statements that mutate, for the read-your-writes tracking in `./replicas`. */
const WRITE_ENTRY_POINTS = new Set([
  'insertInto',
  'updateTable',
  'deleteFrom',
  'create',
  'createMany',
  'insertOrIgnore',
  'insertGetId',
  'updateOrInsert',
  'upsert',
])

/** Reads that are candidates for replica routing. */
const READ_ENTRY_POINTS = new Set([
  'selectFrom',
  'selectFromSub',
  'select',
])

// Start config loading in the background
ensureConfigLoaded()

/**
 * What raw SQL answers: rows whose shape only the SQL knows.
 *
 * The query builder types `unsafe()` as `Promise<any>`, and at runtime it hands
 * back a Bun SQL statement that also has `.execute()`. Both halves are declared
 * here - and the rows are `Record<string, unknown>` rather than `any`, because
 * that is the truth about a hand-written `SELECT`: it has aliases this code
 * cannot see, and every column wants reading out.
 *
 * `any` was worse than useless here: it made `rows.map(row => …)` an implicit
 * any at every call site, which is the error `noImplicitAny` exists to raise.
 */
type UnsafeRow = Record<string, unknown>
type UnsafeReturn<TRow = UnsafeRow> = Promise<TRow[]> & {
  /** The rows, where the connection answers in place; a promise of them where it cannot. */
  execute: () => Promise<TRow[]>
  executeSync: () => TRow[]
}

/**
 * A raw result as the drivers actually hand it back.
 *
 * `UnsafeReturn` above says "the rows", and for most drivers that is true. Some
 * answer `{ rows: [...] }` and some answer nothing at all, which is why callers
 * across migrations, the query logger and the scheduler all write
 * `Array.isArray(r) ? r : (r?.rows ?? [])`. Behind a `(db)` that read
 * typechecked; without one the `.rows` branch narrows to `never`, because the
 * declared type admits only the array. This names the shape they handle.
 */
export type UnsafeRowsResult = UnsafeRow[] | { rows?: UnsafeRow[] } | undefined

/**
 * What a write statement run through `db.unsafe` resolves to.
 *
 * `UnsafeReturn` above describes a SELECT - the rows. An UPDATE, INSERT or
 * DELETE resolves to the driver's own result object instead, and every driver
 * spells the affected-row count differently.
 *
 * **Do not read the count off these fields yourself.** Use `mutationCount`
 * from `./affected-rows`. Hand-rolled readers here were wrong on two of three
 * dialects: `changes ?? rowCount` reads 0 on both PostgreSQL and MySQL, and
 * reading `count` before `affectedRows` reads 0 on MySQL.
 */
export interface DbWriteResult {
  /** bun:sqlite. */
  changes?: number
  numUpdatedRows?: number | bigint
  numAffectedRows?: number | bigint
  numDeletedRows?: number | bigint
  /** Bun's MySQL client sets the real count here. `null` on PostgreSQL. */
  affectedRows?: number | null
  /** Bun's PostgreSQL client sets the count here. Always `0` for a MySQL write. */
  count?: number | null
  rowsAffected?: number
  /** node-postgres. Bun's PostgreSQL client never sets it. */
  rowCount?: number
  lastInsertRowid?: number | bigint
  insertId?: number | bigint
  /**
   * Some drivers answer with an array of result rows rather than one object,
   * which is why callers probe `result[0]?.numUpdatedRows` alongside
   * `result.numUpdatedRows`. Both spellings are real, so both are described.
   */
  [index: number]: DbWriteResult | undefined
}

/**
 * Fluent chain returned by entry-point methods like `selectFrom`/`updateTable`.
 *
 * bun-query-builder marks legacy chain methods (e.g. `selectAll`, `whereILike`,
 * `selectAllRelations`) as optional in its declarations even though they're
 * always present at runtime. Re-typing them here avoids forcing every call
 * site to use `?.()` or `!` on the chain.
 *
 * **The chain carries its row type.** `TRow` comes from the augmented
 * `DatabaseSchema` that `buddy generate:db-types` writes, so
 * `db.selectFrom('users').executeTakeFirst()` answers a `users` row rather than
 * `any` - and `select(['id', 'handle'])` narrows it to those two columns.
 *
 * Every terminal used to be `Promise<any>`, and the cost was not theoretical:
 * an application on top of this ends up annotating every result `any` to say
 * what it already knows, which is a thousand places the compiler has been told
 * to stop looking. A row it cannot type is `Record<string, unknown>` instead -
 * still a value the caller has to narrow, but one narrowing it is checked.
 *
 * A join or an aliased select list widens the row to
 * `Record<string, unknown>`: the shape then depends on the aliases rather than
 * on any one table, and claiming otherwise would be worse than not knowing.
 */
/**
 * State the shape of rows this package knows and the query cannot.
 *
 * A raw query answers `Record<string, unknown>` when the table is not in the
 * generated `DatabaseSchema` - which is always true *inside* the framework,
 * because an application's schema does not exist at framework build time. The
 * package that ships the model does know the shape, and this is where that
 * knowledge is written down: once, at the boundary, named and greppable.
 *
 * It is an assertion, and deliberately an obvious one. What it replaces is a
 * `Promise<any>` that spread the same claim silently through every caller.
 *
 * Application code should not need it: `buddy generate:db-types` gives `db` the
 * real column types, and a row that arrives typed does not want asserting.
 */
export function asRows<TRow>(rows: ReadonlyArray<Record<string, unknown>>): TRow[] {
  return rows as unknown as TRow[]
}

/** The single-row form of {@link asRows}. */
export function asRow<TRow>(row: Record<string, unknown> | undefined): TRow | undefined {
  return row as unknown as TRow | undefined
}

/**
 * The keys a row type actually declares, or `never` for a loose record.
 *
 * `keyof Record<string, unknown>` is `string`, so a narrowing overload written
 * against it will happily accept *anything* as a column - including
 * `'menu_items.id as id'`, which then becomes a property name in the result
 * type. That is worse than not narrowing: the row type looks specific and every
 * key in it is fiction.
 */
export type KnownKeys<T> = string extends keyof T ? never : keyof T

/**
 * A value a write may put in a column besides its own type: SQL NULL, a
 * `Date` (bound as a timestamp), or a raw SQL fragment (`sql.raw(...)`,
 * `db.fn.now()`). A numeric column also takes a boolean: generated schemas type
 * a boolean column as `number` where the dialect stores it as 0/1, and every
 * driver binds `true`/`false` correctly.
 */
export type WriteValue = null | Date | { toSQL: unknown } | { readonly sql: unknown } | { raw: string }

/**
 * The row a write to `T` takes.
 *
 * One of the application's own tables - in the `DatabaseSchema` that
 * `buddy generate:db-types` writes from `app/Models` - takes its own columns,
 * each optional, each of its own type or a {@link WriteValue}. A misspelt or
 * removed column, or a string where the column is a number, then fails to
 * compile instead of failing at runtime (or succeeding against a database
 * whose column happens to be text).
 *
 * Any other table takes any object: tables outside every model, apps that
 * have not generated types, and the framework's own tables, whose generated
 * `FrameworkSchema` is not yet exact enough to hold writes to. `object` rather
 * than `Record<string, unknown>`, because an *interface* has no index signature
 * and is not assignable to the latter, and callers declaring their own row
 * shape pass exactly that.
 */
type KnownAppTable = (keyof ModelSchema & string) | (keyof DatabaseSchema & string)

type ExtraColumnsOf<T extends TableName> = T extends keyof DatabaseSchema
  ? Shape<DatabaseSchema[T]>
  : T extends keyof FrameworkSchema
    ? Shape<FrameworkSchema[T]>
    : Record<never, never>

type AppRowOf<T extends TableName> = T extends keyof ModelSchema
  ? Omit<ExtraColumnsOf<T>, keyof Shape<ModelSchema[T]>> & Shape<ModelSchema[T]>
  : T extends keyof DatabaseSchema
    ? Shape<DatabaseSchema[T]>
    : never

export type WriteOf<T extends TableName> = T extends KnownAppTable
  ? { [K in keyof AppRowOf<T>]?: AppRowOf<T>[K] | WriteValue | (AppRowOf<T>[K] extends number | null ? boolean : never) }
  : object

/**
 * Which verb started a chain, so its terminals can answer the right thing.
 *
 * `returning` is its own kind rather than a flag on the others: a mutation with
 * `RETURNING` answers rows, and that is the difference between reading
 * `rows[0].id` and reading a count.
 */
export type ChainKind = 'select' | 'insert' | 'update' | 'delete' | 'returning'

/** What `execute()` resolves to for each verb. */
export type ResultOf<TRow, TKind extends ChainKind> = TKind extends 'select' | 'returning'
  ? TRow[]
  : number

/**
 * What an insert reports when it was not asked to return rows.
 *
 * Every field optional and every one differently named, because drivers
 * disagree: Postgres answers a count, SQLite a `changes`, MySQL an `insertId`.
 * Typing this as the row - which is what the query builder's own declarations
 * do - is how framework code came to read `insertId` off a value that is not a
 * row and cannot have one.
 *
 * `returning(...)` is the way to get rows out of an insert, and it changes the
 * chain's kind so the types follow.
 */
export interface InsertReceipt {
  insertId?: number | bigint
  numInsertedOrUpdatedRows?: number | bigint
  numAffectedRows?: number | bigint
  affectedRows?: number
  changes?: number
}

/**
 * What `executeTakeFirst()` resolves to for each verb.
 *
 * The counts are *required*, because the runtime always sets them: an update
 * that changed nothing answers `{ numUpdatedRows: 0 }`. Declaring them optional
 * would make every caller write `?? 0` for a case that cannot happen.
 */
export type FirstOf<TRow, TKind extends ChainKind> = TKind extends 'select' | 'returning'
  ? TRow | undefined
  : TKind extends 'insert'
    ? InsertReceipt | undefined
    : TKind extends 'update'
      ? { numUpdatedRows: number }
      : { numDeletedRows: number }

export interface SubqueryLike {
  toSQL: () => string
}

type KeysOfRow<TRow> = TRow extends unknown ? KnownKeys<TRow> & string : never
type ColumnValueOf<TRow, K extends string> = TRow extends unknown ? (K extends keyof TRow ? TRow[K] : never) : never
type ChainColumn<TRow> = [KeysOfRow<TRow>] extends [never] ? string : KeysOfRow<TRow> | `${string}.${string}`

type WhereOperator = import('./types').ExpressionOperator | 'IN' | 'NOT IN' | 'IS' | 'IS NOT' | 'LIKE' | 'NOT LIKE' | 'ILIKE' | 'NOT ILIKE'
type WhereRawValue = import('./types').Sql | import('./types').ColumnRef | { raw: string } | { toSQL: unknown } | { readonly sql: unknown }
type WhereValueOf<TVal> = TVal | (TVal extends number | null ? boolean : never) | Date | WhereRawValue | null
type WhereConditionObject<TRow> = [KeysOfRow<TRow>] extends [never]
  ? Record<string, unknown>
  : Partial<{ [K in KeysOfRow<TRow>]: WhereValueOf<ColumnValueOf<TRow, K>> }>
type QualifiedOrRawColumn<TRow> = [KeysOfRow<TRow>] extends [never]
  ? string | WhereRawValue
  : `${string}.${string}` | WhereRawValue

type NarrowNotNullRow<TRow, K extends string> =
  [KnownKeys<TRow>] extends [never]
    ? TRow
    : K extends keyof TRow
      ? { [P in keyof TRow]: P extends K ? NonNullable<TRow[P]> : TRow[P] }
      : TRow

type IsLiteralString<S> = [S] extends [never]
  ? false
  : [S] extends [string]
    ? ([string] extends [S] ? false : true)
    : false

type ExtractAliasFromSelect<S extends string> =
  S extends `${string} as ${infer Alias}`
    ? Alias
    : S extends `${string} AS ${infer Alias}`
      ? Alias
      : never

type ExtractSourceFromSelect<S extends string> =
  S extends `${infer Source} as ${string}`
    ? Source
    : S extends `${infer Source} AS ${string}`
      ? Source
      : never

type SelectItemRow<TRow, TItem> =
  TItem extends import('./types').AggregateExpression<infer A extends string | undefined, infer V>
    ? IsLiteralString<A> extends true
      ? Record<A & string, V>
      : Record<string, unknown>
    : TItem extends import('./types').Sql<infer A extends string | undefined>
      ? IsLiteralString<A> extends true
        ? Record<A & string, unknown>
        : Record<string, unknown>
      : TItem extends KnownKeys<TRow> & string
        ? IsLiteralString<TItem> extends true
          ? Pick<TRow, TItem>
          : Record<string, unknown>
        : TItem extends string
          ? IsLiteralString<ExtractAliasFromSelect<TItem>> extends true
            ? Record<
                ExtractAliasFromSelect<TItem>,
                ExtractSourceFromSelect<TItem> extends KnownKeys<TRow> & string
                  ? TRow[ExtractSourceFromSelect<TItem>]
                  : unknown
              >
            : Record<string, unknown>
          : Record<string, unknown>

type UnionToIntersection<U> = (U extends unknown ? (arg: U) => void : never) extends (arg: infer I) => void ? I : never
type PrettifyRow<T> = { [K in keyof T]: T[K] } & {}

type SelectTupleRow<TRow, TItems extends readonly unknown[]> =
  TItems extends readonly []
    ? Record<string, unknown>
    : number extends TItems['length']
      ? Record<string, unknown>
      : PrettifyRow<UnionToIntersection<SelectItemRow<TRow, TItems[number]>>>

type SelectableElement = string | import('./types').AggregateExpression | import('./types').Sql

export interface BaseFluentChain<
  TRow = Record<string, unknown>,
  TKind extends ChainKind = 'select',
  TWrite = object,
  TTableRow = TRow,
> {
  where(callback: (eb: import('./types').StacksExpressionBuilder) => unknown): FluentChain<TRow, TKind, TWrite, TTableRow>
  where(raw: WhereRawValue): FluentChain<TRow, TKind, TWrite, TTableRow>
  where(conditions: WhereConditionObject<TTableRow>): FluentChain<TRow, TKind, TWrite, TTableRow>
  where<K extends KeysOfRow<TTableRow>>(column: K, op: 'in' | 'not in' | 'IN' | 'NOT IN', values: ReadonlyArray<WhereValueOf<ColumnValueOf<TTableRow, K>>> | SubqueryLike): FluentChain<TRow, TKind, TWrite, TTableRow>
  where<K extends KeysOfRow<TTableRow>>(column: K, op: Exclude<WhereOperator, 'in' | 'not in' | 'IN' | 'NOT IN'>, value: WhereValueOf<ColumnValueOf<TTableRow, K>>): FluentChain<TRow, TKind, TWrite, TTableRow>
  where<K extends KeysOfRow<TTableRow>>(column: K, value: WhereValueOf<ColumnValueOf<TTableRow, K>>): FluentChain<TRow, TKind, TWrite, TTableRow>
  where(column: QualifiedOrRawColumn<TTableRow>, op: WhereOperator, value: unknown): FluentChain<TRow, TKind, TWrite, TTableRow>
  where(column: QualifiedOrRawColumn<TTableRow>, value: unknown): FluentChain<TRow, TKind, TWrite, TTableRow>
  whereNull: (column: ChainColumn<TTableRow>) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereNotNull: <K extends ChainColumn<TTableRow>>(column: K) => FluentChain<NarrowNotNullRow<TRow, K>, TKind, TWrite, TTableRow>
  whereIn: {
    <K extends KeysOfRow<TTableRow>>(column: K, values: ReadonlyArray<WhereValueOf<ColumnValueOf<TTableRow, K>>> | SubqueryLike): FluentChain<TRow, TKind, TWrite, TTableRow>
    (column: QualifiedOrRawColumn<TTableRow>, values: ReadonlyArray<unknown> | SubqueryLike): FluentChain<TRow, TKind, TWrite, TTableRow>
  }
  whereNotIn: {
    <K extends KeysOfRow<TTableRow>>(column: K, values: ReadonlyArray<WhereValueOf<ColumnValueOf<TTableRow, K>>> | SubqueryLike): FluentChain<TRow, TKind, TWrite, TTableRow>
    (column: QualifiedOrRawColumn<TTableRow>, values: ReadonlyArray<unknown> | SubqueryLike): FluentChain<TRow, TKind, TWrite, TTableRow>
  }
  whereLike: (column: ChainColumn<TTableRow>, pattern: string, caseSensitive?: boolean) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereNotLike: (column: ChainColumn<TTableRow>, pattern: string, caseSensitive?: boolean) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereILike: (column: ChainColumn<TTableRow>, pattern: string) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereNotILike: (column: ChainColumn<TTableRow>, pattern: string) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereBetween: {
    <K extends KeysOfRow<TTableRow>>(column: K, range: readonly [WhereValueOf<ColumnValueOf<TTableRow, K>>, WhereValueOf<ColumnValueOf<TTableRow, K>>]): FluentChain<TRow, TKind, TWrite, TTableRow>
    (column: QualifiedOrRawColumn<TTableRow>, range: readonly [unknown, unknown]): FluentChain<TRow, TKind, TWrite, TTableRow>
  }
  whereNotBetween: {
    <K extends KeysOfRow<TTableRow>>(column: K, range: readonly [WhereValueOf<ColumnValueOf<TTableRow, K>>, WhereValueOf<ColumnValueOf<TTableRow, K>>]): FluentChain<TRow, TKind, TWrite, TTableRow>
    (column: QualifiedOrRawColumn<TTableRow>, range: readonly [unknown, unknown]): FluentChain<TRow, TKind, TWrite, TTableRow>
  }
  whereRaw: (sql: string | WhereRawValue, bindings?: readonly unknown[], ...rest: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereColumn: (left: ChainColumn<TTableRow>, op: import('./types').ExpressionOperator, right: ChainColumn<TTableRow>) => FluentChain<TRow, TKind, TWrite, TTableRow>
  orWhere: {
    (callback: (eb: import('./types').StacksExpressionBuilder) => unknown): FluentChain<TRow, TKind, TWrite, TTableRow>
    (conditions: WhereConditionObject<TTableRow>): FluentChain<TRow, TKind, TWrite, TTableRow>
    <K extends KeysOfRow<TTableRow>>(column: K, op: 'in' | 'not in' | 'IN' | 'NOT IN', values: ReadonlyArray<WhereValueOf<ColumnValueOf<TTableRow, K>>> | SubqueryLike): FluentChain<TRow, TKind, TWrite, TTableRow>
    <K extends KeysOfRow<TTableRow>>(column: K, op: Exclude<WhereOperator, 'in' | 'not in' | 'IN' | 'NOT IN'>, value: WhereValueOf<ColumnValueOf<TTableRow, K>>): FluentChain<TRow, TKind, TWrite, TTableRow>
    <K extends KeysOfRow<TTableRow>>(column: K, value: WhereValueOf<ColumnValueOf<TTableRow, K>>): FluentChain<TRow, TKind, TWrite, TTableRow>
    (column: QualifiedOrRawColumn<TTableRow>, op: WhereOperator, value: unknown): FluentChain<TRow, TKind, TWrite, TTableRow>
    (column: QualifiedOrRawColumn<TTableRow>, value: unknown): FluentChain<TRow, TKind, TWrite, TTableRow>
  }
  orWhereNull: (column: ChainColumn<TTableRow>) => FluentChain<TRow, TKind, TWrite, TTableRow>
  orWhereNotNull: (column: ChainColumn<TTableRow>) => FluentChain<TRow, TKind, TWrite, TTableRow>
  orWhereIn: {
    <K extends KeysOfRow<TTableRow>>(column: K, values: ReadonlyArray<WhereValueOf<ColumnValueOf<TTableRow, K>>> | SubqueryLike): FluentChain<TRow, TKind, TWrite, TTableRow>
    (column: QualifiedOrRawColumn<TTableRow>, values: ReadonlyArray<unknown> | SubqueryLike): FluentChain<TRow, TKind, TWrite, TTableRow>
  }
  orWhereNotIn: {
    <K extends KeysOfRow<TTableRow>>(column: K, values: ReadonlyArray<WhereValueOf<ColumnValueOf<TTableRow, K>>> | SubqueryLike): FluentChain<TRow, TKind, TWrite, TTableRow>
    (column: QualifiedOrRawColumn<TTableRow>, values: ReadonlyArray<unknown> | SubqueryLike): FluentChain<TRow, TKind, TWrite, TTableRow>
  }
  orWhereLike: (column: ChainColumn<TTableRow>, pattern: string, caseSensitive?: boolean) => FluentChain<TRow, TKind, TWrite, TTableRow>
  orWhereNotLike: (column: ChainColumn<TTableRow>, pattern: string, caseSensitive?: boolean) => FluentChain<TRow, TKind, TWrite, TTableRow>
  orWhereILike: (column: ChainColumn<TTableRow>, pattern: string) => FluentChain<TRow, TKind, TWrite, TTableRow>
  orWhereColumn: (left: ChainColumn<TTableRow>, op: import('./types').ExpressionOperator, right: ChainColumn<TTableRow>) => FluentChain<TRow, TKind, TWrite, TTableRow>
  andWhere: {
    (callback: (eb: import('./types').StacksExpressionBuilder) => unknown): FluentChain<TRow, TKind, TWrite, TTableRow>
    (conditions: WhereConditionObject<TTableRow>): FluentChain<TRow, TKind, TWrite, TTableRow>
    <K extends KeysOfRow<TTableRow>>(column: K, op: 'in' | 'not in' | 'IN' | 'NOT IN', values: ReadonlyArray<WhereValueOf<ColumnValueOf<TTableRow, K>>> | SubqueryLike): FluentChain<TRow, TKind, TWrite, TTableRow>
    <K extends KeysOfRow<TTableRow>>(column: K, op: Exclude<WhereOperator, 'in' | 'not in' | 'IN' | 'NOT IN'>, value: WhereValueOf<ColumnValueOf<TTableRow, K>>): FluentChain<TRow, TKind, TWrite, TTableRow>
    <K extends KeysOfRow<TTableRow>>(column: K, value: WhereValueOf<ColumnValueOf<TTableRow, K>>): FluentChain<TRow, TKind, TWrite, TTableRow>
    (column: QualifiedOrRawColumn<TTableRow>, op: WhereOperator, value: unknown): FluentChain<TRow, TKind, TWrite, TTableRow>
    (column: QualifiedOrRawColumn<TTableRow>, value: unknown): FluentChain<TRow, TKind, TWrite, TTableRow>
  }
  whereAny: {
    <K extends KeysOfRow<TTableRow>>(columns: readonly K[], op: WhereOperator, value: WhereValueOf<ColumnValueOf<TTableRow, K>> | ReadonlyArray<WhereValueOf<ColumnValueOf<TTableRow, K>>>): FluentChain<TRow, TKind, TWrite, TTableRow>
    <K extends KeysOfRow<TTableRow>>(columns: readonly K[], value: WhereValueOf<ColumnValueOf<TTableRow, K>>): FluentChain<TRow, TKind, TWrite, TTableRow>
    (columns: ReadonlyArray<QualifiedOrRawColumn<TTableRow>>, opOrValue: unknown, value?: unknown): FluentChain<TRow, TKind, TWrite, TTableRow>
  }
  whereAll: {
    <K extends KeysOfRow<TTableRow>>(columns: readonly K[], op: WhereOperator, value: WhereValueOf<ColumnValueOf<TTableRow, K>> | ReadonlyArray<WhereValueOf<ColumnValueOf<TTableRow, K>>>): FluentChain<TRow, TKind, TWrite, TTableRow>
    <K extends KeysOfRow<TTableRow>>(columns: readonly K[], value: WhereValueOf<ColumnValueOf<TTableRow, K>>): FluentChain<TRow, TKind, TWrite, TTableRow>
    (columns: ReadonlyArray<QualifiedOrRawColumn<TTableRow>>, opOrValue: unknown, value?: unknown): FluentChain<TRow, TKind, TWrite, TTableRow>
  }
  whereNone: {
    <K extends KeysOfRow<TTableRow>>(columns: readonly K[], op: WhereOperator, value: WhereValueOf<ColumnValueOf<TTableRow, K>> | ReadonlyArray<WhereValueOf<ColumnValueOf<TTableRow, K>>>): FluentChain<TRow, TKind, TWrite, TTableRow>
    <K extends KeysOfRow<TTableRow>>(columns: readonly K[], value: WhereValueOf<ColumnValueOf<TTableRow, K>>): FluentChain<TRow, TKind, TWrite, TTableRow>
    (columns: ReadonlyArray<QualifiedOrRawColumn<TTableRow>>, opOrValue: unknown, value?: unknown): FluentChain<TRow, TKind, TWrite, TTableRow>
  }
  having: {
    (callback: (eb: import('./types').StacksExpressionBuilder) => unknown): FluentChain<TRow, TKind, TWrite, TTableRow>
    <K extends KeysOfRow<TTableRow>>(column: K, op: WhereOperator, value: WhereValueOf<ColumnValueOf<TTableRow, K>>): FluentChain<TRow, TKind, TWrite, TTableRow>
    <K extends KeysOfRow<TTableRow>>(column: K, value: WhereValueOf<ColumnValueOf<TTableRow, K>>): FluentChain<TRow, TKind, TWrite, TTableRow>
    (expression: `${string}(${string})` | QualifiedOrRawColumn<TTableRow>, op: WhereOperator, value: unknown): FluentChain<TRow, TKind, TWrite, TTableRow>
    (expression: `${string}(${string})` | QualifiedOrRawColumn<TTableRow>, value: unknown): FluentChain<TRow, TKind, TWrite, TTableRow>
  }
  groupBy: (...columns: Array<ChainColumn<TTableRow> | KeysOfRow<TRow> | import('./types').Sql | import('./types').ColumnRef>) => FluentChain<TRow, TKind, TWrite, TTableRow>
  orderBy: (column: ChainColumn<TTableRow> | KeysOfRow<TRow> | import('./types').Sql | import('./types').ColumnRef, direction?: 'asc' | 'desc') => FluentChain<TRow, TKind, TWrite, TTableRow>
  limit: (n: number) => FluentChain<TRow, TKind, TWrite, TTableRow>
  offset: (n: number) => FluentChain<TRow, TKind, TWrite, TTableRow>
  select<K extends KnownKeys<TRow> & string>(column: K): FluentChain<Pick<TRow, K>, TKind, TWrite, TTableRow>
  select<K extends KnownKeys<TRow> & string>(columns: readonly K[]): FluentChain<Pick<TRow, K>, TKind, TWrite, TTableRow>
  select<TAlias extends string, TVal>(expr: import('./types').AggregateExpression<TAlias, TVal>): FluentChain<IsLiteralString<TAlias> extends true ? Record<TAlias, TVal> : Record<string, unknown>, TKind, TWrite, TTableRow>
  select<TAlias extends string>(expr: import('./types').Sql<TAlias>): FluentChain<IsLiteralString<TAlias> extends true ? Record<TAlias, unknown> : Record<string, unknown>, TKind, TWrite, TTableRow>
  select<const TItems extends readonly SelectableElement[]>(columns: TItems): FluentChain<SelectTupleRow<TRow, TItems>, TKind, TWrite, TTableRow>
  select(selection: ((eb: import('./types').StacksExpressionBuilder) => unknown) | ReadonlyArray<string | ((eb: import('./types').StacksExpressionBuilder) => unknown) | unknown>): FluentChain<Record<string, unknown>, TKind, TWrite, Record<string, unknown>>
  select(...args: unknown[]): FluentChain<Record<string, unknown>, TKind, TWrite, Record<string, unknown>>
  selectAll: () => FluentChain<TTableRow, TKind, TWrite, TTableRow>
  selectAllRelations: () => FluentChain<Record<string, unknown>, TKind, TWrite, TTableRow>
  selectRaw: (sql: string | WhereRawValue, bindings?: readonly unknown[], ...rest: unknown[]) => FluentChain<Record<string, unknown>, TKind, TWrite, Record<string, unknown>>
  distinct: () => FluentChain<TRow, TKind, TWrite, TTableRow>
  distinctOn: (...columns: ChainColumn<TTableRow>[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  innerJoin: (table: TableName, ...args: unknown[]) => FluentChain<Record<string, unknown>, TKind, TWrite, Record<string, unknown>>
  leftJoin: (table: TableName, ...args: unknown[]) => FluentChain<Record<string, unknown>, TKind, TWrite, Record<string, unknown>>
  rightJoin: (table: TableName, ...args: unknown[]) => FluentChain<Record<string, unknown>, TKind, TWrite, Record<string, unknown>>
  fullJoin: (table: TableName, ...args: unknown[]) => FluentChain<Record<string, unknown>, TKind, TWrite, Record<string, unknown>>
  crossJoin: (table: TableName, ...args: unknown[]) => FluentChain<Record<string, unknown>, TKind, TWrite, Record<string, unknown>>
  with: (...args: unknown[]) => FluentChain<Record<string, unknown>, TKind, TWrite, TTableRow>
  union: (...args: unknown[]) => FluentChain<Record<string, unknown>, TKind, TWrite, Record<string, unknown>>
  unionAll: (...args: unknown[]) => FluentChain<Record<string, unknown>, TKind, TWrite, Record<string, unknown>>
  values: (values: TWrite | ReadonlyArray<TWrite>) => FluentChain<TRow, TKind, TWrite, TTableRow>
  set: (values: TWrite) => FluentChain<TRow, TKind, TWrite, TTableRow>
  returning<K extends KnownKeys<TRow> & string>(column: K): FluentChain<Pick<TRow, K>, 'returning', TWrite, TTableRow>
  returning<K extends KnownKeys<TRow> & string>(columns: readonly K[]): FluentChain<Pick<TRow, K>, 'returning', TWrite, TTableRow>
  returning(...args: unknown[]): FluentChain<Record<string, unknown>, 'returning', TWrite, TTableRow>
  returningAll: () => FluentChain<TRow, 'returning', TWrite, TTableRow>
  onConflict: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  onDuplicateKeyUpdate: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  onConflictDoNothing: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  onDuplicateKeyIgnore: () => FluentChain<TRow, TKind, TWrite, TTableRow>
  forUpdate: () => FluentChain<TRow, TKind, TWrite, TTableRow>
  forShare: () => FluentChain<TRow, TKind, TWrite, TTableRow>
  toSQL: () => string
  execute: () => Promise<ResultOf<TRow, TKind>>
  /** SQLite fast path only. The same answer as `execute()`, kept for code written when that was a promise. */
  executeSync?: () => ResultOf<TRow, TKind>
  /** SQLite fast path only. Executes and returns the first row without an array. */
  executeTakeFirstSync?: () => FirstOf<TRow, TKind>
  executeTakeFirst: () => Promise<FirstOf<TRow, TKind>>
  executeTakeFirstOrThrow: () => Promise<NonNullable<FirstOf<TRow, TKind>>>
  pluck: {
    <K extends KnownKeys<TRow> & string>(column: K): TRow[K][]
    <K extends KnownKeys<TRow> & string, K2 extends KnownKeys<TRow> & string>(column: K, key: K2): Record<string, TRow[K]>
    (column: string): unknown[]
    (column: string, key: string): Record<string, unknown>
  }
  count: (column?: ChainColumn<TTableRow>) => number
  sum: (column: ChainColumn<TTableRow>) => number
  avg: (column: ChainColumn<TTableRow>) => number
  min: {
    <K extends KnownKeys<TRow> & string>(column: K): TRow[K] | null
    (column: string): unknown
  }
  max: {
    <K extends KnownKeys<TRow> & string>(column: K): TRow[K] | null
    (column: string): unknown
  }
  exists: () => boolean
  doesntExist: () => boolean
  $call: (callback: (query: FluentChain<TRow, TKind, TWrite, TTableRow>) => FluentChain<TRow, TKind, TWrite, TTableRow>) => FluentChain<TRow, TKind, TWrite, TTableRow>

  abort: (signal: AbortSignal) => FluentChain<TRow, TKind, TWrite, TTableRow>
  addSelect: {
    <K extends KeysOfRow<TTableRow>>(column: K): FluentChain<TRow & Pick<TTableRow, K>, TKind, TWrite, TTableRow>
    <K extends KeysOfRow<TTableRow>>(columns: readonly K[]): FluentChain<TRow & Pick<TTableRow, K>, TKind, TWrite, TTableRow>
    (...args: unknown[]): FluentChain<Record<string, unknown>, TKind, TWrite, TTableRow>
  }
  applyPivotColumns: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  cache: (ttlMs?: number) => FluentChain<TRow, TKind, TWrite, TTableRow>
  clone: () => FluentChain<TRow, TKind, TWrite, TTableRow>
  crossJoinSub: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  denseRank: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  doesntHave: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  dump: () => FluentChain<TRow, TKind, TWrite, TTableRow>
  forPage: (page: number, perPage: number) => FluentChain<TRow, TKind, TWrite, TTableRow>
  groupByRaw: (sql: string | WhereRawValue, bindings?: readonly unknown[], ...rest: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  has: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  havingRaw: (sql: string | WhereRawValue, bindings?: readonly unknown[], ...rest: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  inRandomOrder: () => FluentChain<TRow, TKind, TWrite, TTableRow>
  join: (table: TableName, ...args: unknown[]) => FluentChain<TRow, TKind, TWrite, Record<string, unknown>>
  joinSub: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, Record<string, unknown>>
  latest: (column?: ChainColumn<TTableRow>) => FluentChain<TRow, TKind, TWrite, TTableRow>
  leftJoinSub: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, Record<string, unknown>>
  lockForUpdate: () => FluentChain<TRow, TKind, TWrite, TTableRow>
  oldest: (column?: ChainColumn<TTableRow>) => FluentChain<TRow, TKind, TWrite, TTableRow>
  onlyTrashed: () => FluentChain<TRow, TKind, TWrite, TTableRow>
  orWhereBetween: {
    <K extends KeysOfRow<TTableRow>>(column: K, range: readonly [WhereValueOf<ColumnValueOf<TTableRow, K>>, WhereValueOf<ColumnValueOf<TTableRow, K>>]): FluentChain<TRow, TKind, TWrite, TTableRow>
    (column: QualifiedOrRawColumn<TTableRow>, range: readonly [unknown, unknown]): FluentChain<TRow, TKind, TWrite, TTableRow>
  }
  orWhereExists: (subquery: SubqueryLike | ((qb: FluentChain<TRow, TKind, TWrite, TTableRow>) => unknown)) => FluentChain<TRow, TKind, TWrite, TTableRow>
  orWhereGroup: (callback: (qb: FluentChain<TRow, TKind, TWrite, TTableRow>) => unknown) => FluentChain<TRow, TKind, TWrite, TTableRow>
  orWhereNested: (callback: (qb: FluentChain<TRow, TKind, TWrite, TTableRow>) => unknown) => FluentChain<TRow, TKind, TWrite, TTableRow>
  orWhereNotILike: (column: ChainColumn<TTableRow>, pattern: string) => FluentChain<TRow, TKind, TWrite, TTableRow>
  orWhereRaw: (sql: string | WhereRawValue, bindings?: readonly unknown[], ...rest: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  orderByDesc: (column: ChainColumn<TTableRow> | KeysOfRow<TRow>) => FluentChain<TRow, TKind, TWrite, TTableRow>
  orderByRaw: (sql: string | WhereRawValue, bindings?: readonly unknown[], ...rest: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  pipe: <R>(fn: (qb: FluentChain<TRow, TKind, TWrite, TTableRow>) => R) => R
  reorder: (column: ChainColumn<TTableRow> | KeysOfRow<TRow>, direction?: 'asc' | 'desc') => FluentChain<TRow, TKind, TWrite, TTableRow>
  rowNumber: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  scope: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  sharedLock: () => FluentChain<TRow, TKind, TWrite, TTableRow>
  tap: (fn: (qb: FluentChain<TRow, TKind, TWrite, TTableRow>) => unknown) => FluentChain<TRow, TKind, TWrite, TTableRow>
  unless: <TVal>(condition: TVal, then: (qb: FluentChain<TRow, TKind, TWrite, TTableRow>, value: TVal) => unknown, otherwise?: (qb: FluentChain<TRow, TKind, TWrite, TTableRow>, value: NonNullable<TVal>) => unknown) => FluentChain<TRow, TKind, TWrite, TTableRow>
  when: <TVal>(condition: TVal, then: (qb: FluentChain<TRow, TKind, TWrite, TTableRow>, value: NonNullable<TVal>) => unknown, otherwise?: (qb: FluentChain<TRow, TKind, TWrite, TTableRow>, value: TVal) => unknown) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereDate: (column: ChainColumn<TTableRow>, op: import('./types').ExpressionOperator, date: string | Date) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereDoesntHave: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereExists: (subquery: SubqueryLike | ((qb: FluentChain<TRow, TKind, TWrite, TTableRow>) => unknown)) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereGroup: (callback: (qb: FluentChain<TRow, TKind, TWrite, TTableRow>) => unknown) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereHas: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereJsonContains: (column: ChainColumn<TTableRow>, json: unknown) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereJsonContainsKey: (path: string) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereJsonDoesntContain: (column: ChainColumn<TTableRow>, json: unknown) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereJsonDoesntContainKey: (path: string) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereJsonLength: (column: ChainColumn<TTableRow>, op: import('./types').ExpressionOperator, length: number) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereJsonPath: (column: ChainColumn<TTableRow>, path: string, op: import('./types').ExpressionOperator, value: unknown) => FluentChain<TRow, TKind, TWrite, TTableRow>
  whereNested: (callback: (qb: FluentChain<TRow, TKind, TWrite, TTableRow>) => unknown) => FluentChain<TRow, TKind, TWrite, TTableRow>
  wherePivot: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  wherePivotIn: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  wherePivotNotIn: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  wherePivotNotNull: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  wherePivotNull: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  withAvg: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  withCTE: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  withCount: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  withExists: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  withMax: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  withMin: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  withPivot: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  withRecursive: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  withSum: (...args: unknown[]) => FluentChain<TRow, TKind, TWrite, TTableRow>
  withTimeout: (ms: number) => FluentChain<TRow, TKind, TWrite, TTableRow>
  withTrashed: () => FluentChain<TRow, TKind, TWrite, TTableRow>

  /* The terminals, which answer rows rather than a chain. */
  get: () => TRow[]
  first: () => TRow | undefined
  firstOrFail: () => TRow
  find: (id: number | string) => TRow | undefined
  findMany: (ids: Array<number | string>) => TRow[]
  findOrFail: (id: number | string) => TRow
  value: <K extends keyof TRow & string>(column: K) => TRow[K]
  lazy: () => AsyncIterable<TRow>
  lazyById: () => AsyncIterable<TRow>
  chunk: <R extends void | Promise<void>>(size: number, handler: (rows: TRow[]) => R) => R
  chunkById: <R extends void | Promise<void> = void>(size: number, column?: keyof TTableRow & string, handler?: (rows: TRow[]) => R) => R
  eachById: <R extends void | Promise<void> = void>(size: number, column?: keyof TTableRow & string, handler?: (row: TRow) => R) => R
  paginate: (perPage: number, page?: number, opts?: { tx?: { unsafe: (sql: string, params?: unknown[]) => unknown } }) => { data: TRow[], meta: { perPage: number, page: number, total: number, lastPage: number } }
  simplePaginate: (perPage: number, page?: number) => { data: TRow[], meta: { perPage: number, page: number, hasMore: boolean } }
  cursorPaginate: (perPage: number, cursor?: string | number, column?: ChainColumn<TTableRow>, direction?: 'asc' | 'desc') => { data: TRow[], meta: { perPage: number, nextCursor: string | number | null, prevCursor: string | number | null } }
  explain: () => Record<string, unknown>[]
  raw: () => unknown[][]
  toParams: () => unknown[]
  toText: () => string
  simple: () => unknown
  cancel: () => void
  dd: () => never
}

/** `created_at` -> `CreatedAt`, for the dynamic helper names below. */
type SnakeToPascal<S extends string> = S extends `${infer Head}_${infer Tail}`
  ? `${Capitalize<Head>}${SnakeToPascal<Tail>}`
  : Capitalize<S>

export type DynamicWhereMethods<TRow, TKind extends ChainKind = 'select', TWrite = object, TTableRow = TRow> = {
  [K in keyof TTableRow & string as `where${SnakeToPascal<K>}`]: (value: TTableRow[K]) => FluentChain<TRow, TKind, TWrite, TTableRow>
} & {
  [K in keyof TTableRow & string as `orWhere${SnakeToPascal<K>}`]: (value: TTableRow[K]) => FluentChain<TRow, TKind, TWrite, TTableRow>
} & {
  [K in keyof TTableRow & string as `andWhere${SnakeToPascal<K>}`]: (value: TTableRow[K]) => FluentChain<TRow, TKind, TWrite, TTableRow>
}

export type FluentChain<TRow = Record<string, unknown>, TKind extends ChainKind = 'select', TWrite = object, TTableRow = TRow>
  = BaseFluentChain<TRow, TKind, TWrite, TTableRow> & DynamicWhereMethods<TRow, TKind, TWrite, TTableRow>

type RawQueryBuilder = ReturnType<typeof createQueryBuilder>
type GenericPassthroughKeys =
  | 'configure'
  | 'commitDistributed'
  | 'rollbackDistributed'
  | 'setTransactionDefaults'
  | 'close'
  | 'listen'
  | 'unlisten'
  | 'notify'
  | 'copyTo'
  | 'copyFrom'
  | 'ping'
  | 'waitForReady'
  | 'sql'
  | 'raw'
  | 'simple'
  | 'file'

/**
 * Userland-augmentable table registry (stacksjs/stacks#1923).
 *
 * Empty by default — the framework can't know an app's tables at its
 * own build time. `buddy generate:types` walks `app/Models/*.ts` and
 * emits `database/types.d.ts` containing:
 *
 * ```ts
 * declare module '@stacksjs/database' {
 *   interface DatabaseSchema {
 *     court_houses: { columns: { id: number; name: string; ... } }
 *     judges:       { columns: { id: number; name: string; court_id: number; ... } }
 *   }
 * }
 * ```
 *
 * Once that file is loaded into the TS project, `db.selectFrom('co|')`
 * autocompletes to known table names. Apps without a generated file
 * still compile — the `(string & {})` branch on `TableName` keeps the
 * type as a literal-union+escape-hatch, so any string is accepted
 * but known keys are surfaced first by the language server.
 *
 * Declared in `./index.ts` so `declare module '@stacksjs/database'` merges
 * directly into the entry module.
 */

/**
 * Accept either a registered table name (from augmented
 * `DatabaseSchema`) for autocomplete, or any other string for apps
 * that haven't generated types yet / tables not in a model file.
 *
 * The `(string & {})` branch prevents TS from collapsing the union
 * back to `string` and losing the autocomplete narrowing — a
 * well-documented LiteralUnion trick.
 */
// eslint-disable-next-line ts/no-empty-object-type
export type TableName = KnownAppTable | (keyof FrameworkSchema & string) | (string & {})

/**
 * The row type of a registered table, or an unknown-valued record.
 *
 * A model-owned table is derived live from `defineModel()` through
 * `ModelSchema` with zero codegen; migration-only tables and extra SQL columns
 * come from `DatabaseSchema` (and `FrameworkSchema` for framework internals).
 * Unregistered tables answer `Record<string, unknown>`.
 */
export type RowOf<T extends TableName> = T extends KnownAppTable
  ? AppRowOf<T>
  : T extends keyof FrameworkSchema
    ? Shape<FrameworkSchema[T]>
    : Record<string, unknown>

/**
 * A generated entry, whichever of the two shapes it was written in.
 *
 * The app generator has emitted a flat column record for a while; the
 * `{ columns }` form is what the query builder's own schema type uses. Both are
 * accepted so an app does not have to regenerate to keep compiling.
 */
type Shape<T> = T extends { columns: infer C } ? C : T

/**
 * Schema-typed query/transaction executor accepted by helpers that work both
 * directly on `db` and inside `db.transaction(trx => ...)` / `transaction(trx => ...)`.
 */
export type DatabaseExecutor = Omit<Db, 'read' | 'primary' | 'connection'>
type TxDb = DatabaseExecutor

interface Db extends Pick<Required<RawQueryBuilder>, GenericPassthroughKeys> {
  fn: import('./types').ExpressionFunctions
  selectFrom: <T extends TableName>(table: T) => FluentChain<RowOf<T>, 'select'>
  insertInto: <T extends TableName>(table: T) => FluentChain<RowOf<T>, 'insert', WriteOf<T>>
  updateTable: <T extends TableName>(table: T) => FluentChain<RowOf<T>, 'update', WriteOf<T>>
  deleteFrom: <T extends TableName>(table: T) => FluentChain<RowOf<T>, 'delete'>
  table: <T extends TableName>(table: T) => FluentChain<RowOf<T>, 'select'>
  selectFromSub: (sub: unknown, alias: string) => FluentChain<Record<string, unknown>>
  select: {
    <T extends TableName, K extends KnownKeys<RowOf<T>> & string>(table: T, ...columns: K[]): FluentChain<Pick<RowOf<T>, K>, 'select'>
    <T extends TableName>(table: T, ...columns: string[]): FluentChain<Record<string, unknown>, 'select'>
  }
  unsafe: <TRow = UnsafeRow>(query: string, params?: unknown[]) => UnsafeReturn<TRow>
  /** Transactions preserve the full schema-typed `Db` handle on `tx`. */
  transaction: <T>(fn: (tx: TxDb) => T, options?: Parameters<RawQueryBuilder['transaction']>[1]) => T
  savepoint: <T>(fn: (sp: TxDb) => T) => T
  beginDistributed: <T>(name: string, fn: (tx: TxDb) => T) => T
  transactional: <TArgs extends unknown[], R>(fn: (tx: TxDb, ...args: TArgs) => R, options?: Parameters<RawQueryBuilder['transactional']>[1]) => (...args: TArgs) => R
  reserve: () => TxDb & { release: () => void }
  count: <T extends TableName>(table: T, column?: ChainColumn<RowOf<T>>) => number
  sum: <T extends TableName>(table: T, column: ChainColumn<RowOf<T>>) => number
  avg: <T extends TableName>(table: T, column: ChainColumn<RowOf<T>>) => number
  min: <T extends TableName, K extends ChainColumn<RowOf<T>>>(table: T, column: K) => (K extends keyof RowOf<T> ? RowOf<T>[K] : unknown) | null
  max: <T extends TableName, K extends ChainColumn<RowOf<T>>>(table: T, column: K) => (K extends keyof RowOf<T> ? RowOf<T>[K] : unknown) | null
  create: <T extends TableName>(table: T, values: WriteOf<T>) => RowOf<T>
  createMany: <T extends TableName>(table: T, rows: ReadonlyArray<WriteOf<T>>) => void
  insertOrIgnore: <T extends TableName>(table: T, values: WriteOf<T> | ReadonlyArray<WriteOf<T>>) => number
  insertGetId: <T extends TableName>(table: T, values: WriteOf<T>, idColumn?: ChainColumn<RowOf<T>>) => number | string
  updateOrInsert: <T extends TableName>(table: T, match: Partial<RowOf<T>>, values: WriteOf<T>) => boolean
  upsert: <T extends TableName>(table: T, rows: ReadonlyArray<WriteOf<T>>, conflictColumns: ReadonlyArray<ChainColumn<RowOf<T>>>, mergeColumns?: ReadonlyArray<ChainColumn<RowOf<T>>>) => number
  /**
   * Replica-routed handle. Reads issued through it go to a read replica
   * when one is configured, accepting replication lag in exchange for
   * taking load off the primary. Falls back to the primary when no
   * replicas are declared or inside a transaction.
   */
  read: TxDb
  /** Strongly consistent reads, still bound to the active transaction. */
  primary: TxDb
  /**
   * The query builder bound to a named connection from `config/database.ts`,
   * e.g. a read-only SQLite data file. See `./named-connections`.
   */
  connection: (name: DatabaseConnectionName) => TxDb
  /**
   * Programmatically prohibit (or re-enable) destructive database commands
   * such as `migrate:fresh`, `migrate:reset`, `db:wipe`, and destructive schema drops.
   */
  prohibitDestructiveCommands: (prohibit?: boolean) => void
  /** Whether destructive database commands are currently prohibited. */
  isDestructiveCommandsProhibited: () => boolean
  /** Execute a callback in dry-run pretend mode and return captured queries without mutating the DB. */
  pretend: (callback: () => unknown | Promise<unknown>) => Promise<PretendedQuery[]>
  /** Register a slow-query callback triggered when query or request duration exceeds `thresholdMs`. */
  whenQueryingForLongerThan: (thresholdMs: number, callback: SlowQueryCallback, options?: WhenQueryingForLongerThanOptions) => () => void
}

const SIMPLE_SQLITE_TABLE = /^[A-Z_][A-Z0-9_]*$/i
const SIMPLE_SQLITE_COLUMN = /^[A-Z_][A-Z0-9_]*(?:\.[A-Z_][A-Z0-9_]*)?$/i
const SIMPLE_SQLITE_SELECTION = /^[A-Z_][A-Z0-9_]*(?:\.[A-Z_][A-Z0-9_]*)?(?:\s+AS\s+[A-Z_][A-Z0-9_]*)?$/i
const SIMPLE_SQLITE_OPERATORS = new Set(['=', '!=', '<>', '<', '<=', '>', '>=', 'like', 'not like'])
const SQLITE_IDENTIFIER_CACHE_LIMIT = 512

function memoizeSqliteIdentifier(pattern: RegExp): (value: string) => boolean {
  const valid = new Set<string>()
  return (value) => {
    if (valid.has(value))
      return true
    if (!pattern.test(value))
      return false

    if (valid.size < SQLITE_IDENTIFIER_CACHE_LIMIT)
      valid.add(value)
    return true
  }
}

const isSimpleSqliteTable = memoizeSqliteIdentifier(SIMPLE_SQLITE_TABLE)
const isSimpleSqliteColumn = memoizeSqliteIdentifier(SIMPLE_SQLITE_COLUMN)
const isSimpleSqliteSelection = memoizeSqliteIdentifier(SIMPLE_SQLITE_SELECTION)

// Endpoint reads tend to repeat one structural query while only bound values
// change. Keep the cache deliberately single-entry so that locality avoids SQL
// string assembly without retaining arbitrary application query shapes.
let lastParameterizedSqliteSelect: {
  instance: RawQueryBuilder
  selectKeyword: string
  selected: string
  table: string
  predicateColumn: string
  predicateOperator: string | undefined
  limit: number | undefined
  sql: string
  statement?: FastSqliteStatement
} | undefined

let lastUnparameterizedSqliteSelect: {
  instance: RawQueryBuilder
  selectKeyword: string
  selected: string
  table: string
  limit: number | undefined
  sql: string
  statement?: FastSqliteStatement
} | undefined

// Selection validation and rendering are also structural. Snapshot the last
// validated list so caller mutation cannot make cached SQL describe new input.
let lastSqliteSelection: { columns: string[], sql: string } | undefined

// These methods forward retained calls themselves, avoiding a second closure.
const GUARDED_SQLITE_SELECT_METHODS = new Set<string | symbol>(['select', 'where', 'limit', 'execute', 'executeSync', 'executeTakeFirstSync'])


function hasActiveQueryBuilderHooks(): boolean {
  return Boolean(getQueryBuilderConfig().hooks && Object.values(getQueryBuilderConfig().hooks!).some(value => value !== undefined))
}

function resolveDeferredSqliteTerminal(
  target: Record<string | symbol, unknown>,
  property: string | symbol,
  executeStatement: (firstOnly?: boolean, selection?: string) => UnsafeRow[],
  executeFirstStatement: () => UnsafeRow | undefined,
  materialize: () => ReturnType<RawQueryBuilder['selectFrom']>,
  proxy: Record<string | symbol, unknown>,
): unknown {
  if (property === 'get') {
    target.get = target.execute
    return target.execute
  }

  if (property === 'selectAll') {
    const selectAll = () => proxy
    target.selectAll = selectAll
    return selectAll
  }

  if (property === 'first') {
    const first = () => executeFirstStatement()
    target.first = first
    return first
  }

  if (property === 'firstOrFail' || property === 'executeTakeFirstOrThrow') {
    const firstOrFail = () => {
      const row = executeFirstStatement()
      if (row === undefined)
        throw new Error('Record not found')

      return row
    }
    target.firstOrFail = firstOrFail
    target.executeTakeFirstOrThrow = firstOrFail
    return firstOrFail
  }

  if (property === 'exists' || property === 'doesntExist') {
    const findsRow = property === 'exists'
    const check = () => (executeFirstStatement() !== undefined) === findsRow
    target[property] = check
    return check
  }

  if (property === 'value') {
    const value = (column: string) => executeFirstStatement()?.[column]
    target.value = value
    return value
  }

  if (property === 'count' || property === 'sum' || property === 'avg' || property === 'min' || property === 'max') {
    const emptyValue = property === 'min' || property === 'max' ? null : 0
    const aggregate = (...args: unknown[]) => runDeferredSqliteAggregate(property, args, emptyValue, materialize, executeStatement)
    target[property] = aggregate
    return aggregate
  }

  if (property === 'pluck') {
    const pluck = (...args: unknown[]) => {
      if (args.length !== 1) {
        const builder = materialize()
        const apply = builder.pluck as unknown as (...values: unknown[]) => unknown[]
        return apply.call(builder, ...args)
      }

      const column = args[0] as string
      const rows = executeStatement()
      const values = new Array<unknown>(rows.length)
      for (let index = 0; index < rows.length; index++)
        values[index] = rows[index]?.[column]
      return values
    }
    target.pluck = pluck
    return pluck
  }
}

function runDeferredSqliteAggregate(
  name: 'count' | 'sum' | 'avg' | 'min' | 'max',
  args: unknown[],
  emptyValue: unknown,
  materialize: () => ReturnType<RawQueryBuilder['selectFrom']>,
  executeStatement: (firstOnly?: boolean, selection?: string) => UnsafeRow[],
): unknown {
  const column = args[0]
  const acceptsNoColumn = name === 'count' && args.length === 0

  if (!acceptsNoColumn && (args.length !== 1 || typeof column !== 'string' || !isSimpleSqliteColumn(column))) {
    const builder = materialize() as unknown as Record<typeof name, (...values: unknown[]) => unknown>
    return builder[name].call(builder, ...args)
  }

  const expression = `${name.toUpperCase()}(${acceptsNoColumn ? '*' : column}) AS aggregate`
  const value = executeStatement(false, expression)[0]?.aggregate ?? emptyValue
  return name === 'count' || name === 'sum' || name === 'avg' ? Number(value) : value
}

interface FastSqliteStatement {
  all: (...params: unknown[]) => UnsafeRow[]
  get: (...params: unknown[]) => UnsafeRow | null
}

interface FastSqliteDatabase {
  query: (sql: string) => FastSqliteStatement
}

const fastSqliteDatabaseCache = new WeakMap<object, FastSqliteDatabase | null>()

// Keep only the most recent general SELECT statement, never bound values or rows.
let lastGeneralSqliteStatement: { database: FastSqliteDatabase, sql: string, statement: FastSqliteStatement } | undefined

/**
 * Resolve bun-query-builder's already-bootstrapped SQLite connection.
 *
 * `_wrapper` is an upstream implementation detail, so every access is
 * feature-detected and cached. A changed upstream shape falls back to
 * `instance.unsafe()` in `runSql`; it never opens a second connection. Keeping
 * the live handle matters for transactions because a separate read connection
 * would not see the transaction's uncommitted writes.
 */
function fastSqliteDatabase(instance: RawQueryBuilder): FastSqliteDatabase | undefined {
  if (fastSqliteDatabaseCache.has(instance))
    return fastSqliteDatabaseCache.get(instance) ?? undefined

  const sql = (instance as unknown as { sql?: { _wrapper?: { database?: unknown } } }).sql
  const database = sql?._wrapper?.database as Partial<FastSqliteDatabase> | undefined
  const resolved = database && typeof database.query === 'function'
    ? database as FastSqliteDatabase
    : null
  fastSqliteDatabaseCache.set(instance, resolved)
  return resolved ?? undefined
}

function runFastSqliteSql(
  instance: RawQueryBuilder,
  sqliteDatabase: FastSqliteDatabase | undefined,
  sql: string,
  params?: unknown[],
): UnsafeRow[] {
  if (sqliteDatabase) {
    let cached = lastGeneralSqliteStatement

    if (!cached || cached.database !== sqliteDatabase || cached.sql !== sql) {
      cached = { database: sqliteDatabase, sql, statement: sqliteDatabase.query(sql) }
      lastGeneralSqliteStatement = cached
    }

    return params ? cached.statement.all(...params) : cached.statement.all()
  }

  return (instance.unsafe(sql, params) as unknown as UnsafeReturn).executeSync()
}

let lastSqlitePlaceholders: { length: number, sql: string } | undefined

function renderSqlitePlaceholders(length: number): string {
  const cached = lastSqlitePlaceholders
  if (cached && cached.length === length)
    return cached.sql

  const sql = Array(length).fill('?').join(', ')
  if (typeof length === 'number')
    lastSqlitePlaceholders = { length, sql }
  return sql
}

function snapshotSimpleSqliteMembershipValues(values: unknown[]): unknown[] | undefined {
  // Inspect stored values without invoking user getters, iterators or species.
  // Complex arrays stay on the upstream path with their original binding arity.
  if (isProxy(values) || Object.getPrototypeOf(values) !== Array.prototype || Object.hasOwn(values, Symbol.iterator))
    return

  const snapshot = new Array<unknown>(values.length)

  for (let index = 0; index < values.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(values, index)
    if (!descriptor || !('value' in descriptor))
      return

    snapshot[index] = descriptor.value
  }

  return snapshot
}

/**
 * Build the common SQLite SELECT shape without allocating bun-query-builder's
 * complete relationship, aggregate, window, pagination, and dynamic-where API.
 * Any method or argument outside this deliberately small surface materializes
 * the upstream builder and replays the calls, so capability and behavior stay
 * intact for complex queries.
 */
function createDeferredSqliteSelect(instance: RawQueryBuilder, table: string): unknown {
  const sqliteDatabase = fastSqliteDatabase(instance)
  let selectKeyword = 'SELECT'
  let columns: string | string[] | undefined
  let selectedColumnsSql: string | undefined
  let predicateColumn: string | undefined
  let predicateOperator: string | undefined
  let predicateValue: unknown
  let predicateParameterized = true
  let predicateValues: unknown[] | undefined
  let additionalPredicates: Array<{ column: string, operator: string, value: unknown, parameterized: boolean, values?: unknown[] }> | undefined
  let orderings: Array<{ column: string, direction: 'asc' | 'desc' }> | undefined
  let rowLimit: number | undefined
  let rowOffset: number | undefined
  let materialized: ReturnType<RawQueryBuilder['selectFrom']> | undefined

  const materialize = (): ReturnType<RawQueryBuilder['selectFrom']> => {
    if (materialized)
      return materialized

    let builder = instance.selectFrom(table)

    if (columns) {
      const apply = builder.select as unknown as (value: unknown) => typeof builder
      builder = apply.call(builder, columns)
    }

    if (selectKeyword === 'SELECT DISTINCT') {
      const apply = builder.distinct as unknown as () => typeof builder
      builder = apply.call(builder)
    }

    if (predicateColumn !== undefined) {
      if (predicateValues) {
        if (predicateOperator === 'LIKE LOWER' || predicateOperator === 'NOT LIKE LOWER') {
          const method = predicateOperator === 'LIKE LOWER' ? 'whereILike' : 'whereNotILike'
          const apply = builder[method] as unknown as (column: unknown, value: unknown) => typeof builder
          builder = apply.call(builder, predicateColumn.slice(6, -1), predicateValues[0])
        }
        else {
          const method = predicateOperator === 'IN' ? 'whereIn' : 'whereNotIn'
          const apply = builder[method] as unknown as (column: unknown, values: unknown[]) => typeof builder
          builder = apply.call(builder, predicateColumn, predicateValues)
        }
      }
      else if (predicateParameterized) {
        const apply = builder.where as unknown as (column: unknown, operator: unknown, value: unknown) => typeof builder
        builder = apply.call(builder, predicateColumn, predicateOperator, predicateValue)
      }
      else {
        const method = predicateOperator === 'IS NULL' ? 'whereNull' : 'whereNotNull'
        const apply = builder[method] as unknown as (column: unknown) => typeof builder
        builder = apply.call(builder, predicateColumn)
      }

      if (additionalPredicates) {
        for (const predicate of additionalPredicates) {
          if (predicate.values) {
            if (predicate.operator === 'LIKE LOWER' || predicate.operator === 'NOT LIKE LOWER') {
              const method = predicate.operator === 'LIKE LOWER' ? 'whereILike' : 'whereNotILike'
              const apply = builder[method] as unknown as (column: unknown, value: unknown) => typeof builder
              builder = apply.call(builder, predicate.column.slice(6, -1), predicate.values[0])
            }
            else {
              const method = predicate.operator === 'IN' ? 'whereIn' : 'whereNotIn'
              const apply = builder[method] as unknown as (column: unknown, values: unknown[]) => typeof builder
              builder = apply.call(builder, predicate.column, predicate.values)
            }
          }
          else if (predicate.parameterized) {
            const apply = builder.where as unknown as (column: unknown, operator: unknown, value: unknown) => typeof builder
            builder = apply.call(builder, predicate.column, predicate.operator, predicate.value)
          }
          else {
            const method = predicate.operator === 'IS NULL' ? 'whereNull' : 'whereNotNull'
            const apply = builder[method] as unknown as (column: unknown) => typeof builder
            builder = apply.call(builder, predicate.column)
          }
        }
      }
    }

    if (orderings) {
      const apply = builder.orderBy as unknown as (column: string, direction: 'asc' | 'desc') => typeof builder
      for (const ordering of orderings)
        builder = apply.call(builder, ordering.column, ordering.direction)
    }

    if (rowLimit !== undefined) {
      const apply = builder.limit as unknown as (value: unknown) => typeof builder
      builder = apply.call(builder, rowLimit)
    }

    if (rowOffset !== undefined) {
      const apply = builder.offset as unknown as (value: unknown) => typeof builder
      builder = apply.call(builder, rowOffset)
    }

    materialized = builder
    return builder
  }

  let proxy: Record<string | symbol, unknown>
  const executeStatement = (firstOnly = false, selection?: string): UnsafeRow[] => {
    const selected = selection ?? selectedColumnsSql ?? '*'
    const effectiveLimit = rowLimit ?? (firstOnly && rowOffset === undefined ? 1 : undefined)

    if (predicateColumn === undefined && orderings === undefined && rowOffset === undefined) {
      const cached = lastUnparameterizedSqliteSelect

      if (
        cached
        && cached.instance === instance
        && cached.selectKeyword === selectKeyword
        && cached.selected === selected
        && cached.table === table
        && cached.limit === effectiveLimit
      ) {
        if (sqliteDatabase) {
          const statement = cached.statement ??= sqliteDatabase.query(cached.sql)

          if (effectiveLimit === 1) {
            const row = statement.get()
            return row === null ? [] : [row]
          }

          return statement.all()
        }

        return runFastSqliteSql(instance, sqliteDatabase, cached.sql)
      }

      const limit = effectiveLimit === undefined ? '' : ` LIMIT ${effectiveLimit}`
      const sql = `${selectKeyword} ${selected} FROM ${table}${limit}`
      lastUnparameterizedSqliteSelect = {
        instance,
        selectKeyword,
        selected,
        table,
        limit: effectiveLimit,
        sql,
        statement: sqliteDatabase?.query(sql),
      }

      if (lastUnparameterizedSqliteSelect.statement) {
        if (effectiveLimit === 1) {
          const row = lastUnparameterizedSqliteSelect.statement.get()
          return row === null ? [] : [row]
        }

        return lastUnparameterizedSqliteSelect.statement.all()
      }

      return runFastSqliteSql(instance, sqliteDatabase, sql)
    }

    if (
      predicateColumn !== undefined
      && predicateValues === undefined
      && predicateParameterized
      && additionalPredicates === undefined
      && orderings === undefined
      && rowOffset === undefined
    ) {
      const cached = lastParameterizedSqliteSelect

      if (
        cached
        && cached.instance === instance
        && cached.selectKeyword === selectKeyword
        && cached.selected === selected
        && cached.table === table
        && cached.predicateColumn === predicateColumn
        && cached.predicateOperator === predicateOperator
        && cached.limit === effectiveLimit
      ) {
        if (sqliteDatabase) {
          const statement = cached.statement ??= sqliteDatabase.query(cached.sql)

          if (effectiveLimit === 1) {
            const row = statement.get(predicateValue)
            return row === null ? [] : [row]
          }

          return statement.all(predicateValue)
        }

        return runFastSqliteSql(instance, sqliteDatabase, cached.sql, [predicateValue])
      }

      const sql = `${selectKeyword} ${selected} FROM ${table} WHERE ${predicateColumn} ${predicateOperator} ?${effectiveLimit === undefined ? '' : ` LIMIT ${effectiveLimit}`}`
      lastParameterizedSqliteSelect = {
        instance,
        selectKeyword,
        selected,
        table,
        predicateColumn,
        predicateOperator,
        limit: effectiveLimit,
        sql,
        statement: sqliteDatabase?.query(sql),
      }

      if (lastParameterizedSqliteSelect.statement) {
        if (effectiveLimit === 1) {
          const row = lastParameterizedSqliteSelect.statement.get(predicateValue)
          return row === null ? [] : [row]
        }

        return lastParameterizedSqliteSelect.statement.all(predicateValue)
      }

      return runFastSqliteSql(instance, sqliteDatabase, sql, [predicateValue])
    }

    let query = `${selectKeyword} ${selected} FROM ${table}`
    const params: unknown[] = []

    if (predicateColumn !== undefined) {
      query += ` WHERE ${predicateColumn} ${predicateOperator}`

      if (predicateValues) {
        query += ` (${renderSqlitePlaceholders(predicateValues.length)})`
        params.push(...predicateValues)
      }
      else if (predicateParameterized) {
        query += ' ?'
        params.push(predicateValue)
      }

      if (additionalPredicates) {
        // Appended in place rather than through `map(...).join(' AND ')`, which
        // allocated a temporary array of rendered fragments and invoked a
        // closure per predicate on every execution.
        //
        // The traversal is bounded by the length read BEFORE visiting anything,
        // which is the one guarantee `map` was providing: binding a predicate's
        // parameters can run user code, and a predicate appended by that code
        // must not execute in the same traversal. The array itself is dense by
        // construction - every element arrives through a `push` in this module -
        // so there are no holes for `map`'s hole-skipping to matter on.
        //
        // A defined-but-empty `additionalPredicates` cannot occur (the array is
        // created by `??= []` immediately before its first push), and the
        // unconditional separator keeps the emitted SQL identical if it ever did.
        const additionalCount = additionalPredicates.length
        query += ' AND '

        for (let index = 0; index < additionalCount; index++) {
          if (index > 0)
            query += ' AND '
          const predicate = additionalPredicates[index]!

          if (predicate.values) {
            params.push(...predicate.values)
            query += `${predicate.column} ${predicate.operator} (${renderSqlitePlaceholders(predicate.values.length)})`
            continue
          }

          if (predicate.parameterized) {
            params.push(predicate.value)
            query += `${predicate.column} ${predicate.operator} ?`
            continue
          }

          query += `${predicate.column} ${predicate.operator}`
        }
      }
    }

    if (orderings)
      query += ` ORDER BY ${orderings.map(ordering => `${ordering.column} ${ordering.direction.toUpperCase()}`).join(', ')}`
    // bun-query-builder leaves an offset-only SQLite query invalid, including
    // through first-row terminals that append LIMIT after OFFSET. Preserve
    // that behavior instead of silently repairing the caller's query.
    if (effectiveLimit !== undefined)
      query += ` LIMIT ${effectiveLimit}`
    if (rowOffset !== undefined)
      query += ` OFFSET ${rowOffset}`
    return runFastSqliteSql(instance, sqliteDatabase, query, params)
  }

  // First-row terminals use Statement.get() directly. Keep this separate from
  // executeStatement so the established array-returning path gains no mode
  // branch while first(), exists(), value(), and executeTakeFirstSync() avoid
  // allocating a one-element result array.
  const executeFirstStatement = (): UnsafeRow | undefined => {
    if (rowLimit === 0)
      return

    const selected = selectedColumnsSql ?? '*'

    if (predicateColumn === undefined && orderings === undefined && rowOffset === undefined) {
      const cached = lastUnparameterizedSqliteSelect

      if (
        cached
        && cached.instance === instance
        && cached.selectKeyword === selectKeyword
        && cached.selected === selected
        && cached.table === table
        && cached.limit === 1
      ) {
        if (sqliteDatabase)
          return (cached.statement ??= sqliteDatabase.query(cached.sql)).get() ?? undefined

        return runFastSqliteSql(instance, sqliteDatabase, cached.sql)[0]
      }

      const sql = `${selectKeyword} ${selected} FROM ${table} LIMIT 1`
      const statement = sqliteDatabase?.query(sql)
      lastUnparameterizedSqliteSelect = {
        instance,
        selectKeyword,
        selected,
        table,
        limit: 1,
        sql,
        statement,
      }
      return statement ? statement.get() ?? undefined : runFastSqliteSql(instance, sqliteDatabase, sql)[0]
    }

    if (
      predicateColumn !== undefined
      && predicateValues === undefined
      && predicateParameterized
      && additionalPredicates === undefined
      && orderings === undefined
      && rowOffset === undefined
    ) {
      const cached = lastParameterizedSqliteSelect

      if (
        cached
        && cached.instance === instance
        && cached.selectKeyword === selectKeyword
        && cached.selected === selected
        && cached.table === table
        && cached.predicateColumn === predicateColumn
        && cached.predicateOperator === predicateOperator
        && cached.limit === 1
      ) {
        if (sqliteDatabase)
          return (cached.statement ??= sqliteDatabase.query(cached.sql)).get(predicateValue) ?? undefined

        return runFastSqliteSql(instance, sqliteDatabase, cached.sql, [predicateValue])[0]
      }

      const sql = `${selectKeyword} ${selected} FROM ${table} WHERE ${predicateColumn} ${predicateOperator} ? LIMIT 1`
      const statement = sqliteDatabase?.query(sql)
      lastParameterizedSqliteSelect = {
        instance,
        selectKeyword,
        selected,
        table,
        predicateColumn,
        predicateOperator,
        limit: 1,
        sql,
        statement,
      }
      return statement ? statement.get(predicateValue) ?? undefined : runFastSqliteSql(instance, sqliteDatabase, sql, [predicateValue])[0]
    }

    return executeStatement(true)[0]
  }

  /*
   * The benchmark and the dominant application read shape only touch
   * select, where, limit, and execute. Keep that four-method surface eager;
   * allocating every supported convenience method here accounted for most of
   * the lightweight builder's remaining overhead. The broader fast surface is
   * created only when a query actually asks for one of those methods.
   */
  const createExtensions = (): Record<string, unknown> => ({
    when(condition: unknown, callback: (q: unknown, val: unknown) => unknown, defaultCallback?: (q: unknown, val: unknown) => unknown) {
      const resolved = typeof condition === 'function' ? (condition as (q: unknown) => unknown)(proxy) : condition
      if (resolved) {
        const out = callback(proxy, resolved)
        return out !== undefined ? out : proxy
      }
      if (typeof defaultCallback === 'function') {
        const out = defaultCallback(proxy, resolved)
        return out !== undefined ? out : proxy
      }
      return proxy
    },
    unless(condition: unknown, callback: (q: unknown, val: unknown) => unknown, defaultCallback?: (q: unknown, val: unknown) => unknown) {
      const resolved = typeof condition === 'function' ? (condition as (q: unknown) => unknown)(proxy) : condition
      if (!resolved) {
        const out = callback(proxy, resolved)
        return out !== undefined ? out : proxy
      }
      if (typeof defaultCallback === 'function') {
        const out = defaultCallback(proxy, resolved)
        return out !== undefined ? out : proxy
      }
      return proxy
    },
    tap(callback: (q: unknown) => unknown) {
      callback(proxy)
      return proxy
    },
    distinct() {
      if (selectKeyword === 'SELECT DISTINCT')
        return materialize().distinct()

      selectKeyword = 'SELECT DISTINCT'
      return proxy
    },
    where(column: unknown, operator?: unknown, value?: unknown) {
      if (column !== null && typeof column === 'object' && !Array.isArray(column) && operator === undefined && value === undefined) {
        const prototype = Object.getPrototypeOf(column)
        const entries = prototype === Object.prototype || prototype === null
          ? Object.entries(column as Record<string, unknown>)
          : []

        if (entries.length > 0 && entries.every(([key]) => isSimpleSqliteColumn(key))) {
          for (const [key, entryValue] of entries) {
            if (predicateColumn === undefined) {
              predicateColumn = key
              predicateOperator = '='
              predicateValue = entryValue
              predicateParameterized = true
              predicateValues = undefined
            }
            else {
              ;(additionalPredicates ??= []).push({ column: key, operator: '=', value: entryValue, parameterized: true })
            }
          }

          return proxy
        }
      }

      const builder = materialize()
      const apply = builder.where as unknown as (column: unknown, operator: unknown, value: unknown) => typeof builder
      return apply.call(builder, column, operator, value)
    },
    whereNull(column: unknown) {
      if (typeof column !== 'string' || !isSimpleSqliteColumn(column)) {
        const builder = materialize()
        const apply = builder.whereNull as unknown as (column: unknown) => typeof builder
        return apply.call(builder, column)
      }

      if (predicateColumn === undefined) {
        predicateColumn = column
        predicateOperator = 'IS NULL'
        predicateValue = undefined
        predicateParameterized = false
        predicateValues = undefined
      }
      else {
        ;(additionalPredicates ??= []).push({ column, operator: 'IS NULL', value: undefined, parameterized: false })
      }

      return proxy
    },
    whereNotNull(column: unknown) {
      if (typeof column !== 'string' || !isSimpleSqliteColumn(column)) {
        const builder = materialize()
        const apply = builder.whereNotNull as unknown as (column: unknown) => typeof builder
        return apply.call(builder, column)
      }

      if (predicateColumn === undefined) {
        predicateColumn = column
        predicateOperator = 'IS NOT NULL'
        predicateValue = undefined
        predicateParameterized = false
        predicateValues = undefined
      }
      else {
        ;(additionalPredicates ??= []).push({ column, operator: 'IS NOT NULL', value: undefined, parameterized: false })
      }

      return proxy
    },
    whereLike(column: unknown, value: unknown, caseSensitive: unknown = false) {
      if (typeof column !== 'string' || !isSimpleSqliteColumn(column)) {
        const builder = materialize()
        const apply = builder.whereLike as unknown as (column: unknown, value: unknown, caseSensitive?: unknown) => typeof builder
        return apply.call(builder, column, value, caseSensitive)
      }

      if (!caseSensitive)
        return (proxy.whereILike as (column: string, value: unknown) => unknown)(column, value)

      if (predicateColumn === undefined) {
        predicateColumn = column
        predicateOperator = 'LIKE'
        predicateValue = value
        predicateParameterized = true
        predicateValues = undefined
      }
      else {
        ;(additionalPredicates ??= []).push({ column, operator: 'LIKE', value, parameterized: true })
      }

      return proxy
    },
    whereNotLike(column: unknown, value: unknown, caseSensitive: unknown = false) {
      if (typeof column !== 'string' || !isSimpleSqliteColumn(column)) {
        const builder = materialize()
        const apply = builder.whereNotLike as unknown as (column: unknown, value: unknown, caseSensitive?: unknown) => typeof builder
        return apply.call(builder, column, value, caseSensitive)
      }

      if (!caseSensitive)
        return (proxy.whereNotILike as (column: string, value: unknown) => unknown)(column, value)

      if (predicateColumn === undefined) {
        predicateColumn = column
        predicateOperator = 'NOT LIKE'
        predicateValue = value
        predicateParameterized = true
        predicateValues = undefined
      }
      else {
        ;(additionalPredicates ??= []).push({ column, operator: 'NOT LIKE', value, parameterized: true })
      }

      return proxy
    },
    whereILike(column: unknown, value: unknown) {
      if (typeof column !== 'string' || !isSimpleSqliteColumn(column)) {
        const builder = materialize()
        const apply = builder.whereILike as unknown as (column: unknown, value: unknown) => typeof builder
        return apply.call(builder, column, value)
      }

      const sqlColumn = `LOWER(${column})`

      if (predicateColumn === undefined) {
        predicateColumn = sqlColumn
        predicateOperator = 'LIKE LOWER'
        predicateValue = undefined
        predicateParameterized = false
        predicateValues = [value]
      }
      else {
        ;(additionalPredicates ??= []).push({ column: sqlColumn, operator: 'LIKE LOWER', value: undefined, parameterized: false, values: [value] })
      }

      return proxy
    },
    whereNotILike(column: unknown, value: unknown) {
      if (typeof column !== 'string' || !isSimpleSqliteColumn(column)) {
        const builder = materialize()
        const apply = builder.whereNotILike as unknown as (column: unknown, value: unknown) => typeof builder
        return apply.call(builder, column, value)
      }

      const sqlColumn = `LOWER(${column})`

      if (predicateColumn === undefined) {
        predicateColumn = sqlColumn
        predicateOperator = 'NOT LIKE LOWER'
        predicateValue = undefined
        predicateParameterized = false
        predicateValues = [value]
      }
      else {
        ;(additionalPredicates ??= []).push({ column: sqlColumn, operator: 'NOT LIKE LOWER', value: undefined, parameterized: false, values: [value] })
      }

      return proxy
    },
    whereIn(column: unknown, values: unknown) {
      if (typeof column !== 'string' || !isSimpleSqliteColumn(column) || !Array.isArray(values)) {
        const builder = materialize()
        const apply = builder.whereIn as unknown as (column: unknown, values: unknown) => typeof builder
        return apply.call(builder, column, values)
      }

      const snapshot = values.slice()

      if (predicateColumn === undefined) {
        predicateColumn = column
        predicateOperator = 'IN'
        predicateValue = undefined
        predicateParameterized = false
        predicateValues = snapshot
      }
      else {
        ;(additionalPredicates ??= []).push({ column, operator: 'IN', value: undefined, parameterized: false, values: snapshot })
      }

      return proxy
    },
    whereNotIn(column: unknown, values: unknown) {
      if (typeof column !== 'string' || !isSimpleSqliteColumn(column) || !Array.isArray(values)) {
        const builder = materialize()
        const apply = builder.whereNotIn as unknown as (column: unknown, values: unknown) => typeof builder
        return apply.call(builder, column, values)
      }

      const snapshot = values.slice()

      if (predicateColumn === undefined) {
        predicateColumn = column
        predicateOperator = 'NOT IN'
        predicateValue = undefined
        predicateParameterized = false
        predicateValues = snapshot
      }
      else {
        ;(additionalPredicates ??= []).push({ column, operator: 'NOT IN', value: undefined, parameterized: false, values: snapshot })
      }

      return proxy
    },
    whereBetween(...args: unknown[]) {
      const [column, startOrValues, end] = args
      const values = Array.isArray(startOrValues)
        ? startOrValues
        : args.length >= 3
          ? [startOrValues, end]
          : undefined

      if (typeof column !== 'string' || !isSimpleSqliteColumn(column) || !values || values.length < 2) {
        const builder = materialize()
        const apply = builder.whereBetween as unknown as (...values: unknown[]) => typeof builder
        return apply.call(builder, ...args)
      }

      const lower = values[0]
      const upper = values[1]

      if (predicateColumn === undefined) {
        predicateColumn = column
        predicateOperator = '>='
        predicateValue = lower
        predicateParameterized = true
        predicateValues = undefined
      }
      else {
        ;(additionalPredicates ??= []).push({ column, operator: '>=', value: lower, parameterized: true })
      }

      ;(additionalPredicates ??= []).push({ column, operator: '<=', value: upper, parameterized: true })
      return proxy
    },
    whereDate(...args: unknown[]) {
      const [column, operator, date] = args

      if (typeof column !== 'string' || !isSimpleSqliteColumn(column) || typeof operator !== 'string' || !SIMPLE_SQLITE_OPERATORS.has(operator.toLowerCase()) || (typeof date !== 'string' && !(date instanceof Date))) {
        const builder = materialize()
        const apply = builder.whereDate as unknown as (...values: unknown[]) => typeof builder
        return apply.call(builder, ...args)
      }

      const normalizedDate = date instanceof Date ? date.toISOString() : date

      if (predicateColumn === undefined) {
        predicateColumn = column
        predicateOperator = operator
        predicateValue = normalizedDate
        predicateParameterized = true
        predicateValues = undefined
      }
      else {
        ;(additionalPredicates ??= []).push({ column, operator, value: normalizedDate, parameterized: true })
      }

      return proxy
    },
    orderBy(column: unknown, direction: unknown = 'asc') {
      if (typeof column !== 'string' || !isSimpleSqliteColumn(column)) {
        const builder = materialize()
        const apply = builder.orderBy as unknown as (column: unknown, direction?: unknown) => typeof builder
        return apply.call(builder, column, direction)
      }

      ;(orderings ??= []).push({ column, direction: direction === 'asc' ? 'asc' : 'desc' })
      return proxy
    },
    orderByDesc(column: unknown) {
      if (typeof column !== 'string' || !isSimpleSqliteColumn(column)) {
        const builder = materialize()
        const apply = builder.orderByDesc as unknown as (column: unknown) => typeof builder
        return apply.call(builder, column)
      }

      ;(orderings ??= []).push({ column, direction: 'desc' })
      return proxy
    },
    latest(column?: unknown) {
      const resolvedColumn = column ?? getQueryBuilderConfig().timestamps.defaultOrderColumn

      if (typeof resolvedColumn !== 'string' || !isSimpleSqliteColumn(resolvedColumn)) {
        const builder = materialize()
        const apply = builder.latest as unknown as (value?: unknown) => typeof builder
        return apply.call(builder, column)
      }

      ;(orderings ??= []).push({ column: resolvedColumn, direction: 'desc' })
      return proxy
    },
    oldest(column?: unknown) {
      const resolvedColumn = column ?? getQueryBuilderConfig().timestamps.defaultOrderColumn

      if (typeof resolvedColumn !== 'string' || !isSimpleSqliteColumn(resolvedColumn)) {
        const builder = materialize()
        const apply = builder.oldest as unknown as (value?: unknown) => typeof builder
        return apply.call(builder, column)
      }

      ;(orderings ??= []).push({ column: resolvedColumn, direction: 'asc' })
      return proxy
    },
    offset(value: unknown) {
      if (typeof value !== 'number' || value < 0 || !Number.isInteger(value)) {
        const builder = materialize()
        const apply = builder.offset as unknown as (value: unknown) => typeof builder
        return apply.call(builder, value)
      }

      rowOffset = value
      return proxy
    },
  })

  let extensions: Record<string, unknown> | undefined
  const base = {
    select(value: unknown) {
      if (materialized)
        return Reflect.apply(materialized.select as (...args: unknown[]) => unknown, materialized, arguments)

      if (typeof value === 'string') {
        if (value !== '*' && !isSimpleSqliteSelection(value)) {
          const builder = materialize()
          const apply = builder.select as unknown as (selection: unknown) => typeof builder
          return apply.call(builder, value)
        }

        columns = value
        selectedColumnsSql = value
        return proxy
      }

      const selected = Array.isArray(value) ? value : [value]
      let simple = false
      let selection: string | undefined
      const cached = lastSqliteSelection

      if (cached && cached.columns.length === selected.length) {
        simple = true
        for (let index = 0; simple && index < selected.length; index++)
          simple = cached.columns[index] === selected[index]
        if (simple)
          selection = cached.sql
      }

      if (!simple) {
        simple = selected.length > 0
        selection = ''

        for (let index = 0; simple && index < selected.length; index++) {
          const column = selected[index]
          simple = typeof column === 'string' && (column === '*' || isSimpleSqliteSelection(column))
          if (simple)
            selection += index === 0 ? column : `, ${column}`
        }

        if (simple)
          lastSqliteSelection = { columns: (selected as string[]).slice(), sql: selection }
      }

      if (!simple) {
        const builder = materialize()
        const apply = builder.select as unknown as (value: unknown) => typeof builder
        return apply.call(builder, value)
      }

      columns = selected as string[]
      selectedColumnsSql = selection
      return proxy
    },
    where(column: unknown, operator?: unknown, value?: unknown) {
      if (materialized)
        return Reflect.apply(materialized.where, materialized, arguments)

      if (typeof column !== 'string' || !isSimpleSqliteColumn(column) || typeof operator !== 'string' || (operator !== '=' && !SIMPLE_SQLITE_OPERATORS.has(operator) && !SIMPLE_SQLITE_OPERATORS.has(operator.toLowerCase()))) {
        if (typeof column === 'string' && isSimpleSqliteColumn(column) && typeof operator === 'string') {
          const normalized = operator.toLowerCase()

          if (normalized === 'in' || normalized === 'not in') {
            const values = Array.isArray(value) ? snapshotSimpleSqliteMembershipValues(value) : [value]

            if (values !== undefined) {
              const membershipOperator = normalized === 'in' ? 'IN' : 'NOT IN'

              if (predicateColumn === undefined) {
                predicateColumn = column
                predicateOperator = membershipOperator
                predicateValue = undefined
                predicateParameterized = false
                predicateValues = values
              }
              else {
                ;(additionalPredicates ??= []).push({ column, operator: membershipOperator, value: undefined, parameterized: false, values })
              }

              return proxy
            }
          }
        }

        const extended = extensions ??= createExtensions()
        return (extended.where as (column: unknown, operator?: unknown, value?: unknown) => unknown)(column, operator, value)
      }

      if (predicateColumn === undefined) {
        predicateColumn = column
        predicateOperator = operator
        predicateValue = value
        predicateParameterized = true
        predicateValues = undefined
      }
      else {
        ;(additionalPredicates ??= []).push({ column, operator, value, parameterized: true })
      }

      return proxy
    },
    limit(value: unknown) {
      if (materialized)
        return Reflect.apply(materialized.limit, materialized, arguments)

      if (typeof value !== 'number' || value < 0 || !Number.isInteger(value)) {
        const builder = materialize()
        const apply = builder.limit as unknown as (value: unknown) => typeof builder
        return apply.call(builder, value)
      }

      rowLimit = value
      return proxy
    },
    execute() {
      if (materialized)
        return Reflect.apply(materialized.execute, materialized, arguments)

      return executeStatement()
    },
    executeSync() {
      if (materialized)
        return Reflect.apply((materialized as unknown as Record<'executeSync', () => unknown>).executeSync, materialized, arguments)

      return executeStatement()
    },
    executeTakeFirstSync() {
      if (materialized)
        return Reflect.apply((materialized as unknown as Record<'executeTakeFirstSync', () => unknown>).executeTakeFirstSync, materialized, arguments)

      return executeFirstStatement()
    },
  }

  let forwardedMethods: Record<string | symbol, unknown> | undefined
  proxy = new Proxy(base as Record<string | symbol, unknown>, {
    get(target, property) {
      if (materialized) {
        const builder = materialized as unknown as Record<string | symbol, unknown>
        const value = builder[property]
        return typeof value === 'function' ? value.bind(builder) : value
      }

      if (property === 'executeTakeFirst') {
        return target.executeTakeFirst ??= function () {
          if (materialized)
            return Reflect.apply(materialized.executeTakeFirst, materialized, arguments)
          return executeFirstStatement()
        }
      }

      if (GUARDED_SQLITE_SELECT_METHODS.has(property))
        return target[property]

      const cached = forwardedMethods?.[property]
      if (cached !== undefined)
        return cached

      const value = target[property]
        ?? resolveDeferredSqliteTerminal(target, property, executeStatement, executeFirstStatement, materialize, proxy)
        ?? (extensions ??= createExtensions())[property as string]

      if (value === undefined) {
        const builder = materialize() as unknown as Record<string | symbol, unknown>
        const fallback = builder[property]
        return typeof fallback === 'function' ? fallback.bind(builder) : fallback
      }

      if (typeof value !== 'function')
        return value

      // Callers may retain or bind a method before another operation forces
      // fallback. Those methods must follow the builder that now owns the query.
      const forward = (...args: unknown[]) => {
        const builder = materialized as unknown as Record<string | symbol, unknown> | undefined
        return builder
          ? Reflect.apply(builder[property] as (...values: unknown[]) => unknown, builder, args)
          : Reflect.apply(value, proxy, args)
      }

      ;(forwardedMethods ??= Object.create(null))[property] = forward
      return forward
    },
  })
  return proxy
}

/**
 * Whether the synchronous SQLite select path may serve this query.
 *
 * It reads through `bun:sqlite` in the same tick, which only an embedded
 * database can do. Turso keeps the sqlite dialect but answers over the
 * network, so it always takes the ordinary async builder.
 */
function usesDeferredSqliteSelect(table: string): boolean {
  return !isPretending()
    && !hasBeforeQueryHooks()
    && getDialect() === 'sqlite'
    && !isLibsqlDriver(getDriver())
    && !getQueryBuilderConfig().softDeletes?.enabled
    && !hasActiveQueryBuilderHooks()
    && isSimpleSqliteTable(table)
}

export type BeforeQueryHook = () => void | Promise<void>

const beforeQueryHooks = new Set<BeforeQueryHook>()
const inBeforeQueryHook = new AsyncLocalStorage<boolean>()

/**
 * Register an async hook invoked before database queries execute.
 * Queries issued from inside a hook itself do not re-trigger hooks.
 * Returns an unsubscribe function.
 */
export function registerBeforeQueryHook(hook: BeforeQueryHook): () => void {
  beforeQueryHooks.add(hook)
  return () => {
    beforeQueryHooks.delete(hook)
  }
}

/**
 * Register a one-shot async hook invoked immediately before the next database
 * query executes, then automatically removed. Returns a cancel function.
 */
export function onBeforeFirstQuery(hook: BeforeQueryHook): () => void {
  let fired = false
  const unsubscribe = registerBeforeQueryHook(async () => {
    if (fired) return

    fired = true
    unsubscribe()
    await hook()
  })
  return unsubscribe
}

/** Whether any pre-query hooks are active outside an already-running hook. */
export function hasBeforeQueryHooks(): boolean {
  return beforeQueryHooks.size > 0 && !inBeforeQueryHook.getStore()
}

/** Run all registered pre-query hooks sequentially with re-entrancy protection. */
export async function runBeforeQueryHooks(): Promise<void> {
  if (beforeQueryHooks.size === 0 || inBeforeQueryHook.getStore())
    return

  await inBeforeQueryHook.run(true, async () => {
    for (const hook of Array.from(beforeQueryHooks)) {
      await hook()
    }
  })
}

function wrapBeforeQueryBuilder<T>(value: T): T {
  if (!hasBeforeQueryHooks() || !value || typeof value !== 'object')
    return value

  const wrappers = new WeakMap<object, object>()
  const wrap = (target: object): object => {
    const cached = wrappers.get(target)
    if (cached) return cached

    const proxy: object = new Proxy(target, {
      get(obj, prop) {
        if (prop === 'then') {
          const thenFn = Reflect.get(obj, 'then', obj)
          if (typeof thenFn !== 'function') return undefined

          return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => {
            if (hasBeforeQueryHooks()) {
              return runBeforeQueryHooks()
                .then(() => Promise.resolve(obj))
                .then(onFulfilled, onRejected)
            }

            return Reflect.apply(thenFn, obj, [onFulfilled, onRejected])
          }
        }

        const member = Reflect.get(obj, prop, obj)
        if (typeof member !== 'function') return member

        const propName = typeof prop === 'string' ? prop : ''

        if (PRETEND_TERMINALS.has(propName)) {
          return (...args: unknown[]) => {
            if (hasBeforeQueryHooks()) {
              return runBeforeQueryHooks().then(() => Reflect.apply(member, obj, args))
            }

            return Reflect.apply(member, obj, args)
          }
        }

        return (...args: unknown[]) => {
          const mappedArgs = args.map(arg => typeof arg === 'function'
            ? function (this: unknown, ...inner: unknown[]) {
                return Reflect.apply(arg, this, inner.map(v => v === obj ? proxy : v))
              }
            : arg)
          const res = Reflect.apply(member, obj, mappedArgs)
          if (res === obj) return proxy

          if (res && typeof res === 'object' && !isPromise(res)
            && (typeof Reflect.get(res, 'execute') === 'function' || typeof Reflect.get(res, 'toSQL') === 'function'))
            return wrap(res)

          return res
        }
      },
    })

    wrappers.set(target, proxy)
    return proxy
  }

  return wrap(value as object) as T
}

const PRETEND_TERMINALS = new Set<string>([
  'execute', 'executeTakeFirst', 'executeTakeFirstOrThrow', 'executeSync', 'executeTakeFirstSync',
  'get', 'first', 'firstOrFail', 'find', 'findMany', 'findOrFail', 'value',
  'count', 'sum', 'avg', 'min', 'max', 'exists', 'doesntExist',
  'paginate', 'simplePaginate', 'cursorPaginate',
  'raw', 'run', 'all', 'insert', 'update', 'delete',
])

function pretendEmptyResult(method: string): unknown {
  if (method === 'first' || method === 'firstOrFail' || method === 'find' || method === 'findOrFail' || method === 'value' || method === 'executeTakeFirst' || method === 'executeTakeFirstOrThrow' || method === 'executeTakeFirstSync')
    return undefined
  if (method === 'count' || method === 'sum' || method === 'avg') return 0
  if (method === 'min' || method === 'max') return null
  if (method === 'exists') return false
  if (method === 'doesntExist') return true
  if (method === 'paginate' || method === 'simplePaginate' || method === 'cursorPaginate')
    return { data: [], meta: { total: 0, perPage: 15, currentPage: 1, lastPage: 1 } }

  return []
}

function attachBuilderHelpers<T>(value: T): T {
  if (!value || typeof value !== 'object') return value

  const obj = value as Record<string, unknown>

  if (typeof obj.unless !== 'function' && (typeof obj.execute === 'function' || typeof obj.where === 'function' || typeof obj.toSQL === 'function')) {
    Object.defineProperty(obj, 'unless', {
      value(
        this: unknown,
        condition: unknown,
        callback: (q: unknown, val: unknown) => unknown,
        defaultCallback?: (q: unknown, val: unknown) => unknown,
      ) {
        const resolved = typeof condition === 'function' ? (condition as (q: unknown) => unknown)(this) : condition

        if (!resolved) {
          const out = callback(this, resolved)
          return out !== undefined ? out : this
        }

        if (typeof defaultCallback === 'function') {
          const out = defaultCallback(this, resolved)
          return out !== undefined ? out : this
        }

        return this
      },
      configurable: true,
      writable: true,
      enumerable: false,
    })
  }

  return value
}

function wrapPretendQuery<T>(value: T): T {
  if (!isPretending() || !value || typeof value !== 'object')
    return attachBuilderHelpers(value)

  const trackedBindings: unknown[] = []
  const wrap = (target: object): object => {
    attachBuilderHelpers(target)
    const proxy: object = new Proxy(target, {
      get(obj, prop) {
        if (prop === 'then') return undefined

        if (prop === 'unless') {
          return (condition: unknown, callback: (q: unknown, val: unknown) => unknown, defaultCallback?: (q: unknown, val: unknown) => unknown) => {
            const resolved = typeof condition === 'function' ? (condition as (q: unknown) => unknown)(proxy) : condition

            if (!resolved) {
              const out = callback(proxy, resolved)
              return out !== undefined ? out : proxy
            }

            if (typeof defaultCallback === 'function') {
              const out = defaultCallback(proxy, resolved)
              return out !== undefined ? out : proxy
            }

            return proxy
          }
        }

        const member = Reflect.get(obj, prop, obj)
        if (typeof member !== 'function') return member

        const propName = typeof prop === 'string' ? prop : ''

        if (PRETEND_TERMINALS.has(propName)) {
          return (..._args: unknown[]) => {
            const { sql, bindings } = extractBuilderSql(obj, trackedBindings)
            if (sql) recordPretendedQuery(sql, bindings)
            return Promise.resolve(pretendEmptyResult(propName))
          }
        }

        return (...args: unknown[]) => {
          if (propName === 'values' && args[0]) {
            const rows = Array.isArray(args[0]) ? args[0] : [args[0]]

            for (const row of rows) {
              if (row && typeof row === 'object') trackedBindings.push(...Object.values(row as Record<string, unknown>))
            }
          }
          else if (propName === 'set' && args[0] && typeof args[0] === 'object') {
            trackedBindings.push(...Object.values(args[0] as Record<string, unknown>))
          }
          else if ((propName === 'where' || propName === 'orWhere' || propName === 'andWhere') && args.length >= 2) {
            if (args.length === 2 && typeof args[0] === 'string') trackedBindings.push(args[1])
            else if (args.length >= 3 && typeof args[0] === 'string') trackedBindings.push(args[2])
          }
          else if ((propName === 'whereIn' || propName === 'whereNotIn') && Array.isArray(args[1])) {
            trackedBindings.push(...args[1])
          }

          const mappedArgs = args.map(arg => typeof arg === 'function'
            ? function (this: unknown, ...inner: unknown[]) {
                return Reflect.apply(arg, this, inner.map(v => v === obj ? proxy : v))
              }
            : arg)
          const res = Reflect.apply(member, obj, mappedArgs)
          if (res === obj) return proxy

          if (res && typeof res === 'object' && !isPromise(res)
            && (typeof Reflect.get(res, 'execute') === 'function' || typeof Reflect.get(res, 'toSQL') === 'function'))
            return wrap(res)

          return res
        }
      },
    })
    return proxy
  }

  return wrap(value as object) as T
}

function createPretendUnsafeHandle(query: string, params?: unknown[]): UnsafeReturn {
  const bindings = Array.isArray(params) ? [...params] : []
  let recorded = false
  const recordOnce = () => {
    if (!recorded) {
      recorded = true
      recordPretendedQuery(query, bindings)
    }
  }
  const handle = {
    sql: query,
    toSQL: () => ({ sql: query, params: bindings }),
    toParams: () => bindings,
    execute: () => { recordOnce(); return Promise.resolve([]) },
    get: () => { recordOnce(); return Promise.resolve([]) },
    all: () => { recordOnce(); return Promise.resolve([]) },
    run: () => { recordOnce(); return Promise.resolve({ changes: 0, affectedRows: 0 }) },
    first: () => { recordOnce(); return Promise.resolve(undefined) },
    executeTakeFirst: () => { recordOnce(); return Promise.resolve(undefined) },
    then: (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => {
      recordOnce()
      return Promise.resolve([]).then(onFulfilled, onRejected)
    },
  }
  return handle as unknown as UnsafeReturn
}

function wrapDbBuilder<T>(value: T): T {
  if (isPretending())
    return wrapPretendQuery(value)

  return wrapBeforeQueryBuilder(guardTransactionQuery(attachBuilderHelpers(value)))
}

function selectFromDatabase(table: string): unknown {
  const dialect = getDialect()
  const instance = dialect === 'sqlite' ? getDb() : getReadDb()
  if (usesDeferredSqliteSelect(table))
    return guardTransactionQuery(createDeferredSqliteSelect(instance, table))

  return wrapDbBuilder(instance.selectFrom(table))
}

function selectFromExplicitReadDatabase(table: string): unknown {
  const instance = getExplicitReadDb()
  if (usesDeferredSqliteSelect(table))
    return guardTransactionQuery(createDeferredSqliteSelect(instance, table))

  return wrapDbBuilder(instance.selectFrom(table))
}

const READ_ONLY_LOCKING_OR_WRITE_SELECT_RE = /\b(?:INTO\s+(?:OUTFILE|DUMPFILE|TEMP|TEMPORARY)?|FOR\s+(?:UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)|LOCK\s+IN\s+SHARE\s+MODE)\b/i
const READ_ONLY_MUTATING_FN_RE = /\b(?:pg_advisory_(?:xact_)?lock(?:_shared)?|pg_try_advisory_(?:xact_)?lock(?:_shared)?|pg_advisory_unlock(?:_all|_shared)?|get_lock|release_lock|release_all_locks|setval|nextval|pg_terminate_backend|pg_cancel_backend|lo_import|lo_export|lo_unlink|pg_reload_conf|pg_rotate_logfile)\s*\(/i
const READ_ONLY_CTE_MUTATION_RE = /\b(?:INSERT|UPDATE|DELETE|MERGE|REPLACE|CALL|DO|INTO|FOR\s+(?:UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)|LOCK\s+IN\s+SHARE\s+MODE)\b/i
const SAFE_READ_ONLY_PRAGMA_NAMES = new Set([
  'table_info',
  'table_xinfo',
  'table_list',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
  'foreign_key_check',
  'database_list',
  'collation_list',
  'function_list',
  'module_list',
  'pragma_list',
  'compile_options',
  'integrity_check',
  'quick_check',
  'stats',
  'freelist_count',
  'page_count',
  'page_size',
  'schema_version',
  'data_version',
  'user_version',
  'application_id',
  'journal_mode',
  'synchronous',
  'foreign_keys',
  'busy_timeout',
  'cache_size',
  'wal_autocheckpoint',
  'query_only',
  'encoding',
])

export function isReadOnlyRawSql(query: string): boolean {
  const statements = sqlStatementsOf(query, { dialect: getDialect() })
  if (statements.length === 0) return true
  // Any multi-statement batch must be treated as potentially mutating
  // (e.g. `SELECT 1; UPDATE users SET ...`).
  if (statements.length > 1) return false

  const stripped = statements[0]!
    .replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '')
    .trim()
  if (!stripped) return true
  if (READ_ONLY_MUTATING_FN_RE.test(stripped))
    return false

  if (/^(?:SELECT|SHOW|DESCRIBE|DESC|EXPLAIN)\b/i.test(stripped)) {
    // Reject SELECT ... FOR UPDATE / FOR SHARE / LOCK IN SHARE MODE or SELECT INTO writes
    return !READ_ONLY_LOCKING_OR_WRITE_SELECT_RE.test(stripped)
  }

  if (/^PRAGMA\b/i.test(stripped)) {
    if (stripped.includes('=')) return false

    const pragmaMatch = /^PRAGMA\s+(?:["'`\[]?[\w$]+["'`\]]?\.)?["'`\[]?([\w$]+)["'`\]]?\s*(\([^)]*\))?\s*$/i.exec(stripped)
    if (!pragmaMatch?.[1]) return false

    const pragmaName = pragmaMatch[1].toLowerCase()
    if (!SAFE_READ_ONLY_PRAGMA_NAMES.has(pragmaName)) return false
    // Function-call PRAGMA syntax `PRAGMA query_only(0)` mutates settings unless it's a schema introspection PRAGMA.
    if (pragmaMatch[2] && !pragmaName.startsWith('table_') && !pragmaName.startsWith('index_') && !pragmaName.startsWith('foreign_key_'))
      return false

    return true
  }

  if (/^WITH\b/i.test(stripped))
    return !READ_ONLY_CTE_MUTATION_RE.test(stripped)

  return false
}

const SQLITE_WRITE_TERMINALS = new Set<string>([
  'execute',
  'executeTakeFirst',
  'executeTakeFirstOrThrow',
  'get',
  'first',
  'firstOrFail',
  'run',
  'all',
])

const WRITE_CHAIN_ENTRY_POINTS = new Set<string>([
  'insertInto',
  'updateTable',
  'deleteFrom',
])

function wrapSqliteWriteBuilder<T>(value: T): T {
  if (!isLocalSqliteDialect() || !value || typeof value !== 'object')
    return value

  const wrappers = new WeakMap<object, object>()
  const wrap = (target: object): object => {
    const cached = wrappers.get(target)
    if (cached) return cached

    const proxy: object = new Proxy(target, {
      get(obj, prop) {
        const member = Reflect.get(obj, prop, obj)
        if (typeof member !== 'function') return member

        if (typeof prop === 'string' && SQLITE_WRITE_TERMINALS.has(prop)) {
          return (...args: unknown[]) => serializeSqliteWrite(() => Reflect.apply(member, obj, args))
        }

        return (...args: unknown[]) => {
          const mappedArgs = args.map(arg => typeof arg === 'function'
            ? function (this: unknown, ...inner: unknown[]) {
                return Reflect.apply(arg, this, inner.map(v => v === obj ? proxy : v))
              }
            : arg)
          const res = Reflect.apply(member, obj, mappedArgs)
          if (res === obj) return proxy

          if (res && typeof res === 'object' && !isPromise(res)
            && (typeof Reflect.get(res, 'execute') === 'function' || typeof Reflect.get(res, 'toSQL') === 'function'))
            return wrap(res)

          return res
        }
      },
    })
    wrappers.set(target, proxy)
    return proxy
  }

  return wrap(value as object) as T
}

function wrapDbWriteBuilder<T>(value: T): T {
  if (isPretending())
    return wrapPretendQuery(value)

  return wrapBeforeQueryBuilder(guardTransactionQuery(wrapSqliteWriteBuilder(attachBuilderHelpers(value))))
}

function wrapSqliteWriteUnsafe<TRow = UnsafeRow>(query: string, params?: unknown[]): UnsafeReturn<TRow> {
  const base = getDb().unsafe(query, params)
  if (!isLocalSqliteDialect())
    return base as unknown as UnsafeReturn<TRow>

  const runWrite = () => serializeSqliteWrite(() => {
    const handle = activeTransactionConnection() ? base : getDb().unsafe(query, params)
    return (handle as unknown as { execute: () => unknown }).execute()
  })

  return new Proxy(base as unknown as Record<string | symbol, unknown>, {
    get(obj, prop) {
      if (prop === 'execute')
        return runWrite

      if (prop === 'then') {
        return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => {
          try {
            return Promise.resolve(runWrite()).then(onFulfilled, onRejected)
          }
          catch (error) {
            return Promise.reject(error).then(onFulfilled, onRejected)
          }
        }
      }

      const member = Reflect.get(obj, prop, obj)
      return typeof member === 'function' ? member.bind(obj) : member
    },
  }) as unknown as UnsafeReturn<TRow>
}

function unsafeDatabase<TRow = UnsafeRow>(query: string, params?: unknown[]): UnsafeReturn<TRow> {
  if (isPretending())
    return createPretendUnsafeHandle(query, params) as unknown as UnsafeReturn<TRow>

  const readOnly = isReadOnlyRawSql(query)
  if (!readOnly)
    markContextWrote()
  const handle = readOnly ? getDb().unsafe(query, params) : wrapSqliteWriteUnsafe<TRow>(query, params)
  return wrapBeforeQueryBuilder(guardTransactionQuery(handle)) as unknown as UnsafeReturn<TRow>
}

function unsafeExplicitReadDatabase<TRow = UnsafeRow>(query: string, params?: unknown[]): UnsafeReturn<TRow> {
  if (isPretending())
    return createPretendUnsafeHandle(query, params) as unknown as UnsafeReturn<TRow>

  return wrapBeforeQueryBuilder(guardTransactionQuery(getExplicitReadDb().unsafe(query, params))) as unknown as UnsafeReturn<TRow>
}

function insertIntoDatabase(table: string): unknown {
  if (!isPretending()) markContextWrote()
  return wrapDbWriteBuilder(getDb().insertInto(table))
}

function updateTableDatabase(table: string): unknown {
  if (!isPretending()) markContextWrote()
  return wrapDbWriteBuilder(getDb().updateTable(table))
}

function deleteFromDatabase(table: string): unknown {
  if (!isPretending()) markContextWrote()
  return wrapDbWriteBuilder(getDb().deleteFrom(table))
}

function tableDatabase(table: string): unknown {
  return wrapDbBuilder(getDb().table(table))
}

function selectDatabase(table: string, ...columns: string[]): unknown {
  return wrapDbBuilder(getReadDb().select(table, ...columns))
}

function selectFromSubDatabase(subquery: unknown, alias: string): unknown {
  return wrapDbBuilder(getReadDb().selectFromSub(subquery as { toSQL: () => string }, alias))
}

function tableExplicitReadDatabase(table: string): unknown {
  return wrapDbBuilder(getExplicitReadDb().table(table))
}

function selectExplicitReadDatabase(table: string, ...columns: string[]): unknown {
  return wrapDbBuilder(getExplicitReadDb().select(table, ...columns))
}

function selectFromSubExplicitReadDatabase(subquery: unknown, alias: string): unknown {
  return wrapDbBuilder(getExplicitReadDb().selectFromSub(subquery as { toSQL: () => string }, alias))
}

/** A reusable decorator owns no connection until it is invoked. */
function transactionalDatabase<TArgs extends unknown[], R>(
  callback: (tx: RawQueryBuilder, ...args: TArgs) => R,
  options?: Parameters<RawQueryBuilder['transaction']>[1],
): (...args: TArgs) => R {
  return (...args) => getDb().transaction(tx => callback(tx, ...args), options)
}

/**
 * Lazy fallback for the query-builder surface. The common facade properties
 * live on `db` itself below, so `db.selectFrom()` does not enter a Proxy on
 * every read; uncommon methods still resolve lazily through this prototype.
 */
const dbFallback = new Proxy({} as Db, {
  get(_target, prop) {
    // Reads consult the router; everything else (transactions, DDL, raw
    // `unsafe`) stays on the primary unconditionally. `unsafe` is a
    // deliberate omission — its SQL is opaque here, so it could be a write,
    // and routing it on a guess would be the worst kind of wrong.
    const resolveInstance = typeof prop === 'string' && READ_ENTRY_POINTS.has(prop) ? getReadDb : getDb
    const instance = resolveInstance()

    const value = (instance as unknown as Record<string | symbol, unknown>)[prop]
    if (typeof value === 'function') {
      return forwardDatabaseMethod(prop, resolveInstance)
    }

    return value
  },
})

/** Retained eager helpers must resolve and validate before they issue SQL. */
function forwardDatabaseMethod(prop: string | symbol, resolveInstance: () => RawQueryBuilder): (...args: unknown[]) => unknown {
  const scope = transactionConnection.getStore()
  return (...args) => {
    if (scope) {
      assertTransactionConnection(scope)
      if (transactionConnection.getStore() !== scope)
        throw new Error('A transaction query must execute in the callback that created it.')
    }

    const instance = resolveInstance()
    const isWriteProp = typeof prop === 'string' && WRITE_ENTRY_POINTS.has(prop)
    if (isWriteProp)
      markContextWrote()

    if (prop === 'transaction' && hasBeforeQueryHooks()) {
      return runBeforeQueryHooks().then(() =>
        guardTransactionQuery(Reflect.apply(Reflect.get(instance, prop), instance, args)),
      )
    }

    if (prop === 'unsafe' && typeof args[0] === 'string' && !isReadOnlyRawSql(args[0])) {
      if (isPretending())
        return createPretendUnsafeHandle(args[0], args[1] as unknown[] | undefined)

      markContextWrote()
      return wrapBeforeQueryBuilder(guardTransactionQuery(wrapSqliteWriteUnsafe(args[0], args[1] as unknown[] | undefined)))
    }

    if (isWriteProp) {
      if (WRITE_CHAIN_ENTRY_POINTS.has(prop as string))
        return wrapDbWriteBuilder(Reflect.apply(Reflect.get(instance, prop), instance, args))

      return serializeSqliteWrite(() =>
        wrapBeforeQueryBuilder(guardTransactionQuery(Reflect.apply(Reflect.get(instance, prop), instance, args))),
      )
    }

    return wrapBeforeQueryBuilder(guardTransactionQuery(Reflect.apply(Reflect.get(instance, prop), instance, args)))
  }
}

/**
 * Lazy query-builder facade. Own properties bypass the Proxy prototype while
 * preserving the same connection-on-first-use behavior.
 */
export const db: Db = Object.create(dbFallback) as Db
Object.defineProperties(db, {
  connection: { value: namedConnection },
  deleteFrom: { value: deleteFromDatabase },
  fn: { value: aggregateFunctions },
  insertInto: { value: insertIntoDatabase },
  isDestructiveCommandsProhibited: { value: isDestructiveCommandsProhibited },
  pretend: { value: pretend },
  primary: { get: () => primaryDb },
  prohibitDestructiveCommands: { value: prohibitDestructiveCommands },
  read: { get: () => readDb },
  select: { value: selectDatabase },
  selectFrom: { value: selectFromDatabase },
  selectFromSub: { value: selectFromSubDatabase },
  table: { value: tableDatabase },
  transactional: { value: transactionalDatabase },
  unsafe: { value: unsafeDatabase },
  updateTable: { value: updateTableDatabase },
  whenQueryingForLongerThan: { value: whenQueryingForLongerThan },
})

/** Laravel-style uppercase alias for `db` (`DB.prohibitDestructiveCommands(...)`, etc.). */
export { db as DB }

/**
 * Replica-routed handle exposed as `db.read`.
 *
 * Its common properties use the same facade shape as `db`; the Proxy
 * prototype retains the complete builder surface without putting common
 * SQLite reads through the generic builder.
 */
const readDbFallback = new Proxy({} as Db, {
  get(_target, prop) {
    const instance = getExplicitReadDb()
    const value = (instance as unknown as Record<string | symbol, unknown>)[prop]
    if (typeof value === 'function') {
      return forwardDatabaseMethod(prop, getExplicitReadDb)
    }

    return value
  },
})

export const readDb: Omit<Db, 'read' | 'primary' | 'connection'> = Object.create(readDbFallback) as Omit<Db, 'read' | 'primary' | 'connection'>
Object.defineProperties(readDb, {
  fn: { value: aggregateFunctions },
  select: { value: selectExplicitReadDatabase },
  selectFrom: { value: selectFromExplicitReadDatabase },
  selectFromSub: { value: selectFromSubExplicitReadDatabase },
  table: { value: tableExplicitReadDatabase },
  transactional: { value: transactionalDatabase },
  unsafe: { value: unsafeExplicitReadDatabase },
})

// Authentication and other consistency-sensitive reads must see committed
// primary state even when the application opts into automatic replica reads.
// Resolve lazily through getDb so an active transaction remains authoritative;
// forwardDatabaseMethod also guards retained methods after that scope ends.
const primaryDb = new Proxy({} as Omit<Db, 'read' | 'primary' | 'connection'>, {
  get(_target, prop) {
    const instance = getDb()
    const value = Reflect.get(instance, prop)
    return typeof value === 'function' ? forwardDatabaseMethod(prop, getDb) : value
  },
})

// `setConfig` is exported lazily above to avoid eager query-builder loading.
