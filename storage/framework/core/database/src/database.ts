/**
 * Database - Main database initialization and management class
 *
 * This class provides a clean interface for initializing and managing
 * database connections using bun-query-builder. It supports seamless
 * driver switching between SQLite, MySQL, and PostgreSQL.
 */

import { isVitessSharded, toQueryBuilderDialect } from './dialect'
import { isDestructiveCommandsProhibited, prohibitDestructiveCommands } from './destructive-commands'
import type { PretendedQuery } from './pretend'
import { pretend } from './pretend'
import type { SlowQueryCallback, WhenQueryingForLongerThanOptions } from './slow-query'
import { whenQueryingForLongerThan } from './slow-query'
import { qbSnapshotDir, resetDatabaseConnection } from './utils'
import type { QueryBuilderConfig, StacksDialect } from '@stacksjs/query-builder'
import { createQueryBuilder, setConfig } from '@stacksjs/query-builder'
import { env as stacksEnv } from '@stacksjs/env'
import type { PragmaValue, PreparedStatementOptions, SqlitePreparedStatement, StandaloneConnection } from './named-connections'
import { createConnection } from './named-connections'

export interface DatabaseConnectionConfig {
  /** Database name or file path (for SQLite) */
  database: string
  /** Database host (not used for SQLite) */
  host?: string
  /** Database port */
  port?: number
  /** Database username */
  username?: string
  /** Database password */
  password?: string
  /** Full connection URL (overrides other options). For Turso, the libSQL URL. */
  url?: string
  /** Turso / libSQL database token. A secret: never logged. */
  authToken?: string
  /** Whether a Vitess keyspace is split across shards. */
  sharded?: boolean
  /**
   * SQLite: open the file read-only. Every write is refused with a
   * `ReadOnlyConnectionError` before it reaches the file.
   */
  readonly?: boolean
  /** SQLite: open with `immutable=1` (no locking; nothing may write the file). Implies `readonly`. */
  immutable?: boolean
  /** SQLite: PRAGMAs applied when the file is opened, e.g. `{ mmap_size: 268435456 }`. */
  pragmas?: Record<string, PragmaValue>
}

/**
 * A SQLite connection with its own options gets its own handle, rather than
 * reconfiguring the process-wide connection the `db` facade uses.
 */
function wantsOwnHandle(driver: StacksDialect, connection: DatabaseConnectionConfig): boolean {
  return driver === 'sqlite' && Boolean(connection.readonly || connection.immutable || connection.pragmas)
}

export interface DatabaseOptions {
  /** The database driver to use */
  driver: StacksDialect
  /** Connection configuration */
  connection: DatabaseConnectionConfig
  /** Enable verbose logging */
  verbose?: boolean
  /** Timestamp column configuration */
  timestamps?: {
    createdAt?: string
    updatedAt?: string
    defaultOrderColumn?: string
  }
  /** Soft delete configuration */
  softDeletes?: {
    enabled?: boolean
    column?: string
    defaultFilter?: boolean
  }
  /** Model hooks */
  hooks?: QueryBuilderConfig['hooks']
}

/**
 * Database class for managing database connections
 *
 * @example
 * ```ts
 * // Initialize with SQLite
 * const db = new Database({
 *   driver: 'sqlite',
 *   connection: { database: 'database/app.sqlite' }
 * })
 *
 * // Initialize with PostgreSQL
 * const db = new Database({
 *   driver: 'postgres',
 *   connection: {
 *     database: 'myapp',
 *     host: 'localhost',
 *     port: 5432,
 *     username: 'postgres',
 *     password: 'secret'
 *   }
 * })
 *
 * // Use the query builder
 * const users = await db.query.selectFrom('users').where('active', '=', true).get()
 * ```
 */
export class Database {
  private _queryBuilder: ReturnType<typeof createQueryBuilder> | null = null
  private _options: DatabaseOptions
  private _initialized = false
  private _ownConnection: StandaloneConnection | null = null
  /** A plain SQLite file's own connection, opened by the first `prepare()`. */
  private _statementConnection: StandaloneConnection | null = null

  constructor(options: DatabaseOptions) {
    this._options = {
      verbose: false,
      timestamps: {
        createdAt: 'created_at',
        updatedAt: 'updated_at',
        defaultOrderColumn: 'created_at',
      },
      softDeletes: {
        enabled: false,
        column: 'deleted_at',
        defaultFilter: true,
      },
      ...options,
    }
  }

  /**
   * Get the current database driver
   */
  get driver(): StacksDialect {
    return this._options.driver
  }

  /**
   * Get the connection configuration
   */
  get connection(): DatabaseConnectionConfig {
    return this._options.connection
  }

