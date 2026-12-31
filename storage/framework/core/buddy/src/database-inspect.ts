import { existsSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import process from 'node:process'
import { Database } from 'bun:sqlite'
import { isDestructiveCommandsProhibited } from '@stacksjs/database/runtime'

export type SupportedInspectDriver = 'sqlite' | 'postgres' | 'mysql'

export interface DatabaseTableSummary {
  name: string
  rows: number | null
  sizeBytes: number | null
}

export interface DatabaseShowInfo {
  driver: string
  database: string
  version: string
  openConnections: number | null
  sizeBytes: number | null
  destructiveCommandsProhibited: boolean
  tables: DatabaseTableSummary[]
}

export interface TableColumnInfo {
  name: string
  type: string
  nullable: boolean
  default: string | null
  primaryKey: boolean
}

export interface TableIndexInfo {
  name: string
  columns: string[]
  unique: boolean
  primary: boolean
}

export interface TableForeignKeyInfo {
  column: string
  referencesTable: string
  referencesColumn: string
  onUpdate: string
  onDelete: string
}

export interface DatabaseTableInfo {
  driver: string
  database: string
  table: string
  rowCount: number
  columns: TableColumnInfo[]
  indexes: TableIndexInfo[]
  foreignKeys: TableForeignKeyInfo[]
}

export interface DatabaseMonitorEntry {
  connection: string
  driver: string
  database: string
  status: 'ok' | 'warning' | 'error'
  connections: number | null
  maxConnections: number
  latencyMs: number
  message: string
}

export interface DatabaseMonitorReport {
  healthy: boolean
  maxConnections: number
  databases: DatabaseMonitorEntry[]
}

export interface ResolvedDbConnection {
  name: string
  driver: string
  database: string
  host?: string
  port?: number
  username?: string
  password?: string
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes))
    return '-'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`

  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function quoteSqliteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`
}

function quotePgIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`
}

function quoteMysqlIdent(ident: string): string {
  return `\`${ident.replace(/`/g, '``')}\``
}

function normalizeDriver(raw: string): string {
  const lower = raw.trim().toLowerCase()
  if (lower === 'postgresql' || lower === 'pg')
    return 'postgres'

  return lower || 'sqlite'
}

export async function loadDatabaseConfig(): Promise<Record<string, unknown>> {
  try {
    const { config, overridesReady } = await import('@stacksjs/config')
    await overridesReady.catch(() => {})
    return (config?.database as Record<string, unknown>) ?? {}
  }
  catch {
    return {}
  }
}

export function resolveDbConnection(
  dbConfig: Record<string, unknown> = {},
  connectionName?: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): ResolvedDbConnection {
  const name = connectionName || env.DB_CONNECTION || String(dbConfig.default ?? 'sqlite')
  const connections = (dbConfig.connections ?? {}) as Record<string, Record<string, unknown>>
  const conn = connections[name] ?? {}
  const driver = normalizeDriver(String(conn.driver ?? name))

  if (driver === 'sqlite') {
    const rawPath = env.DB_DATABASE_PATH || String(conn.database ?? 'database/stacks.sqlite')
    const filePath = rawPath === ':memory:'
      ? ':memory:'
      : (isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath))
    return { name, driver: 'sqlite', database: filePath }
  }

  return {
    name,
    driver,
    database: String(env.DB_DATABASE || conn.database || 'stacks'),
    host: String(env.DB_HOST || conn.host || '127.0.0.1'),
    port: Number(env.DB_PORT || conn.port || (driver === 'postgres' ? 5432 : 3306)),
    username: String(env.DB_USERNAME || conn.username || ''),
    password: String(env.DB_PASSWORD || conn.password || ''),
  }
}

function buildSqlConnectionUrl(conn: ResolvedDbConnection): string {
  const scheme = conn.driver === 'postgres' ? 'postgres' : 'mysql'
  const user = conn.username ? encodeURIComponent(conn.username) : ''
  const pass = conn.password ? `:${encodeURIComponent(conn.password)}` : ''
  const auth = user ? `${user}${pass}@` : ''
  const host = conn.host || '127.0.0.1'
  const port = conn.port ? `:${conn.port}` : ''
  return `${scheme}://${auth}${host}${port}/${encodeURIComponent(conn.database)}`
}

export function escapeMysqlStringLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "''").replace(/\0/g, '\\0')
}

export interface ServerSqlClient {
  query: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>
  close: () => Promise<void>
}

