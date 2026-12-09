import type { LogHqLoggingOptions, LoggingConfig } from '@stacksjs/types'
import { env, initializeIntegration, REMOTE_TELEMETRY_ENVIRONMENTS } from '@stacksjs/env'
import { createLogHqTransport } from '@stacksjs/logging/loghq'
import { storagePath } from '@stacksjs/path'
import services from './services'

const loghq = {
  // The key and the origin live in config/services.ts, with every other HQ service.
  key: services.loghq.key,
  baseUrl: services.loghq.url,
  project: env.LOGHQ_PROJECT || env.APP_NAME,
  level: 'info',
  environments: REMOTE_TELEMETRY_ENVIRONMENTS,
} satisfies LogHqLoggingOptions

const loghqInitialization = loghq.key
  ? initializeIntegration(loghq, ({ environment }) => createLogHqTransport({ ...loghq, environment }))
  : null

const remoteTransport = loghqInitialization?.initialized
  ? loghqInitialization.value
  : null

/**
 * **Logging Configuration**
 *
 * This configuration defines all of your logging options. Because Stacks is fully-typed, you
 * may hover any of the options below and the definitions will be provided. In case you
 * have any questions, feel free to reach out via Discord or GitHub Discussions.
 */
export const loggingConfig = {
  /**
   * **Log File Path**
   *
   * The path to the log file. This will be used to write logs to a file. If you do not want to
   * write logs to a file, you may set this to `null`.
   *
   * @default 'storage/logs/stacks.log'
   */
  logsPath: storagePath('logs/stacks.log'),

  /**
   * **Deployments Path**
   *
   * The path to the deployments folder. This will be used to write deployment logs to a file.
   * If you do not want to write deployment logs to a file, you may set this to `null`.
   *
   * @default 'storage/logs/deployments.log'
   */
  deploymentsPath: storagePath('logs/deployments.log'),

  /**
   * **LogHQ**
   *
   * Set `LOGHQ_KEY` to ship logs from production and staging. Local, test and
   * CI processes do not construct the transport. `LOGHQ_BASE_URL` is only for
   * a self-hosted instance; `LOGHQ_PROJECT` adds a searchable project label.
   */
  loghq,

  /**
   * **Transports**
   *
   * Extra destinations for every log record, on top of the console and the log
   * file. Each one receives the record before formatting, so `args` still holds
   * the `Error` and the context object, with secrets already redacted.
   *
   * `log()` must return immediately. A transport doing network I/O should
   * buffer there and deliver on its own timer, then drain in `flush()`, which
   * the framework calls on `beforeExit`.
   *
   * @example
   * transports: [
   *   {
   *     name: 'my-log-service',
   *     level: 'info',
   *     log: record => buffer.push(record),
   *     flush: () => deliver(buffer.splice(0)),
   *   },
   * ],
   *
   * @default []
   */
  transports: remoteTransport ? [remoteTransport] : [],

  /**
   * **Redaction**
   *
   * Values under sensitive keys become `[REDACTED]` before anything is
   * logged: passwords, tokens, secrets, authorization headers, cookies, API
   * keys, session ids, one-time and recovery codes, signatures and card
   * numbers, and every attribute a model declares `encrypted: true`. Add your
   * own here: a string matches any key that contains it, a RegExp is tested
   * against the key. `buddy compliance:check` fails if `enabled` is false.
   *
   * @example
   * scrub: { keys: ['diagnosis', /^mrn$/] },
   *
   * @default { enabled: true, keys: [] }
   */
  scrub: {
    keys: [],
  },
} satisfies LoggingConfig

export default loggingConfig
