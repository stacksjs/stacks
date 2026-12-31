/**
 * Framework Feature Tables Migration
 *
 * Cross-dialect (SQLite / PostgreSQL / MySQL) idempotent DDL builders and
 * executor for the runtime-backed framework features:
 *
 * - `remember_tokens`     (cookie-based persistent login tokens)
 * - `workflow_executions` (durable workflow execution state)
 * - `workflow_steps`      (per-step durable workflow checkpoints)
 * - `outbox_messages`     (transactional outbox relay table)
 * - `inventory_holds`     (commerce stock reservation holds with 64-bit timestamps)
 * - `refunds`             (commerce refunds with UNIQUE idempotency_key)
 * - `unmatched_payment_events` (payment webhooks that arrived before their payment row)
 * - `app_settings`        (tenant-aware runtime settings)
 * - `cache_entries`       (SQL database cache driver entries)
 * - `feature_flags`       (`@stacksjs/feature-flags` database driver values)
 * - `queue_workers`       (queue worker telemetry, `@stacksjs/queue`'s worker monitor)
 */

import { log } from '@stacksjs/logging/runtime'
import { dialectCapabilities, indexSqlForDialect, isDuplicateIndexError, resolvedDatabaseDriver } from './dialect'
import { sqlHelpers } from './sql-helpers'
import { tableExists, tableHasColumn } from './table-exists'
import { db } from './utils'

type SqlHelpers = ReturnType<typeof sqlHelpers>

export type FrameworkFeatureTable
  = | 'remember_tokens'
    | 'workflow_executions'
    | 'workflow_steps'
    | 'outbox_messages'
    | 'inventory_holds'
    | 'refunds'
    | 'unmatched_payment_events'
    | 'app_settings'
    | 'cache_entries'
    | 'feature_flags'
    | 'queue_workers'
    | 'dashboard_preferences'
    | 'dashboard_setup_tokens'

/** Every table {@link migrateFrameworkFeatureTables} creates. */
export const FRAMEWORK_FEATURE_TABLES: readonly FrameworkFeatureTable[] = [
  'remember_tokens',
  'workflow_executions',
  'workflow_steps',
  'outbox_messages',
  'inventory_holds',
  'refunds',
  'unmatched_payment_events',
  'app_settings',
  'cache_entries',
  'feature_flags',
  'queue_workers',
  'dashboard_preferences',
  'dashboard_setup_tokens',
] as const

function quoteIdent(ident: string, sql: SqlHelpers): string {
  return sql.isMysql ? `\`${ident.replace(/`/g, '``')}\`` : `"${ident.replace(/"/g, '""')}"`
}

/** `remember_tokens` table for selector/validator persistent sessions. */
export function rememberTokensTableSql(sql: SqlHelpers): string {
  const { datetime, nullableTimestamp, utcNow } = sql
  return `CREATE TABLE IF NOT EXISTS remember_tokens (
    selector VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    validator_hash VARCHAR(128) NOT NULL,
    expires_at ${datetime} NOT NULL,
    created_at ${datetime} NOT NULL DEFAULT ${utcNow},
    last_used_at ${nullableTimestamp}
  )`
}

/** `workflow_executions` table for durable workflow orchestration. */
export function workflowExecutionsTableSql(sql: SqlHelpers): string {
  const longText = sql.isMysql ? 'LONGTEXT' : 'TEXT'
  return `CREATE TABLE IF NOT EXISTS workflow_executions (
    id VARCHAR(128) PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    status VARCHAR(32) NOT NULL,
    input ${longText},
    output ${longText},
    error TEXT,
    error_name VARCHAR(128),
    wake_at BIGINT,
    waiting_for_signal VARCHAR(255),
    signal_timeout_at BIGINT,
    signals ${longText},
    compensations ${longText},
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    completed_at BIGINT
  )`
}

/** `workflow_steps` table for per-step durable workflow checkpoints. */
export function workflowStepsTableSql(sql: SqlHelpers): string {
  const longText = sql.isMysql ? 'LONGTEXT' : 'TEXT'
  return `CREATE TABLE IF NOT EXISTS workflow_steps (
    workflow_id VARCHAR(128) NOT NULL,
    step_name VARCHAR(255) NOT NULL,
    status VARCHAR(32) NOT NULL,
    output ${longText},
    error TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    wake_at BIGINT,
    waiting_for_signal VARCHAR(255),
    started_at BIGINT NOT NULL,
    completed_at BIGINT,
    PRIMARY KEY (workflow_id, step_name)
  )`
}

