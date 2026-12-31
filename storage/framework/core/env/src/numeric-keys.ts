import { existsSync } from 'node:fs'
import { projectPath } from '@stacksjs/path/project'

/**
 * Which environment variables hold numbers.
 *
 * The proxy used to decide by name suffix alone (`_PORT`, `_TTL`, ...), so 21
 * of the 26 framework variables typed `number` in `types.ts` came back as
 * strings: every `PORT_*`, the database pool's `*_MS`, and the auth lifetimes.
 * `AUTH_TOKEN_EXPIRY=7200000` in `.env` made `Date.now() + tokenExpiry` a
 * string concatenation, and every token issued after it carried an
 * `Invalid Date`. The type said number; nothing made it one.
 *
 * Kept in step with `types.ts` by `numeric-keys.test.ts`.
 */
export const FRAMEWORK_NUMERIC_ENV_KEYS: ReadonlySet<string> = new Set([
  'PORT',
  'PORT_BACKEND',
  'PORT_ADMIN',
  'PORT_LIBRARY',
  'PORT_DESKTOP',
  'PORT_EMAIL',
  'PORT_DOCS',
  'PORT_INSPECT',
  'PORT_API',
  'PORT_SYSTEM_TRAY',
  'DB_PORT',
  'DB_POOL_MAX',
  'DB_POOL_IDLE_TIMEOUT_MS',
  'DB_POOL_ACQUIRE_TIMEOUT_MS',
  'DB_MIGRATE_LOCK_TIMEOUT_MS',
  'DB_QUERY_LOGGING_SLOW_THRESHOLD',
  'DB_QUERY_LOGGING_RETENTION_DAYS',
  'DB_QUERY_LOGGING_PRUNE_FREQUENCY',
  'MAIL_PORT',
  'STRIPE_CONNECT_FEE_PERCENT',
  'BROADCAST_PORT',
  'REDIS_PORT',
  'TYPESENSE_PORT',
  'ZIG_SEARCH_PORT',
  'OPENSEARCH_PORT',
  'AUTH_TOKEN_EXPIRY',
  'AUTH_REFRESH_TOKEN_EXPIRY',
  'AUTH_TOKEN_ROTATION',
  'AUTH_PASSWORD_RESET_EXPIRE',
  'AUTH_PASSWORD_RESET_THROTTLE',
])

/** Name suffixes that have always meant a number, for variables nothing declared. */
export const NUMERIC_ENV_SUFFIXES: readonly string[] = ['_PORT', '_TIMEOUT', '_TTL', '_SIZE', '_LIMIT', '_MAX', '_MIN', '_INTERVAL', '_RETRIES', '_CONCURRENCY', '_WORKERS', '_CONNECTIONS']

/** Framework variables and name suffixes that always hold strings, never booleans. */
export const FRAMEWORK_STRING_ENV_KEYS: ReadonlySet<string> = new Set([
  'APP_ENV',
  'APP_KEY',
  'APP_NAME',
  'APP_URL',
  'DB_CONNECTION',
  'CACHE_DRIVER',
  'QUEUE_DRIVER',
  'QUEUE_FAILED_DRIVER',
  'SESSION_DRIVER',
  'BROADCAST_DRIVER',
  'MAIL_MAILER',
  'FILESYSTEM_DISK',
  'LOG_CHANNEL',
  'SEARCH_ENGINE_DRIVER',
])

export const STRING_ENV_SUFFIXES: readonly string[] = ['_DRIVER', '_HOST', '_URL', '_PREFIX', '_KEY', '_SECRET', '_TOKEN', '_PASSWORD', '_USERNAME', '_EMAIL', '_DOMAIN', '_REGION', '_BUCKET', '_DATABASE', '_PATH']

const declaredNumericKeys = new Set<string>()
const declaredStringKeys = new Set<string>()

/**
 * Record the variables an app's `config/env.ts` validates as numbers, so the
 * proxy hands them over as numbers too, and those it validates as strings or
 * string enums, so it leaves their `true` and `false` as text. Called by `defineEnv()`.
 */
export function registerNumericEnvKeys(schema: Record<string, unknown>): void {
  for (const [key, entry] of Object.entries(schema)) {
    const validation = (entry as { validation?: { name?: unknown } } | undefined)?.validation
    // A reloaded schema can change a key's type in either direction.
    declaredNumericKeys.delete(key)
    declaredStringKeys.delete(key)
    if (validation?.name === 'number')
      declaredNumericKeys.add(key)
    else if (validation?.name === 'string' || validation?.name === 'enum')
      declaredStringKeys.add(key)
  }
}

let appSchemaLoaded = false

/**
 * Load the app's `config/env.ts` once, so its `defineEnv()` has registered
 * its numbers before the first one is read.
 *
 * Nothing else imports it at runtime: the config loader skips `env.ts` as a
 * tool file, so in an app process `defineEnv()` never ran and a variable the
 * app validates with `schema.number()` (`MAPS_STORE_TIMEOUT_MS=70`) came back
 * as the string `'70'`, though its type says number. Loaded synchronously and
 * only on the first read that needs it; an app without the file, or a
 * compiled one, is unaffected.
 */
function loadAppEnvSchema(): void {
  if (appSchemaLoaded)
    return

  appSchemaLoaded = true
  const file = projectPath('config/env.ts')
  if (!existsSync(file))
    return

  try {
    // eslint-disable-next-line ts/no-require-imports
    require(file)
  }
  catch (error) {
    // eslint-disable-next-line no-console
    console.warn(`[env] could not load ${file}, so its schema.number() variables stay strings: ${(error as Error)?.message ?? error}`)
  }
}

/**
 * Whether the app's `config/env.ts` declared a variable with `schema.string()`.
 * The proxy turns `true` and `false` into booleans for everything else, which
 * made `env.FLAG || 'true'` the string `'true'` when FLAG was `false`.
 */
export function isDeclaredStringEnvKey(key: string): boolean {
  if (FRAMEWORK_STRING_ENV_KEYS.has(key) || STRING_ENV_SUFFIXES.some(suffix => key.endsWith(suffix)))
    return true

  loadAppEnvSchema()
  return declaredStringKeys.has(key)
}

/** Whether a variable was declared as a number, by the framework or the app. */
export function isDeclaredNumericEnvKey(key: string): boolean {
  if (FRAMEWORK_NUMERIC_ENV_KEYS.has(key))
    return true

  loadAppEnvSchema()
  return declaredNumericKeys.has(key)
}