  /**
   * Check if the database is initialized
   */
  get isInitialized(): boolean {
    return this._initialized
  }

  /**
   * Get the query builder instance
   * Lazily initializes the connection on first access
   */
  get query(): ReturnType<typeof createQueryBuilder> {
    if (!this._queryBuilder) {
      this.initialize()
    }

    return this._queryBuilder!
  }

  /**
   * Prepare a statement once and run it synchronously: the path for hot
   * lookups on a SQLite file, where the query builder's per-call cost would
   * dominate (stacksjs/stacks#3630).
   *
   * ```ts
   * const addresses = createSqliteDatabase('storage/data/addresses.sqlite', { readonly: true })
   * const byId = addresses.prepare<{ hn: Uint8Array }>('SELECT hn FROM street WHERE id = ?', { safeIntegers: true })
   * const row = byId.get(42n)
   * ```
   *
   * On a `readonly` database a statement that writes throws
   * `ReadOnlyConnectionError`. Statements re-prepare themselves after the
   * file is reopened.
   */
  prepare<Row = Record<string, unknown>>(sql: string, options?: PreparedStatementOptions): SqlitePreparedStatement<Row> {
    if (this._options.driver !== 'sqlite')
      throw new Error(`[database] prepare() runs on SQLite only; this database uses ${this._options.driver}. Use the query builder.`)
    this.initialize()
    if (this._ownConnection)
      return this._ownConnection.prepare<Row>(sql, options)
    const { database } = this._options.connection
    this._statementConnection ??= createConnection(database, { driver: 'sqlite', database })
    return this._statementConnection.prepare<Row>(sql, options)
  }

  /**
   * Initialize the database connection
   * Called automatically on first query access
   */
  initialize(): void {
    if (this._initialized) return

    if (wantsOwnHandle(this._options.driver, this._options.connection)) {
      const { database, readonly, immutable, pragmas } = this._options.connection
      this._ownConnection = createConnection(database, { driver: 'sqlite', database, readonly, immutable, pragmas })
      this._queryBuilder = this._ownConnection.builder
      this._initialized = true
      return
    }

    // Configure bun-query-builder
    setConfig({
      // See qbSnapshotDir: setConfig replaces the config wholesale, so
      // every call site has to carry this or `.qb` returns to the root.
      snapshotDir: qbSnapshotDir(),
      // Collapsed, not passed through: Stacks accepts dialects the query
      // builder has no renderer for (they diverge only in DDL), and handing
      // one of those down verbatim makes it fall back to its default
      // dialect and render the wrong SQL against a live connection.
      dialect: toQueryBuilderDialect(this._options.driver),
      vitess: {
        sharded: isVitessSharded(this._options.connection.sharded),
      },
      // `url`/`authToken` named even when absent: `setConfig` merges this
      // section, and a libSQL URL left over from an earlier Turso
      // connection would otherwise keep every query on the server.
      database: { url: undefined, authToken: undefined, ...this._options.connection },
      verbose: this._options.verbose,
      timestamps: this._options.timestamps,
      softDeletes: this._options.softDeletes,
      hooks: this._options.hooks,
    })

    // Create the query builder instance. stacksjs/stacks#1951 — the wrapped
    // createQueryBuilder bootstraps fresh sqlite connections with the FK
    // pragmas, so no explicit applySqlitePragmas call is needed here.
    this._queryBuilder = createQueryBuilder()
    this._initialized = true
  }

  /**
   * Switch to a different database driver
   * This will close the current connection and create a new one
   */
  switchDriver(driver: StacksDialect, connection: DatabaseConnectionConfig): void {
    // Close existing connection if any
    this.close()

    // Update options
    this._options.driver = driver
    this._options.connection = connection
    this._initialized = false

    // Reinitialize
    this.initialize()
  }

  /**
   * Close the database connection.
   *
   * Returns a `Promise<void>` that resolves once the underlying
   * `bun-query-builder` close call has drained its connections.
   * Previously this was `close(): void` and the underlying async
   * `close()` was called without `await`, so the method returned
   * before pooled connections were released — callers waiting on
   * `await database.close()` saw an immediate resolve and the
   * process could exit mid-shutdown with sockets still open
   * (stacksjs/stacks#1862 L-36).
   */
  async close(): Promise<void> {
    if (this._statementConnection) {
      const statements = this._statementConnection
      this._statementConnection = null
      await statements.close()
    }

    if (this._ownConnection) {
      // Its own handle: closing it leaves the process-wide connection alone.
      const own = this._ownConnection
      this._ownConnection = null
      this._queryBuilder = null
      this._initialized = false
      await own.close()
      return
    }

    if (this._queryBuilder && typeof (this._queryBuilder as { close?: () => Promise<void> | void }).close === 'function') {
      await (this._queryBuilder as { close: () => Promise<void> | void }).close()
    }

    this._queryBuilder = null
    this._initialized = false

    /*
     * The connection this just closed is process-wide, so the `db` proxy's own
     * cached query-builder is now holding a closed handle - the exact state
     * `resetDatabaseConnection` documents and exists to clear. Without this,
     * closing ANY Database instance left the next `db` query throwing
     * `RangeError: Cannot use a closed database` rather than opening a fresh
     * connection, and nothing in between said why (stacksjs/stacks#2415).
     *
     * It showed up as two failures in `core/email`, which queries suppressions
     * through the proxy: `integration.test.ts` closes an in-memory Database to
     * assert `isInitialized` flips, and every later file in the run inherited
     * the dead handle.
     */
    resetDatabaseConnection()
  }