/** `outbox_messages` table for transactional outbox delivery. */
export function outboxMessagesTableSql(sql: SqlHelpers): string {
  const longText = sql.isMysql ? 'LONGTEXT' : 'TEXT'
  return `CREATE TABLE IF NOT EXISTS outbox_messages (
    id VARCHAR(64) PRIMARY KEY,
    topic VARCHAR(255) NOT NULL,
    payload ${longText} NOT NULL,
    idempotency_key VARCHAR(255) UNIQUE,
    status VARCHAR(32) NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 5,
    available_at VARCHAR(64) NOT NULL,
    published_at VARCHAR(64),
    last_error TEXT,
    created_at VARCHAR(64) NOT NULL
  )`
}

/**
 * `inventory_holds` table for commerce stock reservations.
 * Uses 64-bit `BIGINT NOT NULL` for unix-millisecond timestamps so values
 * never overflow 32-bit `INTEGER` on PostgreSQL or MySQL.
 */
// eslint-disable-next-line pickier/no-unused-vars
export function inventoryHoldsTableSql(sql?: SqlHelpers): string {
  return `CREATE TABLE IF NOT EXISTS inventory_holds (
    id VARCHAR(64) PRIMARY KEY,
    cart_id VARCHAR(128) NOT NULL,
    product_id INTEGER NOT NULL,
    quantity INTEGER NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'active',
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  )`
}

/** `refunds` table with cross-dialect auto-increment PK and `UNIQUE (idempotency_key)`. */
export function refundsTableSql(sql: SqlHelpers): string {
  const { pkColumn, datetime, nullableTimestamp, utcNow } = sql
  return `CREATE TABLE IF NOT EXISTS refunds (
    ${pkColumn},
    order_id INTEGER NOT NULL,
    payment_id INTEGER,
    amount INTEGER NOT NULL,
    cash_amount INTEGER NOT NULL DEFAULT 0,
    credit_amount INTEGER NOT NULL DEFAULT 0,
    tax_amount INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    provider_refund_id VARCHAR(255),
    idempotency_key VARCHAR(255),
    status VARCHAR(32) NOT NULL DEFAULT 'succeeded',
    restocked_items TEXT,
    order_status_before VARCHAR(32),
    created_at ${datetime} DEFAULT ${utcNow},
    updated_at ${nullableTimestamp},
    UNIQUE (idempotency_key)
  )`
}

/**
 * `unmatched_payment_events`: verified payment webhooks whose payment row did
 * not exist yet. Commerce applies them once the payment is stored.
 */
export function unmatchedPaymentEventsTableSql(sql: SqlHelpers): string {
  const { pkColumn, datetime, utcNow } = sql
  return `CREATE TABLE IF NOT EXISTS unmatched_payment_events (
    ${pkColumn},
    provider VARCHAR(64) NOT NULL,
    event_id VARCHAR(255) NOT NULL,
    reference VARCHAR(255) NOT NULL,
    payload TEXT NOT NULL,
    created_at ${datetime} DEFAULT ${utcNow},
    UNIQUE (provider, event_id)
  )`
}

/** `app_settings` table for grouped, tenant-scoped application settings. */
export function appSettingsTableSql(sql: SqlHelpers): string {
  const { pkColumn, datetime, utcNow, boolFalse } = sql
  const groupCol = quoteIdent('group', sql)
  const boolType = sql.isPostgres ? 'BOOLEAN' : 'INTEGER'
  const longText = sql.isMysql ? 'LONGTEXT' : 'TEXT'
  return `CREATE TABLE IF NOT EXISTS app_settings (
    ${pkColumn},
    ${groupCol} VARCHAR(128) NOT NULL,
    name VARCHAR(255) NOT NULL,
    payload ${longText} NOT NULL,
    encrypted ${boolType} NOT NULL DEFAULT ${boolFalse},
    tenant_id VARCHAR(128) NOT NULL DEFAULT '',
    updated_by VARCHAR(128),
    updated_at ${datetime} DEFAULT ${utcNow},
    UNIQUE (${groupCol}, name, tenant_id)
  )`
}

