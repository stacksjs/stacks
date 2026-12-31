/**
 * RBAC Tables Migration (stacksjs/stacks#1941 Phase A)
 *
 * Ships the 5 role/permission tables the auth layer's `RbacStore`
 * expects (schema documented in `auth/src/rbac-store-bqb.ts:5-11`,
 * but no migration was previously shipped — apps had to hand-roll it
 * or rely on cached state). Mirrors `auth-tables.ts` /
 * `notification-tables.ts`: pure cross-dialect DDL builders + a thin
 * `migrateRbacTables()` executor, wired into `buddy migrate`.
 *
 * - `roles`            (id, name, guard_name, description, timestamps; UNIQUE(name, guard_name))
 * - `permissions`      (id, name, guard_name, description, timestamps; UNIQUE(name, guard_name))
 * - `user_roles`       (user_id, role_id, created_at; composite PK)
 * - `user_permissions` (user_id, permission_id, created_at; composite PK)
 * - `role_permissions` (role_id, permission_id, created_at; composite PK)
 *
 * The composite PKs on the pivots make double-assignment a unique
 * violation rather than a duplicate row, matching the contract
 * `swallowDuplicate()` already relies on (`rbac-store-bqb.ts:41`).
 *
 * Views / Actions / middleware / seeders are Phase B — this phase is
 * just the missing schema so the existing RBAC store actually has
 * something to read.
 */

import { log } from '@stacksjs/logging'
import { assertSafeIdentifier } from '@stacksjs/query-builder'
import { db } from './utils'
import { resolvedDatabaseDriver } from './dialect'
import { sqlHelpers } from './sql-helpers'

type SqlHelpers = ReturnType<typeof sqlHelpers>

/** `roles` table — id + name + guard + timestamps with UNIQUE(name, guard_name). */
export function rolesTableSql(sql: SqlHelpers): string {
  const { pkColumn, nullableTimestamp, datetime, utcNow } = sql
  return `CREATE TABLE IF NOT EXISTS roles (
    ${pkColumn},
    name VARCHAR(255) NOT NULL,
    guard_name VARCHAR(255) NOT NULL DEFAULT 'web',
    description TEXT,
    created_at ${datetime} DEFAULT ${utcNow},
    updated_at ${nullableTimestamp},
    UNIQUE (name, guard_name)
  )`
}

/** `permissions` table — same shape as `roles`. */
export function permissionsTableSql(sql: SqlHelpers): string {
  const { pkColumn, nullableTimestamp, datetime, utcNow } = sql
  return `CREATE TABLE IF NOT EXISTS permissions (
    ${pkColumn},
    name VARCHAR(255) NOT NULL,
    guard_name VARCHAR(255) NOT NULL DEFAULT 'web',
    description TEXT,
    created_at ${datetime} DEFAULT ${utcNow},
    updated_at ${nullableTimestamp},
    UNIQUE (name, guard_name)
  )`
}

/** `user_roles` pivot — composite PK with `scope_key` isolates tenant-scoped roles from global roles. */
export function userRolesTableSql(sql: SqlHelpers): string {
  const { datetime, utcNow } = sql
  return `CREATE TABLE IF NOT EXISTS user_roles (
    user_id INTEGER NOT NULL,
    role_id INTEGER NOT NULL,
    scope_key VARCHAR(255) NOT NULL DEFAULT '',
    created_at ${datetime} DEFAULT ${utcNow},
    PRIMARY KEY (user_id, role_id, scope_key)
  )`
}

/** `user_permissions` pivot. */
export function userPermissionsTableSql(sql: SqlHelpers): string {
  const { datetime, utcNow } = sql
  return `CREATE TABLE IF NOT EXISTS user_permissions (
    user_id INTEGER NOT NULL,
    permission_id INTEGER NOT NULL,
    created_at ${datetime} DEFAULT ${utcNow},
    PRIMARY KEY (user_id, permission_id)
  )`
}