  static prohibitDestructiveCommands(prohibit: boolean = true): void {
    prohibitDestructiveCommands(prohibit)
  }

  static isDestructiveCommandsProhibited(): boolean {
    return isDestructiveCommandsProhibited()
  }

  static pretend(callback: () => unknown | Promise<unknown>): Promise<PretendedQuery[]> {
    return pretend(callback)
  }

  static whenQueryingForLongerThan(
    thresholdMs: number,
    callback: SlowQueryCallback,
    options?: WhenQueryingForLongerThanOptions,
  ): () => void {
    return whenQueryingForLongerThan(thresholdMs, callback, options)
  }

  /**
   * Create a new Database instance from Stacks config
   */
  static fromConfig(config: {
    default: StacksDialect
    connections: {
      sqlite?: { database: string }
      mysql?: { name: string, host?: string, port?: number, username?: string, password?: string }
      singlestore?: { name: string, host?: string, port?: number, username?: string, password?: string }
      postgres?: { name: string, host?: string, port?: number, username?: string, password?: string }
      turso?: { url?: string, authToken?: string }
    }
  }, env?: string): Database {
    const driver = config.default
    let connection: DatabaseConnectionConfig

    switch (driver) {
      case 'sqlite': {
        const dbPath = env === 'testing'
          ? config.connections.sqlite?.database?.replace('.sqlite', '_testing.sqlite') || 'database/stacks_testing.sqlite'
          : config.connections.sqlite?.database || 'database/stacks.sqlite'
        connection = { database: dbPath }
        break
      }

      case 'mysql': {
        const mysql = config.connections.mysql
        connection = {
          database: mysql?.name || 'stacks',
          host: mysql?.host || '127.0.0.1',
          port: mysql?.port || 3306,
          username: mysql?.username || 'root',
          password: mysql?.password || '',
        }
        break
      }

      // SingleStore connects over the MySQL wire protocol (port 3306). The
      // dialect stays 'singlestore' end-to-end so bun-query-builder's
      // SingleStore driver + isMysqlLike behavior apply, and the migration
      // generator emits distributed-table DDL (no FKs, SHARD KEY).
      case 'singlestore': {
        const singlestore = config.connections.singlestore
        connection = {
          database: singlestore?.name || 'stacks',
          host: singlestore?.host || '127.0.0.1',
          port: singlestore?.port || 3306,
          username: singlestore?.username || 'root',
          password: singlestore?.password || '',
        }
        break
      }

      case 'postgres': {
        const postgres = config.connections.postgres
        const dbName = postgres?.name || 'stacks'
        connection = {
          database: env === 'testing' ? `${dbName}_testing` : dbName,
          host: postgres?.host || '127.0.0.1',
          port: postgres?.port || 5432,
          username: postgres?.username || '',
          password: postgres?.password || '',
        }
        break
      }

      // SQLite over a libSQL server. The URL is both where it is and what
      // selects bun-query-builder's network transport.
      case 'turso': {
        const turso = config.connections.turso
        if (!turso?.url)
          throw new Error('[database] DB_CONNECTION=turso needs connections.turso.url (TURSO_DATABASE_URL).')
        connection = { database: turso.url, url: turso.url, authToken: turso.authToken || undefined }
        break
      }

      case 'dynamodb' as StacksDialect:
        // DynamoDB has no SQL connection — it's accessed via the
        // dedicated entity-style `dynamo.entity(...)` API instead. Set
        // DB_CONNECTION to sqlite/mysql/postgres if you want the SQL
        // path (migrations, ORM models, query builder)
        // (stacksjs/stacks#1876 D-4). Throwing here means a
        // mis-configured env surfaces immediately instead of silently
        // falling back to an in-memory SQLite that loses data on restart.
        throw new Error(
          '[database] DB_CONNECTION=dynamodb is not a SQL driver. '
          + 'Use the entity-style `dynamo.entity(...)` API for DynamoDB access, '
          + 'or set DB_CONNECTION to sqlite/mysql/postgres for SQL workloads.',
        )

      default:
        // An unrecognized DB_CONNECTION used to silently land here and
        // get an in-memory SQLite — a worst-case "it works on my machine"
        // surprise. Loud-fail instead.
        throw new Error(
          `[database] Unknown DB_CONNECTION "${String(driver)}". Allowed values: sqlite, mysql, postgres, singlestore, vitess, turso.`,
        )
    }

    return new Database({
      driver,
      connection,
      verbose: env !== 'production',
    })
  }