/** `cache_entries` table backing the SQL `database` cache driver. */
export function cacheEntriesTableSql(sql: SqlHelpers): string {
  const keyCol = quoteIdent('key', sql)
  const longText = sql.isMysql ? 'LONGTEXT' : 'TEXT'
  return `CREATE TABLE IF NOT EXISTS cache_entries (
    ${keyCol} VARCHAR(255) PRIMARY KEY,
    value ${longText} NOT NULL,
    expires_at BIGINT
  )`
}

/**
 * `feature_flags` table for the `@stacksjs/feature-flags` database driver,
 * under its default name. The same shape as that package's
 * `featureFlagMigrationSql()`; a test in this package holds the two together
 * by running the driver against the table built here. An app that renames
 * the table in config/feature-flags.ts provisions it itself.
 */
export function featureFlagsTableSql(sql: SqlHelpers): string {
  const timestamp = sql.isPostgres ? 'TIMESTAMPTZ' : sql.isMysql ? 'TIMESTAMP' : 'DATETIME'
  const onUpdate = sql.isMysql ? ' ON UPDATE CURRENT_TIMESTAMP' : ''
  return `CREATE TABLE IF NOT EXISTS feature_flags (
    name VARCHAR(191) NOT NULL,
    scope VARCHAR(512) NOT NULL,
    value TEXT NOT NULL,
    created_at ${timestamp} DEFAULT CURRENT_TIMESTAMP,
    updated_at ${timestamp} DEFAULT CURRENT_TIMESTAMP${onUpdate},
    UNIQUE (name, scope)
  )`
}

/**
 * `queue_workers` - the heartbeat every queue worker writes and the dashboard's
 * Queue page reads (queue/src/worker-monitor.ts). The table is the default
 * QueueWorker model's, so an app whose schema leaves the framework's models out
 * never had it: each worker logged "Queue worker telemetry unavailable" at
 * start, and the Queue page had nothing to show (stacksjs/stacks#3214). The
 * columns are the model's.
 */
// eslint-disable-next-line pickier/no-unused-vars
export function queueWorkersTableSql(sql?: SqlHelpers): string {
  return `CREATE TABLE IF NOT EXISTS queue_workers (
    worker_id VARCHAR(255) PRIMARY KEY,
    snapshot TEXT NOT NULL,
    heartbeat_at BIGINT NOT NULL
  )`
}

// The dashboard uses this model even when the app owns its schema. The
// model-generated migration is authoritative when defaults are installed.
function dashboardPreferencesTableSql(sql: SqlHelpers): string {
  const { bigPkColumn, bigInteger } = sql
  const foreignKey = dialectCapabilities(sql.driver).supportsForeignKeys ? ', FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE' : ''
  return `CREATE TABLE IF NOT EXISTS dashboard_preferences (
    ${bigPkColumn},
    user_id ${bigInteger} NOT NULL,
    appearance TEXT,
    themes TEXT,
    onboarding TEXT,
    CONSTRAINT dashboard_preferences_user_id_unique UNIQUE (user_id)${foreignKey}
  )`
}

/**
 * `dashboard_setup_tokens` - the one-time link `buddy admin:setup` prints. An
 * app older than the DashboardSetupToken model has no migration for it, and
 * without the table there is no way to make its first administrator.
 */
function dashboardSetupTokensTableSql(sql: SqlHelpers): string {
  const { bigPkColumn, datetime } = sql
  return `CREATE TABLE IF NOT EXISTS dashboard_setup_tokens (
    ${bigPkColumn},
    token VARCHAR(255) NOT NULL,
    expires_at ${datetime} NOT NULL,
    CONSTRAINT dashboard_setup_tokens_token_unique UNIQUE (token)
  )`
}

export interface FeatureTableIndex {
  table: FrameworkFeatureTable
  sql: string
}

