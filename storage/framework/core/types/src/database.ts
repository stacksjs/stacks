import type { SupportedDialect } from 'bun-query-builder'

/**
 * Connection pool tuning.
 *
 * Every knob is optional — an omitted pool leaves the driver on its own
 * defaults, which is correct for a single-server app that has never had to
 * think about pooling. Ignored for SQLite, which is embedded and
 * single-connection.
 */
export interface PoolOptions {
  /** Maximum simultaneous connections. */
  max?: number
  /** Minimum idle connections kept warm. */
  min?: number
  /** Close a connection after it has been idle this long. */
  idleTimeoutMs?: number
  /** Give up waiting for a free connection after this long. */
  acquireTimeoutMs?: number
  /** Recycle a connection at this age regardless of health. */
  maxLifetimeMs?: number
  /** Reconnect automatically after the server drops a connection. */
  autoReconnect?: boolean
  /**
   * Keep each query as a named prepared statement on its connection (Bun
   * SQL's `prepare`; on by default). `false` plans each query afresh, so a
   * migration that changes a table under `SELECT *` does not leave the
   * running process failing that query with "cached plan must not change
   * result type" until it restarts.
   */
  preparedStatements?: boolean
}

/**
 * A read replica of the connection it is declared on.
 *
 * Only `host` is required: port, credentials, and database name are
 * inherited from the primary, because a replica is the same database on a
 * different host. Requiring them per replica is how host lists drift out
 * of sync with a rotated password.
 */
export interface ReplicaOptions {
  /** Replica hostname. */
  host: string
  /** Defaults to the primary's port. */
  port?: number
  /** Defaults to the primary's username. */
  username?: string
  /** Defaults to the primary's password. */
  password?: string
  /** Relative share of read traffic under the `weighted` strategy. */
  weight?: number
}

/** How reads are distributed across replicas. */
export interface ReadPolicyOptions {
  /**
   * Route plain reads to a replica without the caller asking.
   *
   * Defaults to false. Replication is asynchronous, so enabling this
   * accepts that a read may not see a write that just committed. Reads
   * stay on the primary inside a transaction and after a write in the same
   * async context, which covers read-your-writes for a typical request.
   */
  autoRoute?: boolean
  /** Replica selection strategy. Defaults to `round-robin`. */
  strategy?: 'round-robin' | 'weighted' | 'random'
}

/** Fields shared by every client-server connection. */
export interface NetworkedConnectionOptions {
  pool?: PoolOptions
  replicas?: ReplicaOptions[]
}

/**
 * Where `buddy db:backup` copies a dump so that losing the instance does not
 * lose the data.
 *
 * `managedServices: { postgres: true }` puts the database on the same disk as
 * the web process. A dump written next to it survives a bad migration and
 * nothing else, which is why the deploy warns about it until this is set.
 * stacksjs/stacks#2313.
 */
