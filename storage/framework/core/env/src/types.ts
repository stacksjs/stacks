import { registerNumericEnvKeys } from './numeric-keys'
import type { BooleanValidatorType, NumberValidatorType, StringValidatorType, Validator } from '@stacksjs/ts-validation'

export const envEnum = {
  APP_ENV: ['local', 'dev', 'development', 'staging', 'stage', 'prod', 'production', 'test', 'testing'],
  DB_CONNECTION: ['mysql', 'sqlite', 'postgres', 'singlestore', 'vitess', 'turso', 'libsql', 'dynamodb'],
  DB_MIGRATE_FRESH: ['allow', 'confirm', 'disabled'],
  // MAIL_MAILER lists the drivers `@stacksjs/email` actually ships
  // (`registerDefaultDrivers()` in src/email.ts). `postmark`,
  // `nodemailer`, and `sendmail` previously appeared here but had no
  // driver implementation — selecting them surfaced as a runtime
  // throw on the first `mail.send()`. Use `smtp` for any SMTP relay
  // (including Postmark over SMTP). See stacksjs/stacks#1871 M-7.
  MAIL_MAILER: ['smtp', 'mailgun', 'ses', 'log', 'sendgrid', 'mailtrap', 'capture', 'commshq', 'stacks-mail', 'failover', 'round-robin'],
  SEARCH_ENGINE_DRIVER: ['meilisearch', 'algolia', 'typesense', 'opensearch', 'zig-search', 'database', 'collection', 'null'],
  STORAGE_DRIVER: ['local', 'public', 's3', 'gcs', 'sftp', 'azure'],
  TYPESENSE_PROTOCOL: ['http', 'https'],
  ZIG_SEARCH_PROTOCOL: ['http', 'https'],
  ZIG_SEARCH_MODE: ['server', 'embedded'],
  OPENSEARCH_PROTOCOL: ['http', 'https'],
  MALWARE_DRIVER: ['auto', 'guardian', 'clamd', 'eicar', 'none'],
  FRONTEND_APP_ENV: ['development', 'staging', 'production'],
} as const

export type EnvEnumKey = keyof typeof envEnum

// eslint-disable-next-line ts/no-empty-object-type
export type AppEnvironment = (typeof envEnum.APP_ENV)[number] | (string & {})

interface StringEnvConfig {
  validation: StringValidatorType
  default: string
}

interface NumberEnvConfig {
  validation: NumberValidatorType
  default: number
}

interface BooleanEnvConfig {
  validation: BooleanValidatorType
  default: boolean
}

interface EnumEnvConfig {
  // Accept any `EnumValidatorType<TValues>` (including narrow string literal
  // unions) structurally without leaking `any`, while preserving literal
  // extraction through `getAllowedValues()`.
  validation: {
    readonly name: 'enum'
    getAllowedValues: () => readonly string[]
  }
  default: string
}

export type EnvValueConfig = StringEnvConfig | NumberEnvConfig | BooleanEnvConfig | EnumEnvConfig

/**
 * The shape of `config/env.ts`.
 *
 * Keyed by plain string rather than by a generated `EnvKey` union. That union
 * came from `storage/framework/env.ts` - a file this package cannot see from an
 * installed app, so the import resolved to `any` and the constraint silently
 * did nothing anyway. More importantly it had the dependency backwards: an
 * application could not declare its own variable until a generator had scraped
 * that variable out of `.env` first.
 */
export type EnvConfig = Record<string, EnvValueConfig>

/**
 * The variables the framework itself defines.
 *
 * Closed on purpose: `StacksEnv` is what module augmentation extends, and
 * {@link InferEnv} subtracts the keys named here. Were those keys read off
 * `StacksEnv` instead, an augmentation built from `InferEnv` would reference
 * the interface it is augmenting and TypeScript would reject the cycle.
 */