/** Secondary indexes supporting framework feature table queries. */
export const FEATURE_TABLE_INDEXES: readonly FeatureTableIndex[] = [
  {
    table: 'remember_tokens',
    sql: 'CREATE INDEX IF NOT EXISTS idx_remember_tokens_user_id ON remember_tokens (user_id)',
  },
  {
    table: 'workflow_executions',
    sql: 'CREATE INDEX IF NOT EXISTS idx_workflow_executions_status_wake ON workflow_executions (status, wake_at)',
  },
  {
    table: 'outbox_messages',
    sql: 'CREATE INDEX IF NOT EXISTS idx_outbox_messages_status_available ON outbox_messages (status, available_at)',
  },
  {
    table: 'inventory_holds',
    sql: 'CREATE INDEX IF NOT EXISTS idx_inventory_holds_product_status ON inventory_holds (product_id, status, expires_at)',
  },
  {
    table: 'refunds',
    sql: 'CREATE INDEX IF NOT EXISTS idx_refunds_order_id ON refunds (order_id)',
  },
  {
    table: 'unmatched_payment_events',
    sql: 'CREATE INDEX IF NOT EXISTS idx_unmatched_payment_events_reference ON unmatched_payment_events (reference)',
  },
  {
    table: 'cache_entries',
    sql: 'CREATE INDEX IF NOT EXISTS idx_cache_entries_expires_at ON cache_entries (expires_at)',
  },
  {
    table: 'feature_flags',
    // The name featureFlagMigrationSql() gives it, so a table provisioned either way gets one index.
    sql: 'CREATE INDEX IF NOT EXISTS feature_flags_scope_index ON feature_flags (scope)',
  },
  {
    table: 'queue_workers',
    // The name the QueueWorker model gives it.
    sql: 'CREATE INDEX IF NOT EXISTS queue_workers_heartbeat_at_index ON queue_workers (heartbeat_at)',
  },
] as const

const TABLE_DDL_BUILDERS: Record<FrameworkFeatureTable, (sql: SqlHelpers) => string> = {
  remember_tokens: rememberTokensTableSql,
  workflow_executions: workflowExecutionsTableSql,
  workflow_steps: workflowStepsTableSql,
  outbox_messages: outboxMessagesTableSql,
  inventory_holds: inventoryHoldsTableSql,
  refunds: refundsTableSql,
  unmatched_payment_events: unmatchedPaymentEventsTableSql,
  app_settings: appSettingsTableSql,
  cache_entries: cacheEntriesTableSql,
  feature_flags: featureFlagsTableSql,
  queue_workers: queueWorkersTableSql,
  dashboard_preferences: dashboardPreferencesTableSql,
  dashboard_setup_tokens: dashboardSetupTokensTableSql,
}

/**
 * Columns a feature table gained after it first shipped. `CREATE TABLE IF NOT
 * EXISTS` never adds them to a copy made earlier, so migrate does. Nullable
 * only: existing rows have no value for them.
 */
const FEATURE_TABLE_ADDED_COLUMNS: Partial<Record<FrameworkFeatureTable, ReadonlyArray<{ name: string, type: string }>>> = {
  refunds: [
    { name: 'restocked_items', type: 'TEXT' },
    { name: 'order_status_before', type: 'VARCHAR(32)' },
  ],
}

async function addMissingColumns(table: FrameworkFeatureTable): Promise<void> {
  for (const column of FEATURE_TABLE_ADDED_COLUMNS[table] ?? []) {
    if (!(await tableHasColumn(table, column.name)))
      await db.unsafe(`ALTER TABLE ${table} ADD COLUMN ${column.name} ${column.type}`).execute()
  }
}

export interface MigrateFrameworkFeatureTablesOptions {
  verbose?: boolean
  /** Restrict migration to a subset of feature tables (defaults to all). */
  tables?: readonly FrameworkFeatureTable[]
  /** Override detected database driver (useful in tests). */
  driver?: string
}

export interface MigrateFrameworkFeatureTablesResult {
  success: boolean
  tables: FrameworkFeatureTable[]
  /**
   * Tables the application already has under the framework's name, with
   * columns of its own. They are left as they are, with a warning.
   */
  conflicts?: FrameworkFeatureTable[]
  error?: string
}