  /**
   * Create a new Database instance from environment variables
   */
  static fromEnv(): Database {
    // Uses the typed env proxy from @stacksjs/env (imported at top of file as stacksEnv)
    const configured = String(stacksEnv.DB_CONNECTION || 'sqlite')
    const driver = (configured === 'libsql' ? 'turso' : configured) as StacksDialect

    let connection: DatabaseConnectionConfig

    switch (driver) {
      case 'sqlite':
        connection = {
          database: stacksEnv.DB_DATABASE || 'database/stacks.sqlite',
        }
        break

      case 'mysql':
      // SingleStore uses the MySQL port/wire, so its env-derived connection
      // is identical to MySQL's.
      case 'singlestore':
        connection = {
          database: stacksEnv.DB_DATABASE || 'stacks',
          host: stacksEnv.DB_HOST || '127.0.0.1',
          port: stacksEnv.DB_PORT || 3306,
          username: stacksEnv.DB_USERNAME || 'root',
          password: stacksEnv.DB_PASSWORD || '',
        }
        break

      case 'postgres':
        connection = {
          database: stacksEnv.DB_DATABASE || 'stacks',
          host: stacksEnv.DB_HOST || '127.0.0.1',
          port: stacksEnv.DB_PORT || 5432,
          username: stacksEnv.DB_USERNAME || '',
          password: stacksEnv.DB_PASSWORD || '',
        }
        break

      case 'turso': {
        const url = stacksEnv.TURSO_DATABASE_URL || ''
        if (!url)
          throw new Error('[database] DB_CONNECTION=turso needs TURSO_DATABASE_URL.')
        connection = { database: url, url, authToken: stacksEnv.TURSO_AUTH_TOKEN || undefined }
        break
      }

      default:
        connection = { database: ':memory:' }
    }

    return new Database({
      driver,
      connection,
      verbose: stacksEnv.APP_ENV !== 'prod',
    })
  }
}

/**
 * Create a database connection with the given options
 */
export function createDatabase(options: DatabaseOptions): Database {
  return new Database(options)
}

/**
 * Create a SQLite database connection.
 *
 * With `readonly`, `immutable` or `pragmas` the file gets its own handle,
 * leaving the process-wide connection untouched:
 *
 * ```ts
 * const addresses = createSqliteDatabase('storage/data/addresses.sqlite', { readonly: true, pragmas: { mmap_size: 268435456 } })
 * await addresses.query.selectFrom('streets').where('id', '=', 7).first()
 * ```
 */
export function createSqliteDatabase(
  database: string,
  options?: Partial<Omit<DatabaseOptions, 'driver' | 'connection'>> & Pick<DatabaseConnectionConfig, 'readonly' | 'immutable' | 'pragmas'>,
): Database {
  const { readonly, immutable, pragmas, ...rest } = options ?? {}
  return new Database({
    driver: 'sqlite',
    connection: { database, readonly, immutable, pragmas },
    ...rest,
  })
}

/**
 * Create a Turso / libSQL database connection.
 *
 * SQLite's SQL over the network: `url` is `libsql://<db>-<org>.turso.io` (or
 * `http://127.0.0.1:8080` for `turso dev`), and `authToken` the database token.
 */
export function createTursoDatabase(url: string, authToken?: string, options?: Partial<Omit<DatabaseOptions, 'driver' | 'connection'>>): Database {
  return new Database({
    driver: 'turso',
    connection: { database: url, url, authToken },
    ...options,
  })
}

/**
 * Create a PostgreSQL database connection
 */
export function createPostgresDatabase(connection: DatabaseConnectionConfig, options?: Partial<Omit<DatabaseOptions, 'driver' | 'connection'>>): Database {
  return new Database({
    driver: 'postgres',
    connection,
    ...options,
  })
}

/**
 * Create a MySQL database connection
 */
export function createMysqlDatabase(connection: DatabaseConnectionConfig, options?: Partial<Omit<DatabaseOptions, 'driver' | 'connection'>>): Database {
  return new Database({
    driver: 'mysql',
    connection,
    ...options,
  })
}