export interface FrameworkEnv {
  APP_RELEASE: string | undefined
  APP_RELEASE_ID: string | undefined
  // Opt-in HQ.support identity and messenger integration.
  SUPPORTHQ_URL: string | undefined
  SUPPORTHQ_KEY: string | undefined
  SUPPORTHQ_READ_KEY: string | undefined
  SUPPORTHQ_PROJECT_ID: string | undefined
  SUPPORTHQ_ENABLED: boolean | undefined
  SUPPORTHQ_MESSENGER: boolean | undefined
  // Where the messenger script loads from; defaults to `${SUPPORTHQ_URL}/support.js`.
  SUPPORTHQ_LOADER_URL: string | undefined
  // The geocoding driver config/maps.ts uses (stacksjs/stacks#3564).
  MAPS_DRIVER: 'mapshq' | 'nominatim' | 'photon' | undefined
  MAPSHQ_API_URL: string | undefined
  // MapsHQ, written by `buddy hq:connect mapshq` (stacksjs/stacks#3562).
  MAPSHQ_URL: string | undefined
  MAPSHQ_KEY: string | undefined
  MAPSHQ_READ_KEY: string | undefined
  MAPSHQ_PROJECT_ID: string | undefined
  // SearchHQ, written by `buddy hq:connect searchhq`.
  SEARCHHQ_URL: string | undefined
  SEARCHHQ_POOL_URL: string | undefined
  SEARCHHQ_KEY: string | undefined
  SEARCHHQ_READ_KEY: string | undefined
  SEARCHHQ_PROJECT_ID: string | undefined
  // BugHQ, written by `buddy hq:connect bughq`.
  BUGHQ_HOST: string | undefined
  BUGHQ_KEY: string | undefined
  BUGHQ_READ_KEY: string | undefined
  BUGHQ_PROJECT_ID: string | undefined
  // LogHQ, written by `buddy hq:connect loghq`.
  LOGHQ_BASE_URL: string | undefined
  LOGHQ_KEY: string | undefined
  LOGHQ_READ_KEY: string | undefined
  LOGHQ_PROJECT_ID: string | undefined
  // AnalyticsHQ, written by `buddy hq:connect analyticshq`.
  ANALYTICSHQ_URL: string | undefined
  ANALYTICSHQ_READ_KEY: string | undefined
  ANALYTICSHQ_SITE_ID: string | undefined
  // StatusHQ, written by `buddy hq:connect statushq`.
  STATUSHQ_URL: string | undefined
  STATUSHQ_KEY: string | undefined
  STATUSHQ_READ_KEY: string | undefined
  // CommsHQ, written by `buddy hq:connect commshq`.
  COMMSHQ_URL: string | undefined
  COMMSHQ_KEY: string | undefined
  COMMSHQ_READ_KEY: string | undefined
  // ReportsHQ (offline license key).
  REPORTSHQ_URL: string | undefined
  REPORTSHQ_LICENSE: string | undefined
  // App
  APP_NAME: string | undefined
  // Derived directly from `envEnum.APP_ENV` so runtime validation and
  // compile-time types cannot drift apart.
  APP_ENV: (typeof envEnum.APP_ENV)[number] | undefined
  APP_KEY: string | undefined
  APP_PREVIOUS_KEYS: string | undefined
  APP_URL: string | undefined
  APP_DOMAIN: string | undefined
  APP_MAINTENANCE: boolean | undefined
  APP_MAINTENANCE_SECRET: string | undefined
  APP_COMING_SOON: boolean | undefined
  APP_COMING_SOON_SECRET: string | undefined
  APP_ACCESS_PASSWORD: string | undefined
  APP_ACCESS_USERNAME: string | undefined
  APP_ACCESS_ALLOW: string | undefined
  APP_ACCESS_ALLOW_IPS: string | undefined
  APP_ACCESS_COOKIE_DOMAIN: string | undefined
  APP_ROOT: string | undefined
  DEBUG: boolean | undefined

  // Storage
  FILESYSTEM_DISK: string | undefined

  // Hetzner Cloud, read by `buddy mail` and the deploy commands
  HCLOUD_TOKEN: string | undefined
  /** Deploy target for `cloud.provider: 'ssh'`; overrides `ssh.hosts` in config/cloud.ts. */
  TS_CLOUD_SSH_HOST: string | undefined
  TS_CLOUD_SSH_USER: string | undefined
  TS_CLOUD_SSH_PORT: string | undefined
  TS_CLOUD_SSH_KEY: string | undefined
  /** Host key policy for an ssh deploy: 'pin' (default), 'accept-new' or 'insecure'. */
  TS_CLOUD_SSH_HOST_KEY: 'pin' | 'accept-new' | 'insecure' | undefined
  /** Host tuning profile for an ssh deploy: 'raspberry-pi' or 'generic' (default). */
  TS_CLOUD_SSH_PROFILE: 'raspberry-pi' | 'generic' | undefined
  /** Force DNS, TLS and CDN publishing on ('1') or off ('0') for an ssh host. */
  TS_CLOUD_SSH_PUBLISH_DNS: '0' | '1' | undefined
  HETZNER_API_TOKEN: string | undefined

