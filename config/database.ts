import type { DatabaseConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'
/**
 * **Database Configuration**
 *
 * This configuration defines all of your database options. Because Stacks is fully-typed,
 * you may hover any of the options below and the definitions will be provided. In case
 * you have any questions, feel free to reach out via Discord or GitHub Discussions.
 */
export default {
  default: (env.DB_CONNECTION || 'sqlite') as DatabaseConfig['default'],

  /**
   * Where `buddy db:backup` copies each dump.
   *
   * Unset means dumps stay on the instance, which survives a bad migration and
   * not the loss of the box - `buddy deploy` and `buddy doctor` both say so
   * until this is set. `disk://backups` targets the encrypted, versioned
   * bucket `config/cloud.ts` already provisions.
   */
  backups: {
    destination: env.DB_BACKUP_DESTINATION || '',
  },

  connections: {
    sqlite: {
      // SQLite requires a file path, not a database name
      database: env.DB_DATABASE_PATH || 'database/stacks.sqlite',
      prefix: '',
    },

    dynamodb: {
      key: env.AWS_ACCESS_KEY_ID || '',
      secret: env.AWS_SECRET_ACCESS_KEY || '',
      region: env.AWS_DEFAULT_REGION || 'us-east-1',
      prefix: env.DB_DATABASE || 'stacks',
      endpoint: env.DB_PORT ? `http://localhost:${env.DB_PORT}` : 'http://localhost:8000',
    },

    mysql: {
      name: env.DB_DATABASE || 'stacks',
      host: env.DB_HOST || '127.0.0.1',
      port: env.DB_PORT || 3306,
      username: env.DB_USERNAME || 'root',
      password: env.DB_PASSWORD || '',
      prefix: '',

      /**
       * Connection pool. Omit any knob to leave the driver on its default.
       */
      pool: {
        max: env.DB_POOL_MAX || 10,
        idleTimeoutMs: env.DB_POOL_IDLE_TIMEOUT_MS || 30_000,
        acquireTimeoutMs: env.DB_POOL_ACQUIRE_TIMEOUT_MS || 10_000,
      },

      /**
       * Read replicas. Each entry inherits the port, credentials, and
       * database name above, so usually only `host` is needed. Reads reach
       * them through `db.read`, or through every read once `reads.autoRoute`
       * below is enabled.
       */
      replicas: env.DB_READ_HOSTS
        ? env.DB_READ_HOSTS.split(',').map((host: string) => ({ host: host.trim() }))
        : [],
    },

    // SingleStore speaks the MySQL wire protocol on port 3306. Managed
    // SingleStore (Helios) endpoints require TLS — set DB_SSL=true.
    singlestore: {
      name: env.DB_DATABASE || 'stacks',
      host: env.DB_HOST || '127.0.0.1',
      port: env.DB_PORT || 3306,
      username: env.DB_USERNAME || 'root',
      password: env.DB_PASSWORD || '',
      prefix: '',

      pool: {
        max: env.DB_POOL_MAX || 10,
        idleTimeoutMs: env.DB_POOL_IDLE_TIMEOUT_MS || 30_000,
        acquireTimeoutMs: env.DB_POOL_ACQUIRE_TIMEOUT_MS || 10_000,
      },

      replicas: env.DB_READ_HOSTS
        ? env.DB_READ_HOSTS.split(',').map((host: string) => ({ host: host.trim() }))
        : [],
    },

    /**
     * Vitess shards MySQL behind vtgate, which speaks the MySQL wire
     * protocol. `name` is a KEYSPACE, and the port is vtgate's 15306 - not
     * mysqld's 3306, which would reach a single tablet and bypass sharding.
     *
     * Unsharded keyspaces retain ordinary MySQL foreign keys and
     * AUTO_INCREMENT. Set DB_VITESS_SHARDED=true only when the keyspace is
     * actually split, then use application-generated IDs and a VSchema.
     */
    vitess: {
      name: env.DB_DATABASE || 'stacks',
      host: env.DB_HOST || '127.0.0.1',
      port: env.DB_PORT || 15306,
      username: env.DB_USERNAME || 'root',
      password: env.DB_PASSWORD || '',
      prefix: '',
      sharded: !['0', 'false', 'no', 'off'].includes(String(env.DB_VITESS_SHARDED ?? 'true').toLowerCase()),

      pool: {
        max: env.DB_POOL_MAX || 10,
        idleTimeoutMs: env.DB_POOL_IDLE_TIMEOUT_MS || 30_000,
        acquireTimeoutMs: env.DB_POOL_ACQUIRE_TIMEOUT_MS || 10_000,
      },

      replicas: env.DB_READ_HOSTS
        ? env.DB_READ_HOSTS.split(',').map((host: string) => ({ host: host.trim() }))
        : [],
    },

    /**
     * Turso / libSQL: SQLite over the network. Same SQL, same migrations as
     * `sqlite`; only the transport differs. `libsql://` URLs use TLS. For a
     * local server run `turso dev` and use `http://127.0.0.1:8080` (no token).
     */
    turso: {
      url: env.TURSO_DATABASE_URL || '',
      authToken: env.TURSO_AUTH_TOKEN || '',
      prefix: '',
    },

    postgres: {
      name: env.DB_DATABASE || 'stacks',
      host: env.DB_HOST || '127.0.0.1',
      port: env.DB_PORT || 5432,
      username: env.DB_USERNAME || '',
      password: env.DB_PASSWORD || '',
      prefix: '',

      pool: {
        max: env.DB_POOL_MAX || 10,
        idleTimeoutMs: env.DB_POOL_IDLE_TIMEOUT_MS || 30_000,
        acquireTimeoutMs: env.DB_POOL_ACQUIRE_TIMEOUT_MS || 10_000,
      },

      replicas: env.DB_READ_HOSTS
        ? env.DB_READ_HOSTS.split(',').map((host: string) => ({ host: host.trim() }))
        : [],
    },
  },

  migrations: 'migrations',
  migrationLocks: 'migration_locks',

  /**
   * **Model Discovery**
   *
   * Which model definitions the migration generator treats as yours.
   */
  models: {
    /**
     * Generate migrations for the framework's own models in
     * `storage/framework/defaults/app/Models` on top of your `app/Models`.
     *
     * Leave this off unless your app uses built-in models without publishing
     * them; the defaults already stand in on their own when `app/Models` is
     * empty. `./buddy publish model <Name>` copies a single one into your app.
     *
     * Override for one run with `STACKS_INCLUDE_FRAMEWORK_MODELS=1`.
     */
    includeFrameworkDefaults: false,
  },

  /**
   * **Read Routing**
   *
   * How reads are distributed across the replicas declared on the active
   * connection above.
   */
  reads: {
    /**
     * Send plain reads to a replica without the caller asking for it.
     *
     * Off by default, deliberately. Replication is asynchronous, so a row
     * just written to the primary may not be on a replica yet - flipping
     * this on turns every `Model.find()` into a potential stale read. The
     * router still keeps reads on the primary inside a transaction and
     * after a write in the same request, which covers the common
     * read-your-writes case, but anything outside that window can be stale.
     *
     * Leave it off and use `db.read` for the specific queries that tolerate
     * lag (dashboards, reports, search) unless you have decided the whole
     * app can.
     */
    autoRoute: env.DB_READ_AUTO_ROUTE ?? false,

    /** 'round-robin' (default), 'weighted', or 'random'. */
    strategy: 'round-robin',
  },

  /**
   * Migration Safety Guards
   *
   * Gate the destructive migration commands behind human confirmation so an
   * accidental command can't wipe a database, and keep a migration from
   * holding up a running app. Override per-run with the DB_MIGRATE_CONFIRM /
   * DB_MIGRATE_FRESH / DB_MIGRATE_LOCK_TIMEOUT_MS env vars.
   */
  safety: {
    /**
     * Prompt for confirmation before `buddy migrate` applies changes.
     * `--force` skips it; non-interactive runs (CI) proceed automatically.
     */
    confirmMigrate: env.DB_MIGRATE_CONFIRM ?? true,

    /**
     * Guard for `buddy migrate:fresh` (drops ALL tables):
     * 'allow' | 'confirm' | 'disabled'. Defaults to a hard 'disabled' in
     * production and 'allow' (typed confirmation) everywhere else.
     */
    migrateFresh: env.DB_MIGRATE_FRESH ?? (env.APP_ENV === 'production' || env.APP_ENV === 'prod' ? 'disabled' : 'allow'),

    /**
     * Milliseconds a migration waits for a Postgres table lock before it
     * fails. Queries on that table queue behind it while it waits. 0 waits
     * without a limit.
     */
    lockTimeoutMs: env.DB_MIGRATE_LOCK_TIMEOUT_MS ?? 5000,
  },

  /**
   * Query Logging Configuration
   *
   * This section configures the database query monitoring system.
   */
  queryLogging: {
    /**
     * Persist query diagnostics to the database. Development keeps the
     * dashboard useful out of the box; production makes the write-heavy
     * history an explicit opt-in. Development keeps request-scoped query
     * diagnostics; production avoids the query-hook path unless persistence
     * is explicitly enabled.
     */
    enabled: env.DB_QUERY_LOGGING_ENABLED ?? !['production', 'prod'].includes(env.APP_ENV || ''),

    /**
     * Capture caller stacks for successful fast queries too. Slow and failed
     * queries always retain their caller details.
     */
    captureAllTraces: env.DB_QUERY_LOGGING_CAPTURE_ALL_TRACES ?? false,

    /**
     * Keep the values each query bound in `query_logs.bindings`. Outside
     * production they are kept for debugging; production keeps only each
     * value's type (`<string>`, `<number>`, ...) unless this is enabled,
     * because the table holds real user data and `GET /api/queries/:id`
     * returns it. The variable takes true/false, 1/0, yes/no or on/off;
     * anything else keeps only types and prints a warning.
     *
     * Either way, credentials are stored as `<redacted>`: a value bound to a
     * sensitive column (password, token, secret, session, api_key, otp, ...),
     * any text in a statement on a sensitive table such as `sessions`, JSON
     * with a sensitive key, and anything shaped like a credential (a password
     * hash, a JWT, a long random token). That goes by names and shapes, so
     * outside production it can still keep: a secret with an ordinary column
     * name and an ordinary look; a number bound to an ordinary column of a
     * sensitive table; text on a sensitive table named only after a comma,
     * USING or UPDATE ONLY; and a value compared with a JSON path key written
     * as a string (`meta->>'password' = ?`). SQL that interpolates values
     * instead of binding them is stored as written, so bind them.
     *
     * A failed query's `query_logs.error` has the text, JSON and bytes its
     * bindings withhold replaced by `<redacted>` or `<string>` where the
     * driver printed them (MySQL's "Duplicate entry '...'", PostgreSQL's
     * "invalid input syntax for type uuid: \"...\""), a number or a short
     * copy only when its value is secret, and keeps at most the first 4096
     * characters of the message. Dates and booleans are not looked for; the
     * query monitoring guide lists the copies it cannot recognise.
     */
    captureBindings: env.DB_QUERY_LOGGING_CAPTURE_BINDINGS ?? !['production', 'prod'].includes(env.APP_ENV || ''),

    /**
     * Columns whose values are secret although nothing about their name or
     * their values says so, such as a gift card's `code`. Each is stored as
     * `<redacted>` in `query_logs.bindings`, and taken out of the error of a
     * failed query where the driver printed it, like the names recognised
     * anyway, which this extends and never replaces. A bare name (`'code'`)
     * is that column in every table; `'gift_cards.code'` is only the one in
     * `gift_cards`, and matches a `code` written without its table wherever
     * the statement names `gift_cards`.
     */
    sensitiveColumns: [],

    /**
     * The threshold in milliseconds to mark a query as slow
     */
    slowThreshold: env.DB_QUERY_LOGGING_SLOW_THRESHOLD || 100,

    /**
     * How many days to keep query logs
     */
    retention: env.DB_QUERY_LOGGING_RETENTION_DAYS || 7,

    /**
     * How often to run the pruning job in hours
     */
    pruneFrequency: env.DB_QUERY_LOGGING_PRUNE_FREQUENCY || 24,

    /**
     * Patterns to exclude from logging
     */
    excludedQueries: [
      // Don't log the query_logs table itself to avoid recursion
      'query_logs',
    ],

    /**
     * Record the queue's own polling as well. A worker asks for a job several
     * times a second, so this is off: only a poll that is slow or fails is kept.
     */
    logHousekeeping: false,

    /**
     * Query analysis configuration
     */
    analysis: {
      /**
       * Enable detailed query analysis
       */
      enabled: env.DB_QUERY_LOGGING_ANALYSIS_ENABLED ?? true,

      /**
       * Analyze all queries, not just slow ones
       */
      analyzeAll: env.DB_QUERY_LOGGING_ANALYZE_ALL ?? false,

      /**
       * Collect EXPLAIN plans for SELECT queries
       */
      explainPlan: env.DB_QUERY_LOGGING_EXPLAIN_PLAN ?? true,

      /**
       * Generate optimization suggestions
       */
      suggestions: env.DB_QUERY_LOGGING_SUGGESTIONS ?? true,
    },
  },
} satisfies DatabaseConfig