export interface DatabaseBackupOptions {
  /**
   * `s3://bucket/prefix` or `disk://name/prefix`, naming a disk from
   * `config/filesystems.ts`. The scaffolded `config/cloud.ts` provisions an
   * encrypted, versioned `backups` bucket, so `disk://backups` usually needs
   * no new credentials.
   *
   * `s3://bucket/prefix` is the bucket it names. Only how to reach it comes
   * from `filesystems.s3` (region, endpoint, path style, credentials); that
   * disk's own bucket and prefix are not used.
   *
   * A local path is deliberately not accepted: `--out` already writes locally,
   * and a second copy on the same disk is not a backup of the box.
   *
   * `DB_BACKUP_DESTINATION` overrides this, so a deploy can set it without
   * editing config.
   */
  destination?: string
  /**
   * How many dumps to keep on the instance, the newest first. Applies to the
   * pre-migration dump a deploy takes too, which passes no `--retain`.
   *
   * `DB_BACKUP_RETAIN` overrides this, and the `--retain` flag overrides both.
   *
   * @default 7
   */
  retain?: number
  /**
   * How many seconds a dump may run before it is stopped and the backup fails.
   * A deploy waits on its pre-migration dump, so this is what turns a dump
   * that never finishes into an error instead of a deploy that never ends.
   *
   * `DB_BACKUP_TIMEOUT` overrides this, and the `--timeout` flag overrides both.
   *
   * @default 3600
   */
  timeout?: number
  /**
   * Where dumps are written on this machine, and where `db:backups`,
   * `db:restore` and `db:restore-test` look for them. `buddy deploy` sets
   * `DB_BACKUP_DIR` to the project's shared backups directory, outside every
   * release, so the dumps a deploy takes and the ones the scheduler takes sit
   * together.
   *
   * `DB_BACKUP_DIR` overrides this, and the `--out` flag overrides both.
   *
   * @default 'storage/backups/database'
   */
  dir?: string
  /**
   * The backup key, written `base64:` and 32 random bytes, as
   * `buddy db:backup-key` prints one. With a key, every dump is encrypted on
   * this machine before it is written, so the dumps in the backups directory
   * and in the bucket are unreadable without it (stacksjs/stacks#3617).
   *
   * Keep a copy of the key somewhere other than the backups and the box: a
   * dump cannot be restored without the key it was made with.
   *
   * `DB_BACKUP_KEY` overrides this.
   */
  key?: string
  /**
   * Refuse to write a dump without a backup key, rather than write it in
   * plaintext. A key encrypts dumps whether or not this is set.
   *
   * @default false, and true under a compliance profile
   */
  encrypt?: boolean
  /**
   * In production (`APP_ENV=production`), fail a backup that has no
   * `destination` to copy it to, rather than keep it only on the instance.
   *
   * @default false, and true under a compliance profile
   */
  requireDestination?: boolean
  /**
   * Take a backup every day, at 02:30 in the app's timezone, from the
   * scheduler.
   *
   * @default false, and true under a compliance profile
   */
  schedule?: boolean
  /**
   * Run `buddy db:restore-test` on the first day of every month: restore the
   * newest dump into a scratch database, compare its row counts with the ones
   * recorded when the dump was taken, and write a dated receipt.
   *
   * @default false, and true under a compliance profile
   */
  restoreTest?: boolean
  /**
   * The scratch database `db:restore-test` creates, restores into and drops,
   * for Postgres and MySQL. The database user needs the right to create it.
   *
   * @default '<database>_restore_test'
   */
  restoreTestDatabase?: string
}

/**
 * A named connection in `config/database.ts`: a database beside the default
 * one, such as a read-only SQLite data file.
 *
 * ```ts
 * addresses: {
 *   driver: 'sqlite',
 *   database: 'storage/data/addresses.sqlite',
 *   readonly: true,
 *   pragmas: { mmap_size: 268_435_456 },
 * } satisfies NamedDatabaseConnectionOptions,
 * ```
 */
export interface NamedDatabaseConnectionOptions {
  driver: 'sqlite' | 'postgres' | 'mysql'
  /** SQLite: the file path. Postgres/MySQL: the database name. */
  database?: string
  /** Alias for `database`, for SQLite data files. */
  path?: string
  /** Postgres/MySQL: a full connection URL. */
  url?: string
  host?: string
  port?: number
  username?: string
  password?: string
  /** Refuse every write; SQLite files are also opened read-only. */
  readonly?: boolean
  /** SQLite: open with `immutable=1`. Implies `readonly`. */
  immutable?: boolean
  /** SQLite: PRAGMAs applied to every handle, e.g. `{ mmap_size: 268435456 }`. */
  pragmas?: Record<string, string | number | boolean>
}

/**
 * Named connections sit beside the driver-keyed ones. Typed loosely because a
 * TypeScript index signature would otherwise constrain the built-in keys too;
 * `satisfies NamedDatabaseConnectionOptions` types one, and the framework
 * validates each at runtime.
 */
export interface NamedDatabaseConnections {
  [name: string]: unknown
}