export function createSqlClientAdapter(client: {
  unsafe: (sql: string, params?: unknown[]) => Promise<unknown>
  close?: () => Promise<void> | void
}): ServerSqlClient {

  return {
    async query(sql: string, params?: unknown[]) {
      const rows = params && params.length > 0
        ? await client.unsafe(sql, params)
        : await client.unsafe(sql)
      return Array.isArray(rows) ? rows as Record<string, unknown>[] : []
    },
    async close() {
      if (typeof client.close === 'function')
        await client.close()
    },
  }
}

async function openServerSqlClient(conn: ResolvedDbConnection): Promise<ServerSqlClient> {
  const bunWithSql = Bun as unknown as {
    SQL?: new (_options: { url: string, database: string }) => {
      unsafe: (_sql: string, _params?: unknown[]) => Promise<unknown>
      close?: () => Promise<void> | void
    }
  }

  if (typeof bunWithSql.SQL !== 'function') {
    throw new Error(`Bun.SQL is unavailable in this runtime to inspect ${conn.driver} connections.`)
  }
  // The database is named again on its own: Bun lets PGDATABASE or
  // MYSQL_DATABASE in the environment override the one in the URL, so a
  // shell with either set inspected that database instead of this one.
  const client = new bunWithSql.SQL({ url: buildSqlConnectionUrl(conn), database: conn.database })
  return createSqlClientAdapter(client)
}

function inspectSqliteDatabase(dbPath: string, includeCounts: boolean): DatabaseShowInfo {
  if (dbPath !== ':memory:' && !existsSync(dbPath)) {
    throw new Error(`SQLite database file not found: ${dbPath}`)
  }

  const sqlite = new Database(dbPath, { readonly: dbPath !== ':memory:' })

  try {
    const versionRow = sqlite.query('SELECT sqlite_version() AS version').get() as { version?: string } | null
    const pageCountRow = sqlite.query('PRAGMA page_count').get() as { page_count?: number } | null
    const pageSizeRow = sqlite.query('PRAGMA page_size').get() as { page_size?: number } | null
    const pragmaSize = (pageCountRow?.page_count ?? 0) * (pageSizeRow?.page_size ?? 0)
    const fileSize = dbPath !== ':memory:' && existsSync(dbPath) ? statSync(dbPath).size : pragmaSize

    const tableRows = sqlite.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all() as Array<{ name: string }>

    // Best-effort per-table size via sqlite dbstat virtual table if compiled in.
    const tableSizes = new Map<string, number>()

    try {
      const sizeRows = sqlite.query('SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name').all() as Array<{ name: string, bytes: number }>
      for (const r of sizeRows)
        tableSizes.set(r.name, Number(r.bytes))
    }
    catch {
      // dbstat virtual table is optional in SQLite builds
    }

    const tables: DatabaseTableSummary[] = tableRows.map(({ name }) => {
      let rows: number | null = null

      if (includeCounts) {
        try {
          const countRow = sqlite.query(`SELECT COUNT(*) AS count FROM ${quoteSqliteIdent(name)}`).get() as { count?: number } | null
          rows = Number(countRow?.count ?? 0)
        }
        catch {
          rows = null
        }
      }

      return {
        name,
        rows,
        sizeBytes: tableSizes.get(name) ?? null,
      }
    })

    return {
      driver: 'sqlite',
      database: dbPath,
      version: String(versionRow?.version ?? 'unknown'),
      openConnections: 1,
      sizeBytes: fileSize,
      destructiveCommandsProhibited: isDestructiveCommandsProhibited(),
      tables,
    }
  }
  finally {
    sqlite.close()
  }
}

