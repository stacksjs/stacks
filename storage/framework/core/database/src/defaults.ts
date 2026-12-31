/**
 * Database Defaults & Constants
 *
 * Centralizes all hardcoded default values for database connections
 * so they are defined once and easily discoverable.
 */

// ============================================================================
// HOST / PORT DEFAULTS
// ============================================================================

export const DB_HOST_DEFAULT = '127.0.0.1'

export const DB_PORTS = {
  mysql: 3306,
  postgres: 5432,
  sqlite: 0,
} as const

export const DB_NAMES = {
  default: 'stacks',
  sqlitePath: 'database/stacks.sqlite',
  sqliteTestingPath: 'database/stacks_testing.sqlite',
} as const

export const DB_USERS = {
  mysql: 'root',
  postgres: 'postgres',
  sqlite: '',
} as const

export const REDIS_DEFAULTS = {
  host: 'localhost',
  port: 6379,
} as const

export const AWS_DEFAULTS = {
  region: 'us-east-1',
} as const

// ============================================================================
// CONNECTION CONFIG BUILDERS
// ============================================================================

export interface ConnectionDefaults {
  database: string
  host?: string
  port?: number
  username?: string
  password?: string
  prefix?: string
}

/** Supported database driver names with literal autocomplete while remaining open. */
// eslint-disable-next-line ts/no-empty-object-type
export type DatabaseDriverName = 'sqlite' | 'mysql' | 'postgres' | 'singlestore' | (string & {})

/** Environment keys consumed when resolving database connection defaults. */
export interface DatabaseEnvProxy {
  DB_CONNECTION?: string
  DB_DATABASE?: string
  DB_DATABASE_PATH?: string
  DB_HOST?: string
  DB_PORT?: number | string
  DB_USERNAME?: string
  DB_PASSWORD?: string
}

function envString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback
}

function envPort(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0)
    return value

  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed > 0)
      return parsed
  }

  return fallback
}

/**
 * Get default connection config for a given database driver.
 * Reads from the typed env proxy so values are auto-coerced.
 */
export function getConnectionDefaults(driver: DatabaseDriverName, envProxy?: DatabaseEnvProxy): ConnectionDefaults {
  // If an env proxy is provided, use it; otherwise use bare defaults
  const e = envProxy ?? {}

  switch (driver) {
    case 'sqlite':
      return {
        database: envString(e.DB_DATABASE_PATH, DB_NAMES.sqlitePath),
        prefix: '',
      }

    case 'mysql':
      return {
        database: envString(e.DB_DATABASE, DB_NAMES.default),
        host: envString(e.DB_HOST, DB_HOST_DEFAULT),
        port: envPort(e.DB_PORT, DB_PORTS.mysql),
        username: envString(e.DB_USERNAME, DB_USERS.mysql),
        password: typeof e.DB_PASSWORD === 'string' ? e.DB_PASSWORD : '',
        prefix: '',
      }

    case 'postgres':
      return {
        database: envString(e.DB_DATABASE, DB_NAMES.default),
        host: envString(e.DB_HOST, DB_HOST_DEFAULT),
        port: envPort(e.DB_PORT, DB_PORTS.postgres),
        username: envString(e.DB_USERNAME, DB_USERS.postgres),
        password: typeof e.DB_PASSWORD === 'string' ? e.DB_PASSWORD : '',
        prefix: '',
      }

    default:
      return { database: ':memory:' }
  }
}