export interface DatabaseOptions {
  /** `turso` (alias `libsql`) is SQLite over the network: the `sqlite` dialect with a libSQL connection. */
  default: SupportedDialect | 'turso' | 'libsql'
  logging?: boolean
  /** Where dumps go so they outlive the instance. Unset means local-only. */
  backups?: DatabaseBackupOptions
  /** The transactional outbox (`Outbox.record()`). */
  outbox?: {
    /**
     * Have the scheduler relay `outbox_messages` every minute: to the listeners
     * of the event each topic names, or to `setDefaultOutboxRelayHandler()`. A
     * message nothing takes fails after its last attempt. Leave it off when the
     * app calls `Outbox.relay()` itself, or the two compete for messages.
     * @default false
     */
    relay?: boolean
  }
  /**
   * The driver-keyed connections, plus any named connections: another key
   * whose value names a `driver` (see {@link NamedDatabaseConnectionOptions}),
   * queried through `db.connection(name)` and never migrated or seeded.
   */
  connections: NamedDatabaseConnections & {
    mysql?: NetworkedConnectionOptions & {
      url?: string
      host?: string
      port?: number
      name?: string
      username?: string
      password?: string
      prefix?: string
    }

    // SingleStore is MySQL wire-compatible (port 3306); it shares MySQL's
    // connection shape and adds an optional `ssl` flag for managed (Helios)
    // endpoints, which require TLS.
    singlestore?: NetworkedConnectionOptions & {
      url?: string
      host?: string
      port?: number
      name?: string
      username?: string
      password?: string
      prefix?: string
      ssl?: boolean
    }

    /**
     * Vitess shards MySQL behind vtgate, which speaks the MySQL wire
     * protocol, so this shares MySQL's connection shape. Two differences
     * matter: `name` is a KEYSPACE (Vitess's unit of sharding), and the
     * port is vtgate's 15306 — 3306 would reach one tablet's mysqld and
     * bypass sharding entirely.
     */
    vitess?: NetworkedConnectionOptions & {
      url?: string
      host?: string
      port?: number
      name?: string
      username?: string
      password?: string
      prefix?: string
      ssl?: boolean
      /** Pin this connection to a tablet type, e.g. `keyspace@replica`. */
      tabletType?: 'primary' | 'replica' | 'rdonly'
      /** Whether this keyspace is split across shards. Defaults to true. */
      sharded?: boolean
    }

    sqlite: {
      url?: string
      database?: string
      prefix?: string
      /** Additional PRAGMA statements appended after SQLITE_BOOTSTRAP_PRAGMAS on every connection. */
      pragmas?: string[]
    }

    /**
     * Turso / libSQL. SQLite's SQL over Hrana-over-HTTP, so it shares the
     * SQLite migration corpus and every dialect rule; only the connection
     * differs. Selected with `DB_CONNECTION=turso` (or `libsql`).
     */
    turso?: {
      /** `libsql://<db>-<org>.turso.io`, or `http://127.0.0.1:8080` for `turso dev`. */
      url?: string
      /** Database token. A secret: never logged. */
      authToken?: string
      prefix?: string
    }

    dynamodb?: {
      key?: string
      secret?: string
      region?: string
      prefix?: string
      endpoint?: string
    }

    postgres?: NetworkedConnectionOptions & {
      url?: string
      host?: string
      port?: number
      name?: string
      username?: string
      password?: string
      prefix?: string
    }
  }

  migrations: string
  migrationLocks: string

  /** How the migration generator decides which model definitions are in scope. */
  models?: {
    /** Limit this database's schema to named models from app/Models. Other models remain protected from drops. */
    include?: string[]
    /**
     * Also generate migrations for the framework's own models in
     * `storage/framework/defaults/app/Models`, on top of your `app/Models`.
     *
     * Off by default. The defaults stand in only when `app/Models` is empty —
     * a vendored framework checkout, or a project that has not defined a model
     * yet. Merging them into every app meant a five-model project migrated
     * sixty-seven tables, most of them demo schema (`carts`, `coupons`,
     * `drivers`, ...), and most of its `migrations` rows had no SQL file in the
     * repo (stacksjs/stacks#2220).
     *
     * Turn it on if your app uses built-in models — `User`, `Team`, the
     * commerce set — without publishing them. `./buddy publish model <Name>`
     * is the alternative, and the one that leaves the app's schema
     * self-describing.
     *
     * Env override for a single run: `STACKS_INCLUDE_FRAMEWORK_MODELS=1`.
     *
     * @default false
     */
    includeFrameworkDefaults?: boolean
  }

  /**
   * How reads are distributed across the active connection's replicas.
   * Cross-cutting rather than per-connection: one connection is active at
   * a time, and the staleness trade-off is a property of the application.
   */
  reads?: ReadPolicyOptions

  /** Model attributes marked `encrypted`. */
  encryptedAttributes?: {
    /**
     * A value that does not decrypt, because the app key is missing or is not
     * the one it was encrypted with, or the stored value was changed, fails
     * the read with an `EncryptedAttributeError`. Off, the value reads as
     * `null`. Either way the failure is logged and reported, and saving the
     * model afterwards leaves the stored value alone (stacksjs/stacks#3615).
     *
     * @default false, and true under a compliance profile
     */
    throwOnDecryptFailure?: boolean
  }