  // dotenvx key material and the sudo escalation used by `buddy setup`
  DOTENV_PRIVATE_KEY: string | undefined
  DOTENV_PUBLIC_KEY: string | undefined
  SUDO_PASSWORD: string | undefined

  // Ports (proxy auto-converts numeric strings to numbers)
  PORT: number | undefined
  PORT_BACKEND: number | undefined
  PORT_ADMIN: number | undefined
  PORT_LIBRARY: number | undefined
  PORT_DESKTOP: number | undefined
  PORT_EMAIL: number | undefined
  PORT_DOCS: number | undefined
  PORT_INSPECT: number | undefined
  PORT_API: number | undefined
  PORT_SYSTEM_TRAY: number | undefined

  // API
  API_PREFIX: string | undefined
  DOCS_PREFIX: string | undefined

  // Database
  DB_CONNECTION: 'mysql' | 'sqlite' | 'postgres' | 'singlestore' | 'vitess' | 'turso' | 'libsql' | undefined
  DB_HOST: string | undefined
  DB_PORT: number | undefined
  DB_DATABASE: string | undefined
  DB_DATABASE_PATH: string | undefined
  DB_USERNAME: string | undefined
  DB_PASSWORD: string | undefined
  DB_PREFIX: string | undefined
  DB_SCHEMA: string | undefined
  DB_POOL_MAX: number | undefined
  DB_VITESS_SHARDED: boolean | undefined
  /** Turso / libSQL database URL: `libsql://<db>-<org>.turso.io`, or `http://127.0.0.1:8080` for `turso dev`. */
  TURSO_DATABASE_URL: string | undefined
  /** Turso database token. A secret. */
  TURSO_AUTH_TOKEN: string | undefined
  DB_POOL_IDLE_TIMEOUT_MS: number | undefined
  DB_POOL_ACQUIRE_TIMEOUT_MS: number | undefined
  /** Comma-separated read replica hostnames. */
  DB_READ_HOSTS: string | undefined
  DB_READ_AUTO_ROUTE: boolean | undefined
  DB_QUERY_LOGGING_ENABLED: boolean | undefined
  DB_QUERY_LOGGING_CAPTURE_ALL_TRACES: boolean | undefined
  DB_QUERY_LOGGING_CAPTURE_BINDINGS: boolean | undefined
  DB_QUERY_LOGGING_SLOW_THRESHOLD: number | undefined
  DB_QUERY_LOGGING_RETENTION_DAYS: number | undefined
  DB_QUERY_LOGGING_PRUNE_FREQUENCY: number | undefined
  DB_QUERY_LOGGING_ANALYSIS_ENABLED: boolean | undefined
  DB_QUERY_LOGGING_ANALYZE_ALL: boolean | undefined
  DB_QUERY_LOGGING_EXPLAIN_PLAN: boolean | undefined
  DB_QUERY_LOGGING_SUGGESTIONS: boolean | undefined
  DB_MIGRATE_CONFIRM: boolean | undefined
  DB_MIGRATE_FRESH: (typeof envEnum.DB_MIGRATE_FRESH)[number] | undefined
  DB_MIGRATE_LOCK_TIMEOUT_MS: number | undefined
  DB_BACKUP_DESTINATION: string | undefined
  DATABASE_URL: string | undefined

  // AWS
  AWS_ACCOUNT_ID: string | undefined
  AWS_ACCESS_KEY_ID: string | undefined
  AWS_SECRET_ACCESS_KEY: string | undefined
  AWS_DEFAULT_REGION: string | undefined
  AWS_DEFAULT_PASSWORD: string | undefined
  AWS_REGION: string | undefined
  AWS_HOSTED_ZONE_ID: string | undefined
  AWS_S3_BUCKET: string | undefined
  // Read by the framework itself, in `@stacksjs/storage`'s filesystem config.
  // They used to reach it only through the generated declarations, which are
  // built from whichever `.env` the generator saw - so `bun run typecheck`
  // passed on a machine that had them set and failed on a fresh clone. A
  // variable the framework reads is declared by the framework.
  AWS_BUCKET: string | undefined
  AWS_URL: string | undefined
  AWS_PROFILE: string | undefined
  AWS_S3_PREFIX: string | undefined
  AWS_SES_REGION: string | undefined