/** The columns a feature table's indexes are built on. */
function indexedColumns(table: FrameworkFeatureTable): string[] {
  const columns = new Set<string>()

  for (const index of FEATURE_TABLE_INDEXES) {
    if (index.table !== table) continue

    const list = /\(([^)]*)\)\s*$/.exec(index.sql)?.[1] ?? ''
    for (const column of list.split(','))
      if (column.trim()) columns.add(column.trim())
  }

  return [...columns]
}

/**
 * The framework columns a table that was already there lacks.
 *
 * `CREATE TABLE IF NOT EXISTS` leaves a table of the same name alone, so when
 * the application owns one (an app's own `feature_flags` model, say) the
 * framework's index on it named a column that is not there, and `migrate`
 * failed on the framework's account. Checking the indexed columns first tells
 * that table apart from an older copy of the framework's own.
 */
async function foreignColumns(table: FrameworkFeatureTable): Promise<string[]> {
  const missing: string[] = []

  for (const column of indexedColumns(table)) {
    if (!(await tableHasColumn(table, column)))
      missing.push(column)
  }

  return missing
}

const FEATURE_TABLE_OWNERS: Partial<Record<FrameworkFeatureTable, 'commerce' | 'queue' | 'dashboard'>> = {
  inventory_holds: 'commerce',
  refunds: 'commerce',
  unmatched_payment_events: 'commerce',
  queue_workers: 'queue',
  dashboard_preferences: 'dashboard',
}

async function isFeatureTableEnabled(table: FrameworkFeatureTable): Promise<boolean> {
  const owner = FEATURE_TABLE_OWNERS[table]
  if (!owner)
    return true

  try {
    const { feature, overridesReady } = await import('@stacksjs/config')
    await overridesReady.catch(() => {})
    return feature(owner)
  }
  catch {
    return true
  }
}

/**
 * Create all (or selected) framework feature tables and their indexes
 * idempotently across SQLite, PostgreSQL, and MySQL.
 */
export async function migrateFrameworkFeatureTables(
  options: MigrateFrameworkFeatureTablesOptions = {},
): Promise<MigrateFrameworkFeatureTablesResult> {
  const dbDriver = options.driver ?? resolvedDatabaseDriver()
  const sql = sqlHelpers(dbDriver)
  const explicitSelection = Boolean(options.tables && options.tables.length > 0)
  const targetTables: readonly FrameworkFeatureTable[] = explicitSelection
    ? options.tables!
    : FRAMEWORK_FEATURE_TABLES
  const migrated: FrameworkFeatureTable[] = []
  const conflicts: FrameworkFeatureTable[] = []

  if (options.verbose)
    log.info(`Preparing framework feature tables for ${dbDriver}...`)

  try {
    for (const table of targetTables) {
      const builder = TABLE_DDL_BUILDERS[table]
      if (!builder) continue
      if (!explicitSelection && !(await isFeatureTableEnabled(table))) continue
      if (table === 'dashboard_preferences' && !(await tableExists('users'))) continue

      if (await tableExists(table)) {
        const missing = await foreignColumns(table)

        if (missing.length > 0) {
          conflicts.push(table)
          log.warn(`${table} already exists without the framework's ${missing.join(', ')} column (an application table of the same name, or an older copy of the framework's), so migrate left it as it is. The framework feature that uses ${table} cannot write to it until it is renamed or migrated.`)
          continue
        }
      }

      if (options.verbose) log.info(`Creating ${table} table...`)
      await db.unsafe(builder(sql)).execute()
      await addMissingColumns(table)
      migrated.push(table)
    }

    const migratedSet = new Set<FrameworkFeatureTable>(migrated)

    for (const index of FEATURE_TABLE_INDEXES) {
      if (!migratedSet.has(index.table)) continue

      try {
        await db.unsafe(indexSqlForDialect(index.sql, dbDriver)).execute()
      }
      catch (error) {
        if (!isDuplicateIndexError(error))
          throw error
      }
    }

    if (options.verbose) log.info('Framework feature tables ready')
    return conflicts.length > 0 ? { success: true, tables: migrated, conflicts } : { success: true, tables: migrated }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log.error(`Failed to prepare framework feature tables: ${message}`)
    return conflicts.length > 0 ? { success: false, tables: migrated, conflicts, error: message } : { success: false, tables: migrated, error: message }
  }
}
