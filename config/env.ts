import { defineEnv } from '@stacksjs/env'
import { schema } from '@stacksjs/validation/runtime'

/**
 * **Env Configuration & Validations**
 *
 * This configuration defines all of your Env validations. Because Stacks is fully-typed, you
 * may hover any of the options below and the definitions will be provided. In case you
 * have any questions, feel free to reach out via Discord or GitHub Discussions.
 *
 * This file is also where `env` gets its types. Declare a variable here and
 * `env.YOUR_VARIABLE` is typed everywhere, from its validator - `schema.number()`
 * is a `number`, `schema.enum([...])` is the union of those literals. There is
 * nothing to generate and nothing to keep in step: a variable set only in your
 * deploy secrets is typed exactly like one in your local `.env`.
 */
const envSchema = defineEnv({
  APP_NAME: {
    validation: schema.string(),
    default: 'Stacks',
  },

  APP_ENV: {
    validation: schema.enum(['local', 'development', 'dev', 'staging', 'stage', 'production', 'prod', 'test', 'testing']),
    default: 'local',
  },

  APP_KEY: {
    validation: schema.string(),
    default: '',
  },

  ALERTS_DISCORD_WEBHOOK_URL: {
    validation: schema.string(),
    default: '',
  },

  ALERTS_EMAIL: {
    validation: schema.string(),
    default: '',
  },

  ANALYTICSHQ_SITE_ID: {
    validation: schema.string(),
    default: '',
  },

  ANALYTICSHQ_URL: {
    validation: schema.string(),
    default: '',
  },

  ANALYTICSHQ_READ_KEY: {
    validation: schema.string(),
    default: '',
  },

  LOGHQ_KEY: {
    validation: schema.string(),
    default: '',
  },

  LOGHQ_READ_KEY: {
    validation: schema.string(),
    default: '',
  },

  LOGHQ_PROJECT_ID: {
    validation: schema.string(),
    default: '',
  },

  LOGHQ_BASE_URL: {
    validation: schema.string(),
    default: '',
  },

  LOGHQ_PROJECT: {
    validation: schema.string(),
    default: '',
  },

  BUGHQ_KEY: {
    validation: schema.string(),
    default: '',
  },

  BUGHQ_READ_KEY: {
    validation: schema.string(),
    default: '',
  },

  BUGHQ_PROJECT_ID: {
    validation: schema.string(),
    default: '',
  },

  BUGHQ_DSN: {
    validation: schema.string(),
    default: '',
  },

  BUGHQ_HOST: {
    validation: schema.string(),
    default: '',
  },

  BUGHQ_PROJECT: {
    validation: schema.string(),
    default: '',
  },

  BUGHQ_RELEASE: {
    validation: schema.string(),
    default: '',
  },

  STATUSHQ_URL: {
    validation: schema.string(),
    default: '',
  },

  STATUSHQ_KEY: {
    validation: schema.string(),
    default: '',
  },

  STATUSHQ_READ_KEY: {
    validation: schema.string(),
    default: '',
  },

  SUPPORTHQ_URL: {
    validation: schema.string(),
    default: '',
  },

  SUPPORTHQ_KEY: {
    validation: schema.string(),
    default: '',
  },

  SUPPORTHQ_READ_KEY: {
    validation: schema.string(),
    default: '',
  },

  SUPPORTHQ_PROJECT_ID: {
    validation: schema.string(),
    default: '',
  },
  SUPPORTHQ_ENABLED: { validation: schema.boolean(), default: false },
  SUPPORTHQ_MESSENGER: { validation: schema.boolean(), default: false },
  SUPPORTHQ_LOADER_URL: { validation: schema.string(), default: '' },

  COMMSHQ_URL: {
    validation: schema.string(),
    default: '',
  },

  COMMSHQ_KEY: {
    validation: schema.string(),
    default: '',
  },

  COMMSHQ_READ_KEY: {
    validation: schema.string(),
    default: '',
  },

  MAPS_DRIVER: {
    validation: schema.enum(['mapshq', 'nominatim', 'photon']),
    default: 'nominatim',
  },

  MAPSHQ_API_URL: {
    validation: schema.string(),
    default: '',
  },

  MAPSHQ_URL: {
    validation: schema.string(),
    default: '',
  },

  MAPSHQ_KEY: {
    validation: schema.string(),
    default: '',
  },

  MAPSHQ_READ_KEY: {
    validation: schema.string(),
    default: '',
  },

  MAPSHQ_PROJECT_ID: {
    validation: schema.string(),
    default: '',
  },

  SEARCHHQ_URL: {
    validation: schema.string(),
    default: '',
  },

  SEARCHHQ_KEY: {
    validation: schema.string(),
    default: '',
  },

  SEARCHHQ_READ_KEY: {
    validation: schema.string(),
    default: '',
  },

  SEARCHHQ_PROJECT_ID: {
    validation: schema.string(),
    default: '',
  },

  REPORTSHQ_URL: {
    validation: schema.string(),
    default: '',
  },

  REPORTSHQ_LICENSE: {
    validation: schema.string(),
    default: '',
  },

  PORT: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_BACKEND: {
    validation: schema.number(),
    default: 3001,
  },

  PORT_ADMIN: {
    validation: schema.number(),
    default: 3002,
  },

  PORT_LIBRARY: {
    validation: schema.number(),
    default: 3003,
  },

  PORT_DESKTOP: {
    validation: schema.number(),
    default: 3004,
  },

  PORT_EMAIL: {
    validation: schema.number(),
    default: 3005,
  },
  PORT_DOCS: {
    validation: schema.number(),
    default: 3006,
  },

  PORT_INSPECT: {
    validation: schema.number(),
    default: 3007,
  },

  PORT_API: {
    validation: schema.number(),
    default: 3008,
  },

  PORT_SYSTEM_TRAY: {
    validation: schema.number(),
    default: 3009,
  },

  APP_MAINTENANCE: {
    validation: schema.boolean(),
    default: false,
  },

  APP_MAINTENANCE_SECRET: {
    validation: schema.string(),
    default: '',
  },

  APP_COMING_SOON: {
    validation: schema.boolean(),
    default: false,
  },

  APP_COMING_SOON_SECRET: {
    validation: schema.string(),
    default: '',
  },

  // A password in front of everything this environment serves
  // (`buddy protect`). Unset leaves it open.
  APP_ACCESS_PASSWORD: {
    validation: schema.string(),
    default: '',
  },

  APP_ACCESS_USERNAME: {
    validation: schema.string(),
    default: '',
  },

  // Comma-separated paths and addresses that need no password.
  APP_ACCESS_ALLOW: {
    validation: schema.string(),
    default: '',
  },

  APP_ACCESS_ALLOW_IPS: {
    validation: schema.string(),
    default: '',
  },

  APP_ACCESS_COOKIE_DOMAIN: {
    validation: schema.string(),
    default: '',
  },

  DEBUG: {
    validation: schema.boolean(),
    default: false,
  },

  API_PREFIX: {
    validation: schema.string(),
    default: '/api',
  },

  DOCS_PREFIX: {
    validation: schema.string(),
    default: '/docs',
  },

  DB_CONNECTION: {
    validation: schema.enum(['mysql', 'sqlite', 'postgres', 'singlestore', 'vitess', 'turso', 'libsql']),
    default: 'mysql',
  },

  // Where `buddy db:backup` copies each dump: `s3://bucket/prefix` or
  // `disk://name/prefix`. Empty means dumps stay on the instance, which the
  // deploy warns about (stacksjs/stacks#2313).
  DB_BACKUP_DESTINATION: {
    validation: schema.string(),
    default: '',
  },
  // How many dumps `buddy db:backup` keeps, including the one the deploy takes
  // before migrating. Empty means `backups.retain` in config/database.ts, or 7.
  DB_BACKUP_RETAIN: {
    validation: schema.string(),
    default: '',
  },
  // How many seconds a dump may run before `buddy db:backup` stops it and
  // fails. Empty means `backups.timeout` in config/database.ts, or 3600.
  DB_BACKUP_TIMEOUT: {
    validation: schema.string(),
    default: '',
  },

  DB_VITESS_SHARDED: {
    validation: schema.boolean(),
    default: true,
  },

  // Turso / libSQL (DB_CONNECTION=turso). `libsql://` URLs use TLS; a local
  // `turso dev` server is plain `http://127.0.0.1:8080`.
  TURSO_DATABASE_URL: {
    validation: schema.string(),
    default: '',
  },

  TURSO_AUTH_TOKEN: {
    validation: schema.string(),
    default: '',
  },

  DB_HOST: {
    validation: schema.string(),
    default: 'localhost',
  },

  DB_PORT: {
    validation: schema.number(),
    default: 3306,
  },

  DB_POOL_MAX: {
    validation: schema.number(),
    default: 10,
  },

  DB_POOL_IDLE_TIMEOUT_MS: {
    validation: schema.number(),
    default: 30_000,
  },

  DB_POOL_ACQUIRE_TIMEOUT_MS: {
    validation: schema.number(),
    default: 10_000,
  },

  // How long a migration waits for a Postgres table lock before it fails.
  // 0 waits without a limit.
  DB_MIGRATE_LOCK_TIMEOUT_MS: {
    validation: schema.number(),
    default: 5000,
  },

  /** Comma-separated read replica hostnames, e.g. `replica-a,replica-b`. */
  DB_READ_HOSTS: {
    validation: schema.string(),
    default: '',
  },

  /**
   * Send every read to a replica without the caller asking. Off by default:
   * replication is asynchronous, so this trades read-after-write correctness
   * for primary load. See `config/database.ts` -> `reads.autoRoute`.
   */
  DB_READ_AUTO_ROUTE: {
    validation: schema.boolean(),
    default: false,
  },

  AWS_ACCOUNT_ID: {
    validation: schema.string(),
    default: '',
  },

  AWS_ACCESS_KEY_ID: {
    validation: schema.string(),
    default: '',
  },

  AWS_SECRET_ACCESS_KEY: {
    validation: schema.string(),
    default: '',
  },

  AWS_DEFAULT_REGION: {
    validation: schema.string(),
    default: '',
  },

  AWS_REGION: {
    validation: schema.string(),
    default: '',
  },

  AWS_BUCKET: {
    validation: schema.string(),
    default: '',
  },

  AWS_S3_BUCKET: {
    validation: schema.string(),
    default: '',
  },

  AWS_S3_PREFIX: {
    validation: schema.string(),
    default: '',
  },

  AWS_URL: {
    validation: schema.string(),
    default: '',
  },

  FILESYSTEM_DISK: {
    validation: schema.string(),
    default: '',
  },

  STORAGE_DRIVER: {
    validation: schema.string(),
    default: '',
  },

  STORAGE_ROOT: {
    validation: schema.string(),
    default: '',
  },

  STORAGE_PUBLIC_URL: {
    validation: schema.string(),
    default: '',
  },

  AWS_DEFAULT_PASSWORD: {
    validation: schema.string(),
    default: '',
  },

  MAIL_MAILER: {
    validation: schema.enum(['ses', 'sendgrid', 'mailgun', 'mailtrap', 'smtp', 'log', 'capture']),
    default: 'ses',
  },

  MAIL_HOST: {
    validation: schema.string(),
    default: '',
  },

  MAIL_PORT: {
    validation: schema.number(),
    default: 587,
  },

  MAIL_USERNAME: {
    validation: schema.string(),
    default: '',
  },

  MAIL_PASSWORD: {
    validation: schema.string(),
    default: '',
  },

  MAIL_FROM_ADDRESS: {
    validation: schema.string(),
    default: '',
  },

  SEARCH_ENGINE_DRIVER: {
    validation: schema.enum(['meilisearch', 'algolia', 'typesense', 'opensearch', 'zig-search', 'database', 'collection', 'null']),
    default: 'meilisearch',
  },

  STRIPE_SECRET_KEY: {
    validation: schema.string(),
    default: '',
  },

  STRIPE_PUBLISHABLE_KEY: {
    validation: schema.string(),
    default: '',
  },

  STRIPE_WEBHOOK_SECRET: {
    validation: schema.string(),
    default: '',
  },

  STRIPE_CONNECT_ENABLED: {
    validation: schema.boolean(),
    default: false,
  },

  STRIPE_CONNECT_FEE_PERCENT: {
    validation: schema.number(),
    default: 10,
  },

  STRIPE_CONNECT_WEBHOOK_SECRET: {
    validation: schema.string(),
    default: '',
  },

  ADYEN_API_KEY: {
    validation: schema.string(),
    default: '',
  },

  ADYEN_MERCHANT_ACCOUNT: {
    validation: schema.string(),
    default: '',
  },

  ADYEN_ENVIRONMENT: {
    validation: schema.enum(['test', 'live']),
    default: 'test',
  },

  ADYEN_LIVE_URL_PREFIX: {
    validation: schema.string(),
    default: '',
  },

  ADYEN_HMAC_KEY: {
    validation: schema.string(),
    default: '',
  },

  PADDLE_API_KEY: {
    validation: schema.string(),
    default: '',
  },

  PADDLE_ENVIRONMENT: {
    validation: schema.enum(['sandbox', 'live']),
    default: 'sandbox',
  },

  PADDLE_WEBHOOK_SECRET: {
    validation: schema.string(),
    default: '',
  },

  PADDLE_CLIENT_TOKEN: {
    validation: schema.string(),
    default: '',
  },

  PADDLE_TAX_CATEGORY: {
    validation: schema.string(),
    default: '',
  },

  LEMONSQUEEZY_API_KEY: {
    validation: schema.string(),
    default: '',
  },

  LEMONSQUEEZY_STORE_ID: {
    validation: schema.string(),
    default: '',
  },

  LEMONSQUEEZY_WEBHOOK_SECRET: {
    validation: schema.string(),
    default: '',
  },

  LEMONSQUEEZY_VARIANT_ID: {
    validation: schema.string(),
    default: '',
  },

  LEMONSQUEEZY_TEST_MODE: {
    validation: schema.boolean(),
    default: false,
  },

  // Software licensing: the Ed25519 key that signs offline license tokens
  // (`buddy license:keygen`), and the id apps look its public half up by.
  LICENSE_SIGNING_KEY: {
    validation: schema.string(),
    default: '',
  },

  LICENSE_SIGNING_KEY_ID: {
    validation: schema.string(),
    default: '',
  },

  MEILISEARCH_HOST: {
    validation: schema.string(),
    default: '',
  },

  MEILISEARCH_KEY: {
    validation: schema.string(),
    default: '',
  },

  TYPESENSE_HOST: {
    validation: schema.string(),
    default: '127.0.0.1',
  },

  TYPESENSE_PORT: {
    validation: schema.number(),
    default: 8108,
  },

  TYPESENSE_PROTOCOL: {
    validation: schema.enum(['http', 'https']),
    default: 'http',
  },

  TYPESENSE_API_KEY: {
    validation: schema.string(),
    default: '',
  },

  ZIG_SEARCH_MODE: {
    validation: schema.enum(['server', 'embedded']),
    default: 'server',
  },

  ZIG_SEARCH_URL: {
    validation: schema.string(),
    default: '',
  },

  SEARCHHQ_POOL_URL: {
    validation: schema.string(),
    default: '',
  },

  ZIG_SEARCH_HOST: {
    validation: schema.string(),
    default: '127.0.0.1',
  },

  ZIG_SEARCH_PORT: {
    validation: schema.number(),
    default: 8108,
  },

  ZIG_SEARCH_PROTOCOL: {
    validation: schema.enum(['http', 'https']),
    default: 'http',
  },

  ZIG_SEARCH_API_KEY: {
    validation: schema.string(),
    default: '',
  },

  ZIG_SEARCH_NAMESPACE: {
    validation: schema.string(),
    default: 'default',
  },

  ZIG_SEARCH_DATA_DIR: {
    validation: schema.string(),
    default: '',
  },

  OPENSEARCH_HOST: {
    validation: schema.string(),
    default: 'localhost',
  },

  OPENSEARCH_PORT: {
    validation: schema.number(),
    default: 9200,
  },

  OPENSEARCH_PROTOCOL: {
    validation: schema.enum(['http', 'https']),
    default: 'http',
  },

  OPENSEARCH_AUTH: {
    validation: schema.string(),
    default: '',
  },

  ALGOLIA_APP_ID: {
    validation: schema.string(),
    default: '',
  },

  ALGOLIA_API_KEY: {
    validation: schema.string(),
    default: '',
  },

  ALGOLIA_SEARCH_KEY: {
    validation: schema.string(),
    default: '',
  },

  FRONTEND_APP_ENV: {
    validation: schema.enum(['development', 'staging', 'production']),
    default: 'development',
  },

  FRONTEND_APP_URL: {
    validation: schema.string(),
    default: '',
  },
})

export default envSchema