  // Mail
  MAIL_MAILER: (typeof envEnum.MAIL_MAILER)[number] | undefined
  MAIL_HOST: string | undefined
  MAIL_PORT: number | undefined
  MAIL_USERNAME: string | undefined
  MAIL_PASSWORD: string | undefined
  // eslint-disable-next-line ts/no-empty-object-type
  MAIL_ENCRYPTION: 'tls' | 'ssl' | 'starttls' | 'none' | (string & {}) | undefined
  MAIL_FROM_NAME: string | undefined
  MAIL_FROM_ADDRESS: string | undefined
  MAIL_DOMAIN: string | undefined
  MAIL_DRIVER: string | undefined
  MAIL_SERVER_MODE: string | undefined
  MAIL_SERVER_PATH: string | undefined

  // Cache
  CACHE_DRIVER: 'memory' | 'redis' | 'singlestore' | 'sqlite' | 'database' | 'lru' | 'failover' | undefined

  // OpenTelemetry OTLP tracing (@stacksjs/logging/tracing)
  OTEL_EXPORTER_OTLP_ENDPOINT: string | undefined
  OTEL_SERVICE_NAME: string | undefined

  // Malware scanning (config/malware.ts)
  MALWARE_DRIVER: (typeof envEnum.MALWARE_DRIVER)[number] | undefined
  CLAMD_SOCKET: string | undefined
  ZAVD_SOCKET: string | undefined

  // Search
  SEARCH_ENGINE_DRIVER: (typeof envEnum.SEARCH_ENGINE_DRIVER)[number] | undefined
  MEILISEARCH_HOST: string | undefined
  MEILISEARCH_KEY: string | undefined
  TYPESENSE_HOST: string | undefined
  TYPESENSE_PORT: number | undefined
  TYPESENSE_PROTOCOL: (typeof envEnum.TYPESENSE_PROTOCOL)[number] | undefined
  TYPESENSE_API_KEY: string | undefined
  ZIG_SEARCH_MODE: (typeof envEnum.ZIG_SEARCH_MODE)[number] | undefined
  ZIG_SEARCH_URL: string | undefined
  ZIG_SEARCH_HOST: string | undefined
  ZIG_SEARCH_PORT: number | undefined
  ZIG_SEARCH_PROTOCOL: (typeof envEnum.ZIG_SEARCH_PROTOCOL)[number] | undefined
  ZIG_SEARCH_API_KEY: string | undefined
  ZIG_SEARCH_NAMESPACE: string | undefined
  ZIG_SEARCH_DATA_DIR: string | undefined
  OPENSEARCH_HOST: string | undefined
  OPENSEARCH_PORT: number | undefined
  OPENSEARCH_PROTOCOL: (typeof envEnum.OPENSEARCH_PROTOCOL)[number] | undefined
  OPENSEARCH_AUTH: string | undefined
  ALGOLIA_APP_ID: string | undefined
  ALGOLIA_API_KEY: string | undefined
  ALGOLIA_SEARCH_KEY: string | undefined

  // Stripe
  STRIPE_SECRET_KEY: string | undefined
  STRIPE_PUBLISHABLE_KEY: string | undefined
  STRIPE_CONNECT_ENABLED: boolean | undefined
  STRIPE_CONNECT_FEE_PERCENT: number | undefined
  STRIPE_CONNECT_WEBHOOK_SECRET: string | undefined

  // Adyen
  ADYEN_API_KEY: string | undefined
  ADYEN_MERCHANT_ACCOUNT: string | undefined
  ADYEN_ENVIRONMENT: 'test' | 'live' | undefined
  ADYEN_LIVE_URL_PREFIX: string | undefined
  ADYEN_HMAC_KEY: string | undefined
  PADDLE_API_KEY: string | undefined
  PADDLE_ENVIRONMENT: 'sandbox' | 'live' | undefined
  PADDLE_WEBHOOK_SECRET: string | undefined
  PADDLE_CLIENT_TOKEN: string | undefined
  PADDLE_TAX_CATEGORY: string | undefined
  LEMONSQUEEZY_API_KEY: string | undefined
  LEMONSQUEEZY_STORE_ID: string | undefined
  LEMONSQUEEZY_WEBHOOK_SECRET: string | undefined
  LEMONSQUEEZY_VARIANT_ID: string | undefined
  LEMONSQUEEZY_TEST_MODE: boolean | undefined