function inspectSqliteTable(dbPath: string, tableName: string): DatabaseTableInfo {
  if (dbPath !== ':memory:' && !existsSync(dbPath)) {
    throw new Error(`SQLite database file not found: ${dbPath}`)
  }

  const sqlite = new Database(dbPath, { readonly: dbPath !== ':memory:' })

  try {
    const exists = sqlite.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).get(tableName) as { name?: string } | null

    if (!exists) {
      throw new Error(`Table "${tableName}" does not exist in SQLite database ${dbPath}.`)
    }

    const quoted = quoteSqliteIdent(tableName)
    const rawCols = sqlite.query(`PRAGMA table_info(${quoted})`).all() as Array<{
      name: string
      type: string
      notnull: number
      dflt_value: string | null
      pk: number
    }>
    const columns: TableColumnInfo[] = rawCols.map(c => ({
      name: c.name,
      type: c.type || 'ANY',
      nullable: c.notnull === 0 && c.pk === 0,
      default: c.dflt_value !== null && c.dflt_value !== undefined ? String(c.dflt_value) : null,
      primaryKey: c.pk > 0,
    }))

    const rawIndexes = sqlite.query(`PRAGMA index_list(${quoted})`).all() as Array<{
      name: string
      unique: number
      origin: string
    }>
    const indexes: TableIndexInfo[] = rawIndexes.map((idx) => {
      const idxCols = sqlite.query(`PRAGMA index_info(${quoteSqliteIdent(idx.name)})`).all() as Array<{ name: string | null }>
      return {
        name: idx.name,
        columns: idxCols.map(c => c.name ?? '').filter(Boolean),
        unique: idx.unique === 1,
        primary: idx.origin === 'pk',
      }
    })

    const rawFks = sqlite.query(`PRAGMA foreign_key_list(${quoted})`).all() as Array<{
      table: string
      from: string
      to: string
      on_update: string
      on_delete: string
    }>
    const foreignKeys: TableForeignKeyInfo[] = rawFks.map(fk => ({
      column: fk.from,
      referencesTable: fk.table,
      referencesColumn: fk.to,
      onUpdate: fk.on_update,
      onDelete: fk.on_delete,
    }))

    const countRow = sqlite.query(`SELECT COUNT(*) AS count FROM ${quoted}`).get() as { count?: number } | null

    return {
      driver: 'sqlite',
      database: dbPath,
      table: tableName,
      rowCount: Number(countRow?.count ?? 0),
      columns,
      indexes,
      foreignKeys,
    }
  }
  finally {
    sqlite.close()
  }
}

/**
 * Inspect active database overview (driver, version, open connections, size, tables).
 */
export async function inspectDatabase(options: {
  counts?: boolean
  connection?: string
  databaseConfig?: Record<string, unknown>
  env?: NodeJS.ProcessEnv
  cwd?: string
  openClient?: (conn: ResolvedDbConnection) => Promise<ServerSqlClient>
} = {}): Promise<DatabaseShowInfo> {
  const dbConfig = options.databaseConfig ?? await loadDatabaseConfig()
  const conn = resolveDbConnection(dbConfig, options.connection, options.env, options.cwd)
  const includeCounts = Boolean(options.counts)

  if (conn.driver === 'sqlite')
    return inspectSqliteDatabase(conn.database, includeCounts)

  const client = await (options.openClient ?? openServerSqlClient)(conn)
  try {
    if (conn.driver === 'postgres') {
      const [verRow] = await client.query('SELECT version() AS version, pg_database_size(current_database()) AS size_bytes')
      const [connRow] = await client.query('SELECT count(*)::int AS connections FROM pg_stat_activity WHERE datname = current_database()')
      const tableRows = await client.query(
        "SELECT tablename AS name, pg_total_relation_size(quote_ident(schemaname) || '.' || quote_ident(tablename)) AS size_bytes FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
      )
      const tables: DatabaseTableSummary[] = []

      for (const row of tableRows) {
        const name = String(row.name)
        let count: number | null = null

        if (includeCounts) {
          const [cRow] = await client.query(`SELECT COUNT(*)::int AS count FROM ${quotePgIdent(name)}`)
          count = Number(cRow?.count ?? 0)
        }

        tables.push({ name, rows: count, sizeBytes: row.size_bytes !== undefined ? Number(row.size_bytes) : null })
      }

      return {
        driver: 'postgres',
        database: conn.database,
        version: String(verRow?.version ?? 'unknown'),
        openConnections: connRow?.connections !== undefined ? Number(connRow.connections) : null,
        sizeBytes: verRow?.size_bytes !== undefined ? Number(verRow.size_bytes) : null,
        destructiveCommandsProhibited: isDestructiveCommandsProhibited(),
        tables,
      }
    }

    if (conn.driver === 'mysql') {
      const [verRow] = await client.query('SELECT VERSION() AS version')
      const [connRow] = await client.query("SHOW STATUS LIKE 'Threads_connected'")
      const tableRows = await client.query(
        'SELECT TABLE_NAME AS name, (DATA_LENGTH + INDEX_LENGTH) AS size_bytes, TABLE_ROWS AS approx_rows FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME',
      )
      let totalSize = 0
      const tables: DatabaseTableSummary[] = []

      for (const row of tableRows) {
        const name = String(row.name)
        const sizeBytes = row.size_bytes !== undefined && row.size_bytes !== null ? Number(row.size_bytes) : null
        if (sizeBytes !== null) totalSize += sizeBytes
        let count: number | null = null

        if (includeCounts) {
          const [cRow] = await client.query(`SELECT COUNT(*) AS count FROM ${quoteMysqlIdent(name)}`)
          count = Number(cRow?.count ?? 0)
        }

        tables.push({ name, rows: count, sizeBytes })
      }

      return {
        driver: 'mysql',
        database: conn.database,
        version: String(verRow?.version ?? 'unknown'),
        openConnections: connRow?.Value !== undefined ? Number(connRow.Value) : null,
        sizeBytes: totalSize,
        destructiveCommandsProhibited: isDestructiveCommandsProhibited(),
        tables,
      }
    }

    throw new Error(`Unsupported database driver for db:show: "${conn.driver}"`)
  }
  finally {
    await client.close()
  }
}