  /**
   * Safety guards for the destructive migration commands.
   *
   * These gate `buddy migrate` and `buddy migrate:fresh` behind explicit
   * human confirmation so an absent-minded command can't silently wipe or
   * reshape a database. Every value can be overridden per-run by an env
   * var (see each field) so CI/automation has an escape hatch.
   */
  safety?: {
    /**
     * Require an interactive confirmation before `buddy migrate` applies
     * anything. Bypass a single run with `--force`; automation without a
     * TTY (CI) proceeds without prompting. Env override: `DB_MIGRATE_CONFIRM`.
     *
     * @default true
     */
    confirmMigrate?: boolean

    /**
     * Guard level for `buddy migrate:fresh`, which DROPS every table before
     * re-migrating (total data loss):
     *   - `'allow'`    run after a typed confirmation; `--force` bypasses it
     *   - `'confirm'`  always require the typed confirmation; `--force` does NOT bypass
     *   - `'disabled'` refuse to run at all (the hard kill-switch)
     *
     * Env override: `DB_MIGRATE_FRESH` (`allow` | `confirm` | `disabled`).
     *
     * @default 'allow' in local/dev, 'disabled' when APP_ENV is production
     */
    migrateFresh?: 'allow' | 'confirm' | 'disabled'

    /**
     * How long a migration waits for a Postgres table lock, in milliseconds,
     * before it fails. Every query on a table queues behind a migration that
     * is waiting for it, so without a limit one long transaction during a
     * deploy stops the release that is still serving traffic. `0` waits
     * without a limit. Other databases ignore it.
     *
     * Env override: `DB_MIGRATE_LOCK_TIMEOUT_MS`.
     *
     * @default 5000
     */
    lockTimeoutMs?: number

    /**
     * Migration files that carry no `-- qb:generated` marker - written by hand
     * rather than generated from the models - are listed by
     * `buddy migrate:status` and fail `buddy migrate --strict`. Every schema
     * change is meant to come from `app/Models`, so a hand-written one is
     * drift waiting to happen: the models stop describing the database, and a
     * regeneration has to keep the file because nothing can recreate it.
     *
     * `true` allows them all (a corpus written before the marker existed).
     * A list allows those files only, by filename or by name without the
     * ordinal (`'seed-plans'` for `0000000070-seed-plans.sql`) - for reference
     * data no model can describe. Package migrations are never counted.
     *
     * Env override: `DB_ALLOW_HAND_WRITTEN_MIGRATIONS` (`1` for all, or a
     * comma-separated list).
     *
     * @default false
     */
    allowHandWrittenMigrations?: boolean | string[]
  }

  /**
   * Default file format scaffolded by `buddy make:migration`.
   *
   * - `'sql'`: dialect-specific `.sql` migration stub (default)
   * - `'ts'`: Laravel-style TypeScript `Schema` migration (no `up()` or `down()` wrapper)
   *
   * Env override: `DB_MIGRATIONS_FORMAT` (`sql` | `ts`). CLI flags `--ts` / `--sql`
   * override both.
   *
   * @default 'sql'
   */
  migrationsFormat?: 'sql' | 'ts'

  // Query logging configuration
  queryLogging?: {
    enabled: boolean
    /** Also capture caller stacks for successful fast queries. */
    captureAllTraces?: boolean
    /**
     * Keep bound values in `query_logs.bindings`; when false only each
     * value's type is kept. Credentials are stored as `<redacted>` either
     * way. Env override: `DB_QUERY_LOGGING_CAPTURE_BINDINGS`, which takes
     * true/false, 1/0, yes/no or on/off. Any other value keeps only types.
     *
     * @default true outside production, false when APP_ENV is production or prod
     */
    captureBindings?: boolean
    /**
     * More columns whose values are secret, on top of the names recognised
     * anyway (`password`, `token`, `api_key`, ...): `code` is that column in
     * every table, `gift_cards.code` only in `gift_cards`. A listed column's
     * values are stored as `<redacted>` in `query_logs.bindings` and taken
     * out of `query_logs.error` where a driver printed them.
     *
     * @default []
     */
    sensitiveColumns?: string[]
    slowThreshold: number // in milliseconds
    retention: number // in days
    pruneFrequency: number // in hours
    excludedQueries?: string[] // patterns to exclude
    /**
     * Record the framework's own polling queries too: the queue reserving and
     * reaping jobs, worker heartbeats, the circuit state read on every tick.
     *
     * Off by default. A worker polls several times a second for as long as it
     * runs, so these rows crowd out the application's queries and grow the
     * table by gigabytes a week. One that is slow or fails is recorded either
     * way.
     *
     * @default false
     */
    logHousekeeping?: boolean
    analysis?: {
      enabled: boolean
      analyzeAll: boolean // analyze all queries, not just slow ones
      explainPlan: boolean // collect EXPLAIN plans
      suggestions: boolean // generate optimization suggestions
    }
  }
}

export type DatabaseConfig = Partial<DatabaseOptions>

export interface FactoryOptions {
  name: string
  count?: number
  items: object
  columns: object
}

export interface SchemaOptions {
  database: string
}