  // Software licensing (@stacksjs/commerce licensing)
  /** `ed25519-private:<base64url>`, from `buddy license:keygen`. Signs offline license tokens. */
  LICENSE_SIGNING_KEY: string | undefined
  /** The id apps look the matching public key up by. */
  LICENSE_SIGNING_KEY_ID: string | undefined

  // Frontend
  FRONTEND_APP_ENV: (typeof envEnum.FRONTEND_APP_ENV)[number] | undefined
  FRONTEND_APP_URL: string | undefined

  // Realtime/Broadcast
  REALTIME_MODE: string | undefined
  BROADCAST_DRIVER: string | undefined
  BROADCAST_HOST: string | undefined
  BROADCAST_PORT: number | undefined
  // eslint-disable-next-line ts/no-empty-object-type
  BROADCAST_SCHEME: 'http' | 'https' | 'ws' | 'wss' | (string & {}) | undefined
  BROADCAST_APP_ID: string | undefined
  BROADCAST_APP_KEY: string | undefined
  BROADCAST_APP_SECRET: string | undefined
  BROADCAST_CORS_ORIGIN: string | undefined
  BROADCAST_DEBUG: boolean | undefined
  BROADCAST_REDIS_ENABLED: boolean | undefined
  BROADCAST_REDIS_PREFIX: string | undefined
  BROADCAST_RATE_LIMIT_ENABLED: boolean | undefined
  BROADCAST_METRICS_ENABLED: boolean | undefined

  // Redis
  REDIS_HOST: string | undefined
  REDIS_PORT: number | undefined
  REDIS_PASSWORD: string | undefined
  REDIS_USERNAME: string | undefined

  // Pusher
  PUSHER_APP_ID: string | undefined
  PUSHER_APP_KEY: string | undefined
  PUSHER_APP_SECRET: string | undefined
  PUSHER_APP_CLUSTER: string | undefined
  PUSHER_APP_USE_TLS: boolean | undefined

  // Cloud
  SSL_DOMAINS: string | undefined
  LETSENCRYPT_EMAIL: string | undefined

  // Phone
  CONNECT_INSTANCE_ALIAS: string | undefined
  PHONE_NOTIFY_EMAIL: string | undefined
  PHONE_FORWARD_NUMBER: string | undefined

  // Storage
  /** A DISK name, read by `config/filesystems.ts` as the default disk. */
  STORAGE_DRIVER: (typeof envEnum.STORAGE_DRIVER)[number] | undefined
  STORAGE_ROOT: string | undefined
  STORAGE_PUBLIC_URL: string | undefined

  // Queue
  // eslint-disable-next-line ts/no-empty-object-type
  QUEUE_DRIVER: 'sync' | 'memory' | 'database' | 'redis' | 'sqs' | (string & {}) | undefined

  // Auth
  AUTH_USERNAME_FIELD: string | undefined
  AUTH_PASSWORD_FIELD: string | undefined
  AUTH_TOKEN_EXPIRY: number | undefined
  AUTH_REFRESH_TOKEN_EXPIRY: number | undefined
  AUTH_TOKEN_ROTATION: number | undefined
  AUTH_PASSWORD_RESET_URL: string | undefined
  AUTH_PASSWORD_RESET_EXPIRE: number | undefined
  AUTH_PASSWORD_RESET_THROTTLE: number | undefined

