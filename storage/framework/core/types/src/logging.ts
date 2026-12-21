/**
 * The severities the framework logs at.
 *
 * Note `success`, which is an outcome rather than a severity: it ranks with
 * `info` when a transport filters by level.
 */
export type LogLevel = 'debug' | 'info' | 'success' | 'warning' | 'error'

/**
 * Request-scoped fields carried alongside a log line.
 *
 * Populated automatically from the router's trace storage, and extendable by
 * any caller through `withLogContext`.
 */
export interface LogContext {
  requestId?: string
  userId?: string | number
  [key: string]: unknown
}

/**
 * One log call, as a transport sees it.
 *
 * `message` is the formatted line, which is what a transport wants if it is
 * writing text. `args` is the same call before formatting, which is what a
 * transport wants if it is building structured output: an `Error` is still an
 * `Error` there, and a context object is still an object rather than a
 * pretty-printed blob inside a string.
 */
export interface LogRecord {
  level: LogLevel
  /** The formatted, human-readable line. */
  message: string
  /** The arguments exactly as the caller passed them, before formatting. */
  args: unknown[]
  /** Trace id, request id, and anything `withLogContext` added. */
  context?: LogContext
  /** ISO-8601, stamped when the call was made rather than when it is written. */
  timestamp: string
}

/**
 * A destination for log records, alongside the console and the log file.
 *
 * This is the seam for shipping logs somewhere else: a hosted log service, an
 * OpenTelemetry exporter, an in-memory sink in a test. Register one in
 * `config/logging.ts` or at runtime with `registerTransport()`.
 *
 * @example
 * ```ts
 * // config/logging.ts
 * export default {
 *   logsPath: 'storage/logs/console.log',
 *   deploymentsPath: 'storage/logs/deployments.log',
 *   transports: [
 *     {
 *       name: 'memory',
 *       level: 'warning',
 *       log: record => lines.push(record),
 *     },
 *   ],
 * } satisfies LoggingConfig
 * ```
 */
export interface LogTransport {
  /** Identifies the transport in diagnostics. Keep it short and stable. */
  name: string

  /**
   * Drop records less severe than this. Unset means the transport receives
   * everything, including `debug` lines the console is configured to suppress,
   * so a transport can be more verbose than the terminal.
   */
  level?: LogLevel

  /**
   * Handle one record.
   *
   * Deliberately synchronous and expected to return immediately. A transport
   * that needs to do I/O should buffer here and do the work on its own timer,
   * because this runs on the caller's path and a log call must not become the
   * slowest thing in a request. Throwing is caught and does not disturb the
   * logger, but a transport that throws is reported once to stderr.
   */
  log: (record: LogRecord) => void

  /**
   * Drain anything buffered.
   *
   * Called by `log.flush()`, which the framework already runs on `beforeExit`,
   * so a buffering transport gets a chance to deliver before a natural
   * shutdown. Rejections are swallowed: a failed drain must not break an exit
   * path.
   */
  flush?: () => Promise<void>
}

/**
 * LogHQ delivery configured alongside the ordinary console and file logger.
 *
 * The ingest key selects the LogHQ project. `project` is also attached to each
 * entry as searchable context, which is useful when one key receives logs from
 * more than one Stacks process.
 */
export interface LogHqLoggingOptions {
  /** Project ingest key. An empty key disables the transport. */
  key?: string
  /** Ingest origin for a self-hosted LogHQ instance. */
  baseUrl?: string
  /** Searchable project label attached to every entry. */
  project?: string
  /** Release attached to each record. Defaults to BUGHQ_RELEASE or APP_RELEASE. */
  release?: string
  /**
   * The LogHQ channel of every entry that does not name its own (a `struct`
   * event names its own), so one app's lines can be told from another's:
   * `channel:checkout`.
   */
  channel?: string
  /** Minimum severity delivered to LogHQ. */
  level?: LogLevel
  /** Master switch. The environment allowlist still applies when true. */
  enabled?: boolean
  /** Environment labels permitted to transmit. */
  environments?: readonly string[]
  /** Flush when this many records are queued. */
  batchSize?: number
  /** Maximum time between flushes in milliseconds. Zero disables the timer. */
  flushInterval?: number
  /** Maximum records retained during a delivery outage. */
  maxQueueSize?: number
  /** Per-request timeout in milliseconds. */
  timeout?: number
  /** Delivery attempts before a batch is discarded. */
  maxRetries?: number
}

/**
 * **Logging Options**
 *
 * This configuration defines all of your logging options. Because Stacks is fully-typed, you
 * may hover any of the options below and the definitions will be provided. In case you
 * have any questions, feel free to reach out via Discord or GitHub Discussions.
 */
export interface LoggingOptions {
  /**
   * **Log File Path**
   *
   * The path to the log file. This will be used to write logs to a file. If you do not want to
   * write logs to a file, you may set this to `null`.
   *
   * @default 'storage/logs/console.log'
   */
  logsPath: string

