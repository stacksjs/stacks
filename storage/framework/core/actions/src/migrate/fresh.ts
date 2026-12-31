import process from 'node:process'
import {
  alignSchema,
  ensureDatabaseConfigLoaded,
  ensureUsersAuthColumns,
  ensureUtcDatetimeColumns,
  ensureUtcTimestampDefaults,
  ensureUuidColumns,
  ENUM_ALIGN_KINDS,
  generateMigrations,
  migrateAuditChains,
  migrateAuthTables,
  migrateFrameworkFeatureTables,
  migrateNotificationTables,
  migrateRbacTables,
  migrateTraitTables,
  resetDatabase,
  resolvedDatabaseConfig,
  runDatabaseMigration,
  sqlHelpers,
} from '@stacksjs/database'
import { log } from '@stacksjs/logging'

// The parent carries --no-auth across the action subprocess explicitly.
const includeAuth = process.env.STACKS_MIGRATE_NO_AUTH !== '1'

// First, reset the database
const resetResult = await resetDatabase()

if ((resetResult)?.isErr) {
  console.error((resetResult).error)
  await log.error('resetDatabase failed', (resetResult).error)
  process.exit(1)
}

// Generate fresh migrations only when requested (or when the corpus is empty).
// By default `migrate:fresh` replays the committed migrations in
// `database/migrations/` without mutating the repo's migration files — matching
// `migrate:fresh --diff` and preventing minimal apps from suddenly receiving
// 100+ generated framework default SQL files on disk.
const skipGeneration = process.env.STACKS_MIGRATE_NO_GENERATE === '1'
const genResult = skipGeneration ? undefined : await generateMigrations()

if (skipGeneration)
  log.debug('[stacks] migrate:fresh skipping migration generation; replaying committed migrations only')

if ((genResult)?.isErr) {
  console.error((genResult).error)
  await log.error('generateMigrations failed', (genResult).error)
  process.exit(1)
}

// Recreate auth/OAuth tables before the numbered model migrations run.
// `resetDatabase()` above just dropped them, and at least one numbered migration
// (0000000098-revoke-legacy-long-lived-tokens.sql) writes to
// oauth_access_tokens/oauth_refresh_tokens directly — it needs those tables
// to already exist.
const authResult = includeAuth ? await migrateAuthTables() : undefined
if (authResult && !authResult.success)
  log.error(`Failed to migrate auth tables: ${authResult.error}`)

// No notification bootstrap here. `runDatabaseMigration()` below already does
// it, and does it corpus-aware: it reads the committed migrations and
// pre-creates only the notification tables the corpus does not declare itself,
// so a model-owned CREATE stays authoritative over its own shape.

// Then migrate the model-owned database schema.
const migrateResult = await runDatabaseMigration()

// Notification, RBAC, feature, impersonation, and polymorphic-trait guarantees
// run after model migrations so an app model with the same table name remains
// authoritative.
const notifResult = includeAuth ? await migrateNotificationTables() : undefined
if (notifResult && !notifResult.success)
  log.error(`Failed to migrate notification tables: ${notifResult.error}`)

const rbacResult = includeAuth ? await migrateRbacTables() : undefined
if (rbacResult && !rbacResult.success)
  log.error(`Failed to migrate RBAC tables: ${rbacResult.error}`)

const featureResult = await migrateFrameworkFeatureTables()
if (!featureResult.success)
  log.error(`Failed to migrate framework feature tables: ${featureResult.error}`)

let impersonationError: string | undefined

if (includeAuth) {
  try {
    const { migrateEnabledImpersonationTables } = await import('@stacksjs/auth/impersonation-store')
    await migrateEnabledImpersonationTables()
  }
  catch (error) {
    impersonationError = error instanceof Error ? error.message : String(error)
    log.error(`Failed to migrate impersonation tables: ${impersonationError}`)
  }
}

const traitResult = includeAuth ? await migrateTraitTables() : undefined
if (traitResult && !traitResult.success)
  log.error(`Failed to migrate polymorphic trait tables: ${traitResult.error}`)

// Audit tables are hash chains (stacksjs/stacks#3611), once they exist.
const chainResult = includeAuth ? await migrateAuditChains() : undefined
if (chainResult && !chainResult.success)
  log.error(`Failed to set up the audit hash chains: ${chainResult.error}`)

const datetimeResult = await ensureUtcDatetimeColumns()
if (!datetimeResult.success)
  log.error(`Failed to convert TIMESTAMP columns to DATETIME: ${datetimeResult.error}`)

const timestampDefaultsResult = await ensureUtcTimestampDefaults()
if (!timestampDefaultsResult.success)
  log.error(`Failed to pin timestamp defaults to UTC: ${timestampDefaultsResult.error}`)

const driver = process.env.DB_CONNECTION || 'sqlite'

if (includeAuth) {
  try {
    await ensureUsersAuthColumns(sqlHelpers(driver))
  }
  catch (error) {
    log.error('Failed to ensure users auth columns post-migration:', error)
  }
}

try {
  await ensureUuidColumns(sqlHelpers(driver))
}
catch (error) {
  log.error('Failed to ensure uuid columns post-migration:', error)
}

try {
  await ensureDatabaseConfigLoaded()

  if (resolvedDatabaseConfig().driver === 'postgres') {
    await alignSchema({ apply: true, only: ENUM_ALIGN_KINDS })
  }
}
catch (error) {
  log.warn(`Could not check enum labels against the models: ${error instanceof Error ? error.message : String(error)}`)
}

if ((migrateResult).isErr) {
  await log.error('runDatabaseMigration failed')
  await log.error((migrateResult).error)
  await log.flush()
  process.exit(1)
}

if (
  (authResult && !authResult.success)
  || (notifResult && !notifResult.success)
  || (rbacResult && !rbacResult.success)
  || !featureResult.success
  || Boolean(impersonationError)
  || (traitResult && !traitResult.success)
  || (chainResult && !chainResult.success)
  || !datetimeResult.success
  || !timestampDefaultsResult.success
) {
  await log.flush()
  process.exit(1)
}

process.exit(0)