  /*
   * Integration credentials the framework's own `config/` files read.
   *
   * These were reachable only through a catch-all `[key: string]` on this
   * interface, which typed every name - real, misspelled or imaginary - as
   * `string | number | boolean | undefined`. So `env.GITHUB_CLEINT_ID` was a
   * valid read returning undefined, and the set of variables the shipped
   * integrations actually look for was written down nowhere a person could
   * find it. Naming them is what lets the catch-all go.
   */
  ALERTS_DISCORD_WEBHOOK_URL: string | undefined
  ALERTS_EMAIL: string | undefined
  ANTHROPIC_API_KEY: string | undefined
  ANTHROPIC_MAX_TOKENS: string | undefined
  ANTHROPIC_MODEL: string | undefined
  APPLE_CLIENT_ID: string | undefined
  APPLE_KEY_ID: string | undefined
  APPLE_PRIVATE_KEY: string | undefined
  APPLE_REDIRECT_URL: string | undefined
  APPLE_TEAM_ID: string | undefined
  AWS_ENDPOINT: string | undefined
  AWS_USE_PATH_STYLE_ENDPOINT: boolean | undefined
  DB_SSL: string | undefined
  DISCORD_BOT_TOKEN: string | undefined
  DISCORD_MAX_RETRIES: string | undefined
  DISCORD_RETRY_TIMEOUT: string | undefined
  DISCORD_WEBHOOK_URL: string | undefined
  EXPO_ACCESS_TOKEN: string | undefined
  FACEBOOK_CLIENT_ID: string | undefined
  FACEBOOK_CLIENT_SECRET: string | undefined
  FACEBOOK_REDIRECT_URL: string | undefined
  FCM_CLIENT_EMAIL: string | undefined
  FCM_PRIVATE_KEY: string | undefined
  APNS_TEAM_ID: string | undefined
  APNS_KEY_ID: string | undefined
  APNS_PRIVATE_KEY: string | undefined
  APNS_TOPIC: string | undefined
  // eslint-disable-next-line ts/no-empty-object-type
  APNS_ENVIRONMENT: 'production' | 'sandbox' | 'development' | (string & {}) | undefined
  FCM_PROJECT_ID: string | undefined
  GITHUB_CLIENT_ID: string | undefined
  GITHUB_CLIENT_SECRET: string | undefined
  GITHUB_REDIRECT_URL: string | undefined
  GOOGLE_CLIENT_ID: string | undefined
  GOOGLE_CLIENT_SECRET: string | undefined
  GOOGLE_REDIRECT_URL: string | undefined
  MAILGUN_API_KEY: string | undefined
  MAILGUN_DOMAIN: string | undefined
  MAILGUN_ENDPOINT: string | undefined
  MAILGUN_MAX_RETRIES: string | undefined
  MAILGUN_RETRY_TIMEOUT: string | undefined
  MAILTRAP_HOST: string | undefined
  MAILTRAP_INBOX_ID: string | undefined
  MAILTRAP_MAX_RETRIES: string | undefined
  MAILTRAP_RETRY_TIMEOUT: string | undefined
  MAILTRAP_TOKEN: string | undefined
  MAIL_MAX_RETRIES: string | undefined
  MAIL_RETRY_TIMEOUT: string | undefined
  OLLAMA_EMBEDDING_MODEL: string | undefined
  OLLAMA_HOST: string | undefined
  OLLAMA_MODEL: string | undefined
  OPENAI_API_KEY: string | undefined
  OPENAI_BASE_URL: string | undefined
  OPENAI_EMBEDDING_MODEL: string | undefined
  OPENAI_MODEL: string | undefined
  QUEUE_CONCURRENCY: string | undefined
  QUEUE_DLQ_ENABLED: string | undefined
  QUEUE_DLQ_MAX_RETRIES: string | undefined
  QUEUE_FAILED_DRIVER: string | undefined
  QUEUE_HORIZONTAL_SCALING_ENABLED: string | undefined
  QUEUE_JOBS_PER_WORKER: string | undefined
  QUEUE_LOG_LEVEL: string | undefined
  QUEUE_MAX_WORKERS: string | undefined
  QUEUE_METRICS_ENABLED: string | undefined
  QUEUE_PREFIX: string | undefined
  POSTSHIBA_API_KEY: string | undefined
  POSTSHIBA_CLUSTER_ID: string | undefined
  POSTSHIBA_IP: string | undefined
  POSTSHIBA_IP_POOL: string | undefined
  POSTSHIBA_MAX_RETRIES: string | undefined
  POSTSHIBA_RETRY_TIMEOUT: string | undefined
  POSTSHIBA_SANDBOX: string | undefined
  POSTSHIBA_TEAM_ID: string | undefined
  POSTSHIBA_TENANT: string | undefined
  POSTSHIBA_TIMEOUT_MS: string | undefined
  POSTSHIBA_URL: string | undefined
  POSTSHIBA_WEBHOOK_SECRET: string | undefined
  QUEUE_RATE_LIMIT_DURATION: string | undefined
  QUEUE_RATE_LIMIT_ENABLED: string | undefined
  QUEUE_RATE_LIMIT_MAX: string | undefined
  QUEUE_WORKER_CONCURRENCY: string | undefined
  REDIS_DB: string | undefined
  REDIS_URL: string | undefined
  SENDGRID_API_KEY: string | undefined
  SENDGRID_MAX_RETRIES: string | undefined
  SENDGRID_RETRY_TIMEOUT: string | undefined
  SLACK_APP_ID: string | undefined
  SLACK_BOT_TOKEN: string | undefined
  SLACK_CLIENT_ID: string | undefined
  SLACK_MAX_RETRIES: string | undefined
  SLACK_RETRY_TIMEOUT: string | undefined
  SLACK_SECRET_KEY: string | undefined
  SLACK_WEBHOOK_URL: string | undefined
  SMS_FROM_NUMBER: string | undefined
  SMS_ORIGINATION_NUMBER: string | undefined
  SMS_SENDER_ID: string | undefined
  SQS_PREFIX: string | undefined
  SQS_SUFFIX: string | undefined
  TEAMS_MAX_RETRIES: string | undefined
  TEAMS_RETRY_TIMEOUT: string | undefined
  TEAMS_WEBHOOK_URL: string | undefined
  TWILIO_ACCOUNT_SID: string | undefined
  TWILIO_AUTH_TOKEN: string | undefined
  TWILIO_FROM_NUMBER: string | undefined
  TWILIO_MESSAGING_SERVICE_SID: string | undefined
  TWILIO_VERIFY_SERVICE_SID: string | undefined
  TWITTER_CLIENT_ID: string | undefined
  TWITTER_CLIENT_SECRET: string | undefined
  TWITTER_REDIRECT_URL: string | undefined
  VONAGE_API_KEY: string | undefined
  VONAGE_API_SECRET: string | undefined
  VONAGE_FROM_NUMBER: string | undefined
}