/**
 * Inspect a single database table's columns, indexes, foreign keys, and row count.
 */
export async function inspectDatabaseTable(
  tableName: string,
  options: {
    connection?: string
    databaseConfig?: Record<string, unknown>
    env?: NodeJS.ProcessEnv
    cwd?: string
    openClient?: (conn: ResolvedDbConnection) => Promise<ServerSqlClient>
  } = {},
): Promise<DatabaseTableInfo> {
  const dbConfig = options.databaseConfig ?? await loadDatabaseConfig()
  const conn = resolveDbConnection(dbConfig, options.connection, options.env, options.cwd)

  if (conn.driver === 'sqlite')
    return inspectSqliteTable(conn.database, tableName)

  const client = await (options.openClient ?? openServerSqlClient)(conn)

  try {
    if (conn.driver === 'postgres') {
      const colRows = await client.query(
        `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
        [tableName],
      )
      if (colRows.length === 0)
        throw new Error(`Table "${tableName}" does not exist in PostgreSQL database ${conn.database}.`)

      const pkRows = await client.query(
        `SELECT kcu.column_name FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name WHERE tc.table_name = $1 AND tc.constraint_type = 'PRIMARY KEY'`,
        [tableName],
      )
      const pkSet = new Set(pkRows.map(r => String(r.column_name)))

      const columns: TableColumnInfo[] = colRows.map(r => ({
        name: String(r.column_name),
        type: String(r.data_type),
        nullable: String(r.is_nullable).toUpperCase() === 'YES',
        default: r.column_default !== null && r.column_default !== undefined ? String(r.column_default) : null,
        primaryKey: pkSet.has(String(r.column_name)),
      }))

      const idxRows = await client.query(
        `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = $1`,
        [tableName],
      )
      const indexes: TableIndexInfo[] = idxRows.map((r) => {
        const def = String(r.indexdef ?? '')
        const colMatch = /\(([^)]+)\)/.exec(def)
        const cols = colMatch ? colMatch[1]!.split(',').map(s => s.trim().replace(/^"|"$/g, '')) : []
        return {
          name: String(r.indexname),
          columns: cols,
          unique: /\bUNIQUE\b/i.test(def),
          primary: String(r.indexname).endsWith('_pkey'),
        }
      })

      const fkRows = await client.query(
        `SELECT kcu.column_name, ccu.table_name AS foreign_table_name, ccu.column_name AS foreign_column_name, rc.update_rule, rc.delete_rule FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name JOIN information_schema.referential_constraints rc ON rc.constraint_name = tc.constraint_name WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_name = $1`,
        [tableName],
      )
      const foreignKeys: TableForeignKeyInfo[] = fkRows.map(r => ({
        column: String(r.column_name),
        referencesTable: String(r.foreign_table_name),
        referencesColumn: String(r.foreign_column_name),
        onUpdate: String(r.update_rule ?? 'NO ACTION'),
        onDelete: String(r.delete_rule ?? 'NO ACTION'),
      }))

      const [countRow] = await client.query(`SELECT COUNT(*)::int AS count FROM ${quotePgIdent(tableName)}`)
      return {
        driver: 'postgres',
        database: conn.database,
        table: tableName,
        rowCount: Number(countRow?.count ?? 0),
        columns,
        indexes,
        foreignKeys,
      }
    }

    if (conn.driver === 'mysql') {
      const colRows = await client.query(
        `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
        [tableName],
      )
      if (colRows.length === 0)
        throw new Error(`Table "${tableName}" does not exist in MySQL database ${conn.database}.`)

      const columns: TableColumnInfo[] = colRows.map(r => ({
        name: String(r.COLUMN_NAME),
        type: String(r.COLUMN_TYPE),
        nullable: String(r.IS_NULLABLE).toUpperCase() === 'YES',
        default: r.COLUMN_DEFAULT !== null && r.COLUMN_DEFAULT !== undefined ? String(r.COLUMN_DEFAULT) : null,
        primaryKey: String(r.COLUMN_KEY) === 'PRI',
      }))

      const idxRows = await client.query(`SHOW INDEX FROM ${quoteMysqlIdent(tableName)}`)
      const idxMap = new Map<string, TableIndexInfo>()

      for (const r of idxRows) {
        const name = String(r.Key_name)
        const existing = idxMap.get(name)
        const col = String(r.Column_name)

        if (existing) {
          existing.columns.push(col)
        }
        else {
          idxMap.set(name, {
            name,
            columns: [col],
            unique: Number(r.Non_unique) === 0,
            primary: name === 'PRIMARY',
          })
        }
      }

      const fkRows = await client.query(
        `SELECT kcu.COLUMN_NAME, kcu.REFERENCED_TABLE_NAME, kcu.REFERENCED_COLUMN_NAME, rc.UPDATE_RULE, rc.DELETE_RULE FROM information_schema.KEY_COLUMN_USAGE kcu JOIN information_schema.REFERENTIAL_CONSTRAINTS rc ON rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME AND rc.CONSTRAINT_SCHEMA = kcu.CONSTRAINT_SCHEMA WHERE kcu.TABLE_SCHEMA = DATABASE() AND kcu.TABLE_NAME = ? AND kcu.REFERENCED_TABLE_NAME IS NOT NULL`,
        [tableName],
      )
      const foreignKeys: TableForeignKeyInfo[] = fkRows.map(r => ({
        column: String(r.COLUMN_NAME),
        referencesTable: String(r.REFERENCED_TABLE_NAME),
        referencesColumn: String(r.REFERENCED_COLUMN_NAME),
        onUpdate: String(r.UPDATE_RULE ?? 'RESTRICT'),
        onDelete: String(r.DELETE_RULE ?? 'RESTRICT'),
      }))

      const [countRow] = await client.query(`SELECT COUNT(*) AS count FROM ${quoteMysqlIdent(tableName)}`)
      return {
        driver: 'mysql',
        database: conn.database,
        table: tableName,
        rowCount: Number(countRow?.count ?? 0),
        columns,
        indexes: [...idxMap.values()],
        foreignKeys,
      }
    }

    throw new Error(`Unsupported database driver for db:table: "${conn.driver}"`)
  }
  finally {
    await client.close()
  }
}