  /**
   * **Deployments Path**
   *
   * The path to the deployments folder. This will be used to write deployment logs to a file.
   * If you do not want to write deployment logs to a file, you may set this to `null`.
   *
   * @default 'storage/logs/deployments.log'
   */
  deploymentsPath: string

  /**
   * **Minimum Log Level**
   *
   * Messages below this level are suppressed. The `LOG_LEVEL` env var
   * overrides this when set (stacksjs/stacks#1935).
   *
   * @default 'info'
   */
  level?: LogLevel

  /**
   * **Output Format**
   *
   * `'json'` for structured output (production), `'text'` for the
   * human-readable dev view. The `LOG_FORMAT` env var overrides this;
   * default is `'json'` in production, `'text'` otherwise.
   *
   * @default 'text'
   */
  format?: 'json' | 'text'

  /**
   * **Write To File**
   *
   * Whether logs are persisted to `logsPath`'s directory as daily
   * files. Set `false` for console-only output (e.g. when the platform
   * captures stdout).
   *
   * @default true
   */
  writeToFile?: boolean

  /**
   * **Retention**
   *
   * Days of daily `stacks-YYYY-MM-DD.log` files to keep. Older ones are
   * deleted when the logger starts and once a day after. `0` keeps every
   * file. `LOG_RETENTION_DAYS` overrides it.
   *
   * @default 14
   */
  retentionDays?: number

  /**
   * **Audit Retention**
   *
   * Days a row of the audit tables (`model_audits`, `auth_privileged_audits`)
   * is kept before the daily `audit/prune` deletes it. `0` keeps every row.
   * `AUDIT_RETENTION_DAYS` overrides it. Unset, it is 0, or the compliance
   * profile's minimum: 366 days under `soc2`, 2192 under `hipaa`.
   *
   * @default 0
   */
  auditRetentionDays?: number

  /**
   * **Activity Retention**
   *
   * Days an `activities` row (the `useActivityLog` feed) is kept before the
   * daily `gdpr/prune` deletes it. `0` keeps every row.
   * `ACTIVITY_RETENTION_DAYS` overrides it. Unset, it is 0, or the compliance
   * profile's minimum: 366 days under `soc2`, 2192 under `hipaa`. A
   * `retention` the app declares on its own `Activity` model wins over it.
   *
   * @default 0
   */
  activityRetentionDays?: number

  /**
   * **Request Retention**
   *
   * Days a `requests` row (written while `server.captureRequests` is on) is
   * kept before the daily `gdpr/prune` deletes it. `0` keeps every row.
   * `REQUEST_RETENTION_DAYS` overrides it. Unset, it is 0, or the compliance
   * profile's minimum: 366 days under `soc2`, 2192 under `hipaa`. A
   * `retention` the app declares on its own `Request` model wins over it.
   *
   * @default 0
   */
  requestRetentionDays?: number

  /**
   * **LogHQ**
   *
   * Remote log delivery. Supplying an ingest key registers the transport in
   * an allowed environment; an empty key is a no-op.
   */
  loghq?: LogHqLoggingOptions

  /**
   * **Report Logged Errors**
   *
   * When `true`, `log.error(...)` calls that carry an `Error` also forward it
   * to the configured error reporters (such as BugHQ in `config/monitoring.ts`),
   * scrubbed the same way `report()` scrubs and deduplicated by `Error`
   * identity so calling both `report(err)` and `log.error(..., err)` never
   * reports the same failure twice.
   *
   * @default false
   */
  reportErrors?: boolean

  /**
   * **Transports**
   *
   * Additional destinations for every log record, on top of the console and
   * the log file. See {@link LogTransport}.
   *
   * Loaded when the logger first initializes, which is on the first log call.
   * A package that needs to attach earlier, or without the application editing
   * its config, should call `registerTransport()` from `@stacksjs/logging`
   * instead.
   *
   * @default []
   */
  transports?: LogTransport[]

  /**
   * **Scrubbing**
   *
   * Values under these keys are replaced with `[REDACTED]` in every log
   * record and every error report, on top of the framework's defaults
   * (`password`, `token`, `authorization`, `cookie`, one-time codes and
   * others) and every attribute a model declares `encrypted: true`. A string
   * matches any key that contains it, so `card` also matches `card_number`;
   * a RegExp is tested against the key, so `/^q$/` matches `q` alone. An
   * entry that is neither a non-empty string nor a RegExp is skipped.
   * `enabled: false` turns scrubbing off. `buddy compliance:check` fails on
   * either.
   *
   * @default { enabled: true, keys: [] }
   */
  scrub?: {
    enabled?: boolean
    keys?: Array<string | RegExp>
    /** Literal URL path prefixes whose next segment is a credential. */
    pathPrefixes?: string[]
  }
}

export type LoggingConfig = Partial<LoggingOptions>