/** `role_permissions` pivot. */
export function rolePermissionsTableSql(sql: SqlHelpers): string {
  const { datetime, utcNow } = sql
  return `CREATE TABLE IF NOT EXISTS role_permissions (
    role_id INTEGER NOT NULL,
    permission_id INTEGER NOT NULL,
    created_at ${datetime} DEFAULT ${utcNow},
    PRIMARY KEY (role_id, permission_id)
  )`
}

function normalizeRows(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw)) return raw as Record<string, unknown>[]
  if (raw && typeof raw === 'object' && Array.isArray((raw as { rows?: unknown[] }).rows))
    return (raw as { rows: Record<string, unknown>[] }).rows

  return []
}

/**
 * Idempotently upgrade a legacy `user_roles` table (whose PK was `(user_id, role_id)`)
 * to include `scope_key VARCHAR(255) NOT NULL DEFAULT ''` and
 * `PRIMARY KEY (user_id, role_id, scope_key)` across SQLite, PostgreSQL, and MySQL.
 */
export async function ensureUserRolesScopeKey(sql?: SqlHelpers): Promise<{ upgraded: boolean }> {
  const helpers = sql ?? sqlHelpers(resolvedDatabaseDriver())

  if (helpers.isSqlite) {
    const infoRows = normalizeRows(await db.unsafe('PRAGMA table_info(user_roles)').execute())
    if (infoRows.length === 0)
      return { upgraded: false }

    const scopeCol = infoRows.find(row => String(row.name ?? '').toLowerCase() === 'scope_key')
    const scopeInPk = Boolean(scopeCol && Number(scopeCol.pk ?? 0) > 0)
    if (scopeCol && scopeInPk)
      return { upgraded: false }

    const { datetime, utcNow } = helpers
    await db.unsafe('DROP TABLE IF EXISTS user_roles__scope_upgrade').execute()
    await db.unsafe(`CREATE TABLE user_roles__scope_upgrade (
      user_id INTEGER NOT NULL,
      role_id INTEGER NOT NULL,
      scope_key VARCHAR(255) NOT NULL DEFAULT '',
      created_at ${datetime} DEFAULT ${utcNow},
      PRIMARY KEY (user_id, role_id, scope_key)
    )`).execute()

    if (scopeCol) {
      await db.unsafe(`INSERT OR IGNORE INTO user_roles__scope_upgrade (user_id, role_id, scope_key, created_at)
        SELECT user_id, role_id, COALESCE(scope_key, ''), created_at FROM user_roles`).execute()
    }
    else {
      await db.unsafe(`INSERT OR IGNORE INTO user_roles__scope_upgrade (user_id, role_id, scope_key, created_at)
        SELECT user_id, role_id, '', created_at FROM user_roles`).execute()
    }

    await db.unsafe('DROP TABLE user_roles').execute()
    await db.unsafe('ALTER TABLE user_roles__scope_upgrade RENAME TO user_roles').execute()
    return { upgraded: true }
  }

  if (helpers.isPostgres) {
    const colRows = normalizeRows(await db.unsafe(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'user_roles' AND column_name = 'scope_key'`,
    ).execute())
    const pkRows = normalizeRows(await db.unsafe(
      `SELECT tc.constraint_name, kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
       WHERE tc.table_schema = current_schema()
         AND tc.table_name = 'user_roles'
         AND tc.constraint_type = 'PRIMARY KEY'`,
    ).execute())

    const hasScopeCol = colRows.length > 0
    const pkCols = pkRows.map(r => String(r.column_name ?? '').toLowerCase())
    if (hasScopeCol && pkCols.includes('scope_key'))
      return { upgraded: false }

    if (!hasScopeCol) {
      await db.unsafe(`ALTER TABLE user_roles ADD COLUMN IF NOT EXISTS scope_key VARCHAR(255) NOT NULL DEFAULT ''`).execute()
    }
    else {
      await db.unsafe(`UPDATE user_roles SET scope_key = '' WHERE scope_key IS NULL`).execute()
      await db.unsafe(`ALTER TABLE user_roles ALTER COLUMN scope_key SET DEFAULT ''`).execute()
      await db.unsafe(`ALTER TABLE user_roles ALTER COLUMN scope_key SET NOT NULL`).execute()
    }

    const constraintName = pkRows[0]?.constraint_name ? String(pkRows[0].constraint_name) : null

    if (constraintName) {
      assertSafeIdentifier(constraintName, { context: 'user_roles primary key constraint' })
      await db.unsafe(`ALTER TABLE user_roles DROP CONSTRAINT "${constraintName}"`).execute()
    }

    await db.unsafe('ALTER TABLE user_roles ADD PRIMARY KEY (user_id, role_id, scope_key)').execute()
    return { upgraded: true }
  }

  // MySQL-family
  const colRows = normalizeRows(await db.unsafe(
    `SELECT COLUMN_NAME AS column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'user_roles' AND column_name = 'scope_key'`,
  ).execute())
  const pkRows = normalizeRows(await db.unsafe(
    `SELECT COLUMN_NAME AS column_name FROM information_schema.key_column_usage WHERE table_schema = DATABASE() AND table_name = 'user_roles' AND constraint_name = 'PRIMARY'`,
  ).execute())

  const hasScopeCol = colRows.length > 0
  const pkCols = pkRows.map(r => String(r.column_name ?? r.COLUMN_NAME ?? '').toLowerCase())
  if (hasScopeCol && pkCols.includes('scope_key'))
    return { upgraded: false }

  if (!hasScopeCol) {
    await db.unsafe(`ALTER TABLE user_roles ADD COLUMN scope_key VARCHAR(255) NOT NULL DEFAULT ''`).execute()
  }
  else {
    await db.unsafe(`UPDATE user_roles SET scope_key = '' WHERE scope_key IS NULL`).execute()
    await db.unsafe(`ALTER TABLE user_roles MODIFY COLUMN scope_key VARCHAR(255) NOT NULL DEFAULT ''`).execute()
  }

  if (pkCols.length > 0) {
    await db.unsafe('ALTER TABLE user_roles DROP PRIMARY KEY, ADD PRIMARY KEY (user_id, role_id, scope_key)').execute()
  }
  else {
    await db.unsafe('ALTER TABLE user_roles ADD PRIMARY KEY (user_id, role_id, scope_key)').execute()
  }

  return { upgraded: true }
}

/**
 * Create the 5 RBAC tables (and upgrade legacy `user_roles` tables to include
 * `scope_key` in the primary key). Idempotent (`IF NOT EXISTS`), so it's
 * safe to run on every `buddy migrate`.
 */
export async function migrateRbacTables(options: { verbose?: boolean } = {}): Promise<{ success: boolean, error?: string }> {
  const dbDriver = resolvedDatabaseDriver()
  const sql = sqlHelpers(dbDriver)

  if (options.verbose)
    log.info(`Creating RBAC tables for ${dbDriver}...`)

  try {
    if (options.verbose) log.info('Creating roles table...')
    await db.unsafe(rolesTableSql(sql)).execute()

    if (options.verbose) log.info('Creating permissions table...')
    await db.unsafe(permissionsTableSql(sql)).execute()

    if (options.verbose) log.info('Creating user_roles pivot...')
    await db.unsafe(userRolesTableSql(sql)).execute()
    await ensureUserRolesScopeKey(sql)

    if (options.verbose) log.info('Creating user_permissions pivot...')
    await db.unsafe(userPermissionsTableSql(sql)).execute()

    if (options.verbose) log.info('Creating role_permissions pivot...')
    await db.unsafe(rolePermissionsTableSql(sql)).execute()

    if (options.verbose) log.success('RBAC tables created')
    return { success: true }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log.error(`Failed to create RBAC tables: ${message}`)
    return { success: false, error: message }
  }
}