/**
 * Every environment variable the application can read through `env`.
 *
 * Extends the framework's own set. An application adds its variables by
 * declaring them in `config/env.ts` and nothing else:
 *
 * ```ts
 * export default defineEnv({
 *   STRIPE_WEBHOOK_SECRET: { validation: schema.string(), default: '' },
 * })
 * ```
 *
 * `storage/framework/types/env.d.ts` reads that schema and augments this
 * interface. It cannot live in this package: a published `.d.ts` naming
 * `../../../config/env` resolves to nothing under `node_modules/`. Applications
 * used to write the augmentation themselves, which is boilerplate with one
 * correct spelling that silently types nothing when omitted.
 *
 * Nothing is generated: the types follow the schema, so they are the same on a
 * fresh clone, in CI, and in production. They used to come from a generated
 * `storage/framework/types/env.d.ts` whose key set was scraped from whichever
 * `.env` happened to be on the machine running the generator, and whose types
 * were read off each variable's live value there - so a production-only
 * variable could never be typed at all, and one that was set locally could be
 * `number` on one machine and `string` on another.
 */
export interface StacksEnv extends FrameworkEnv {}

/**
 * A key that can be written back to an `.env` file.
 *
 * Every declared variable, with autocompletion, without rejecting one the
 * types do not know about yet.
 */
export type EnvKey = keyof StacksEnv | (string & {})

/** The value type a single `config/env.ts` entry describes. */
type EnvValueOf<TEntry> = TEntry extends { validation: Validator<infer TValue> }
  ? TValue
  : TEntry extends { default: infer TDefault }
    ? TDefault
    : string

/**
 * The `StacksEnv` members an application's `config/env.ts` contributes.
 *
 * Each entry is typed by its validator, so `schema.number()` is a `number` and
 * `schema.enum(['a', 'b'])` is `'a' | 'b'`, and every variable is optional
 * because the process may simply not have it set. Keys the framework already
 * declares are dropped: re-stating one with a different type is what makes a
 * merged declaration fail to compile.
 */
export type InferEnv<TSchema> = {
  [K in Exclude<keyof TSchema, keyof FrameworkEnv>]: EnvValueOf<TSchema[K]> | undefined
}

/**
 * Declare the application's environment variables.
 *
 * Returns the schema with its literal type intact, which is what lets
 * {@link InferEnv} read each entry's validator.
 */
export function defineEnv<const TSchema extends EnvConfig>(schema: TSchema): TSchema {
  // The types already read `schema.number()` as a number; this makes the
  // runtime `env` proxy agree (see numeric-keys.ts).
  registerNumericEnvKeys(schema as Record<string, unknown>)
  return schema
}


export type EnvSchema = EnvConfig

export interface FrontendEnv {
  FRONTEND_APP_ENV: 'local' | 'development' | 'staging' | 'production'
  FRONTEND_APP_URL: string
}
export type FrontendEnvKeys = keyof FrontendEnv