/**
 * Monitor one or more configured database connections for liveness and
 * active-connection thresholds (`--max`).
 */
export async function monitorDatabases(options: {
  databases?: string[]
  max?: number
  databaseConfig?: Record<string, unknown>
  env?: NodeJS.ProcessEnv
  cwd?: string
} = {}): Promise<DatabaseMonitorReport> {
  const dbConfig = options.databaseConfig ?? await loadDatabaseConfig()
  const maxConnections = options.max ?? 100
  const env = options.env ?? process.env
  const defaultConn = env.DB_CONNECTION || String(dbConfig.default ?? 'sqlite')
  const targets = options.databases && options.databases.length > 0 ? options.databases : [defaultConn]

  const entries: DatabaseMonitorEntry[] = []

  for (const name of targets) {
    const started = performance.now()
    const conn = resolveDbConnection(dbConfig, name, env, options.cwd)

    try {
      const info = await inspectDatabase({
        counts: false,
        connection: name,
        databaseConfig: dbConfig,
        env,
        cwd: options.cwd,
      })
      const latencyMs = Math.round((performance.now() - started) * 100) / 100
      const open = info.openConnections ?? 1
      const overThreshold = open > maxConnections
      entries.push({
        connection: name,
        driver: info.driver,
        database: info.database,
        status: overThreshold ? 'warning' : 'ok',
        connections: open,
        maxConnections,
        latencyMs,
        message: overThreshold
          ? `Open connections (${open}) exceed maximum (${maxConnections})`
          : `OK (${open} open connection${open === 1 ? '' : 's'})`,
      })
    }
    catch (error) {
      const latencyMs = Math.round((performance.now() - started) * 100) / 100
      entries.push({
        connection: name,
        driver: conn.driver,
        database: conn.database,
        status: 'error',
        connections: null,
        maxConnections,
        latencyMs,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return {
    healthy: entries.every(e => e.status === 'ok'),
    maxConnections,
    databases: entries,
  }
}
