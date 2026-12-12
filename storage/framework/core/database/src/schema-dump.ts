/**
 * Deterministic Database Schema Dump & Fast Bootstrap Loader.
 *
 * Mirrors Laravel's `schema:dump`:
 * - `dumpDatabaseSchema({ dialect?, outputPath?, databasePath?, migrationsDir?, prune? })`
 *   produces a deterministic schema-only SQL file (`database/schema/<dialect>-schema.sql`)
 *   containing table/index/trigger/view DDL statements plus recorded migration rows.
 * - `loadSchemaDump(schemaPath?, options?)` applies a schema dump file cleanly
 *   for fast test / fresh environment bootstrapping.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Database as BunSqlite } from 'bun:sqlite'
import { toDialectPlaceholders } from '@stacksjs/query-builder'
import { QB_GENERATED_MARKER } from './hand-written-migrations'
import { planRequeue, readLedger } from './migration-ledger'
import { isPackageMigration } from './package-migrations'
import { splitSqlStatements } from './rollback'
import { db, ensureDatabaseConfigLoaded, getDatabaseDialect, resolvedDatabaseConfig } from './utils'

export interface SchemaDumpOptions {
  dialect?: 'sqlite' | 'postgres' | 'mysql'
  outputPath?: string
  databasePath?: string
  migrationsDir?: string
  prune?: boolean
}

export interface SchemaDumpResult {
  path: string
  dialect: string
  sql: string
  tableCount: number
  migrationCount: number
  prunedMigrations: string[]
}

export interface LoadSchemaDumpOptions {
  databasePath?: string
  dialect?: 'sqlite' | 'postgres' | 'mysql'
}

export interface LoadSchemaDumpResult {
  path: string
  statementsExecuted: number
}

function normalizeRows(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw)) return raw as Record<string, unknown>[]
  if (raw && typeof raw === 'object' && Array.isArray((raw as { rows?: unknown[] }).rows))
    return (raw as { rows: Record<string, unknown>[] }).rows
  return []
}

export function escapeSqlLiteral(value: string, dialect: 'sqlite' | 'postgres' | 'mysql' = 'sqlite'): string {
  if (dialect === 'mysql')
    return value.replace(/\\/g, '\\\\').replace(/'/g, '\'\'')
  return value.replace(/'/g, '\'\'')
}

export function quotePostgresIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`
}

export function quoteMysqlIdent(ident: string): string {
  return `\`${ident.replace(/`/g, '``')}\``
}

export function buildMysqlDumpInvocation(cfg: {
  name: string
  host?: string
  port?: number
  username?: string
  password?: string
}): { cmd: string[], env: Record<string, string | undefined> } {
  const args = ['--no-data', '--routines', '--triggers', '--compact']
  if (cfg.host) args.push('-h', cfg.host)
  if (cfg.port) args.push('-P', String(cfg.port))
  if (cfg.username) args.push('-u', cfg.username)
  args.push(cfg.name)
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...(cfg.password ? { MYSQL_PWD: cfg.password } : {}),
  }
  return { cmd: ['mysqldump', ...args], env }
}

function normalizeStatement(sql: string): string {
  const trimmed = sql.trim().replace(/;+\s*$/, '')
  return `${trimmed};`
}

async function queryActiveDb(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const dialect = getDatabaseDialect() as 'sqlite' | 'postgres' | 'mysql'
  const adapted = toDialectPlaceholders(sql, dialect)
  return normalizeRows(await db.unsafe(adapted, params).execute())
}

async function execActiveDb(sql: string): Promise<void> {
  await db.unsafe(sql).execute()
}

function dumpSqliteFromHandle(sqlite: BunSqlite): { ddlStatements: string[], tableCount: number, migrations: Array<{ migration: string, batch?: number }> } {
  const schemaRows = sqlite.query(
    `SELECT type, name, sql FROM sqlite_master
     WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
     ORDER BY CASE type
       WHEN 'table' THEN 1
       WHEN 'index' THEN 2
       WHEN 'trigger' THEN 3
       WHEN 'view' THEN 4
       ELSE 5
     END, name ASC`,
  ).all() as Array<{ type: string, name: string, sql: string }>

  let tableCount = 0
  let hasMigrationsTable = false
  const ddlStatements: string[] = []

  for (const row of schemaRows) {
    if (row.type === 'table') {
      tableCount++
      if (row.name === 'migrations') hasMigrationsTable = true
    }
    if (row.sql && row.sql.trim()) {
      ddlStatements.push(normalizeStatement(row.sql))
    }
  }

  const migrations: Array<{ migration: string, batch?: number }> = []
  if (hasMigrationsTable) {
    const cols = sqlite.query('PRAGMA table_info(migrations)').all() as Array<{ name: string }>
    const hasBatch = cols.some(c => c.name === 'batch')
    const rows: Array<{ migration: string, batch?: number }> = hasBatch
      ? sqlite.query('SELECT migration, batch FROM migrations ORDER BY id ASC, migration ASC').all() as Array<{ migration: string, batch?: number }>
      : sqlite.query('SELECT migration FROM migrations ORDER BY id ASC, migration ASC').all() as Array<{ migration: string }>
    for (const row of rows) {
      if (row.migration) migrations.push({ migration: String(row.migration), batch: row.batch !== undefined ? Number(row.batch) : undefined })
    }
  }

  return { ddlStatements, tableCount, migrations }
}

async function dumpSqliteFromActiveDb(): Promise<{ ddlStatements: string[], tableCount: number, migrations: Array<{ migration: string, batch?: number }> }> {
  const schemaRows = await queryActiveDb(
    `SELECT type, name, sql FROM sqlite_master
     WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
     ORDER BY CASE type
       WHEN 'table' THEN 1
       WHEN 'index' THEN 2
       WHEN 'trigger' THEN 3
       WHEN 'view' THEN 4
       ELSE 5
     END, name ASC`,
  )

  let tableCount = 0
  let hasMigrationsTable = false
  const ddlStatements: string[] = []

  for (const row of schemaRows) {
    const type = String(row.type ?? '')
    const name = String(row.name ?? '')
    const sql = String(row.sql ?? '')
    if (type === 'table') {
      tableCount++
      if (name === 'migrations') hasMigrationsTable = true
    }
    if (sql.trim()) {
      ddlStatements.push(normalizeStatement(sql))
    }
  }

  const migrations: Array<{ migration: string, batch?: number }> = []
  if (hasMigrationsTable) {
    const cols = await queryActiveDb('PRAGMA table_info(migrations)')
    const hasBatch = cols.some(c => String(c.name ?? '') === 'batch')
    const rows = hasBatch
      ? await queryActiveDb('SELECT migration, batch FROM migrations ORDER BY id ASC, migration ASC')
      : await queryActiveDb('SELECT migration FROM migrations ORDER BY id ASC, migration ASC')
    for (const row of rows) {
      if (row.migration) {
        migrations.push({
          migration: String(row.migration),
          batch: row.batch !== undefined && row.batch !== null ? Number(row.batch) : undefined,
        })
      }
    }
  }

  return { ddlStatements, tableCount, migrations }
}

async function dumpPostgresSchema(): Promise<{ ddlStatements: string[], tableCount: number, migrations: Array<{ migration: string, batch?: number }> }> {
  const cfg = resolvedDatabaseConfig().connections.postgres
  const ddlStatements: string[] = []
  let tableCount = 0

  if (cfg?.name) {
    try {
      const env = { ...process.env, ...(cfg.password ? { PGPASSWORD: cfg.password } : {}) }
      const args = ['--schema-only', '--no-owner', '--no-privileges']
      if (cfg.host) args.push('-h', cfg.host)
      if (cfg.port) args.push('-p', String(cfg.port))
      if (cfg.username) args.push('-U', cfg.username)
      args.push(cfg.name)
      const proc = Bun.spawnSync(['pg_dump', ...args], { env, stdout: 'pipe', stderr: 'pipe' })
      if (proc.exitCode === 0) {
        const text = new TextDecoder().decode(proc.stdout).trim()
        if (text) {
          const stmts = splitSqlStatements(text).map(normalizeStatement)
          const tables = await queryActiveDb(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name ASC`)
          const migrations = await readRecordedMigrations('postgres')
          return { ddlStatements: stmts, tableCount: tables.length, migrations }
        }
      }
    }
    catch {
      // Fall back to SQL catalog introspection below
    }
  }

  const tables = await queryActiveDb(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name ASC`,
  )
  tableCount = tables.length

  for (const t of tables) {
    const tableName = String(t.table_name ?? '')
    if (!tableName) continue
    const cols = await queryActiveDb(
      `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ?
       ORDER BY ordinal_position ASC`,
      [tableName],
    )
    const colDefs = cols.map((c) => {
      const parts = [quotePostgresIdent(String(c.column_name)), String(c.data_type).toUpperCase()]
      if (String(c.is_nullable).toUpperCase() === 'NO') parts.push('NOT NULL')
      if (c.column_default != null) parts.push(`DEFAULT ${String(c.column_default)}`)
      return `  ${parts.join(' ')}`
    })
    ddlStatements.push(`CREATE TABLE IF NOT EXISTS ${quotePostgresIdent(tableName)} (\n${colDefs.join(',\n')}\n);`)
  }

  const indexes = await queryActiveDb(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname ASC`,
  )
  for (const idx of indexes) {
    if (idx.indexdef) ddlStatements.push(normalizeStatement(String(idx.indexdef)))
  }

  const migrations = await readRecordedMigrations('postgres')
  return { ddlStatements, tableCount, migrations }
}

async function dumpMysqlSchema(): Promise<{ ddlStatements: string[], tableCount: number, migrations: Array<{ migration: string, batch?: number }> }> {
  const cfg = resolvedDatabaseConfig().connections.mysql
  const ddlStatements: string[] = []

  if (cfg?.name) {
    try {
      const { cmd, env } = buildMysqlDumpInvocation({
        name: cfg.name,
        host: cfg.host,
        port: cfg.port,
        username: cfg.username,
        password: cfg.password,
      })
      const proc = Bun.spawnSync(cmd, { env, stdout: 'pipe', stderr: 'pipe' })
      if (proc.exitCode === 0) {
        const text = new TextDecoder().decode(proc.stdout).trim()
        if (text) {
          const stmts = splitSqlStatements(text).map(normalizeStatement)
          const tables = await queryActiveDb(`SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name ASC`)
          const migrations = await readRecordedMigrations('mysql')
          return { ddlStatements: stmts, tableCount: tables.length, migrations }
        }
      }
    }
    catch {
      // Fall back to SHOW CREATE TABLE below
    }
  }

  const tables = await queryActiveDb(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name ASC`,
  )
  for (const t of tables) {
    const name = String(t.table_name ?? t.TABLE_NAME ?? '')
    if (!name) continue
    const createRows = await queryActiveDb(`SHOW CREATE TABLE ${quoteMysqlIdent(name)}`)
    const createSql = createRows[0]?.['Create Table'] ?? createRows[0]?.['create table']
    if (createSql) ddlStatements.push(normalizeStatement(String(createSql)))
  }

  const migrations = await readRecordedMigrations('mysql')
  return { ddlStatements, tableCount: tables.length, migrations }
}

async function readRecordedMigrations(dialect: 'postgres' | 'mysql'): Promise<Array<{ migration: string, batch?: number }>> {
  try {
    const colQuery = dialect === 'postgres'
      ? `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'migrations'`
      : `SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'migrations'`
    const cols = await queryActiveDb(colQuery)
    if (cols.length === 0) return []
    const hasBatch = cols.some(c => String(c.column_name ?? c.COLUMN_NAME ?? '').toLowerCase() === 'batch')
    const rows = hasBatch
      ? await queryActiveDb('SELECT migration, batch FROM migrations ORDER BY id ASC, migration ASC')
      : await queryActiveDb('SELECT migration FROM migrations ORDER BY id ASC, migration ASC')
    return rows
      .filter(r => r.migration)
      .map(r => ({
        migration: String(r.migration),
        batch: r.batch !== undefined && r.batch !== null ? Number(r.batch) : undefined,
      }))
  }
  catch {
    return []
  }
}

function buildDumpContent(
  dialect: 'sqlite' | 'postgres' | 'mysql',
  ddlStatements: string[],
  migrations: Array<{ migration: string, batch?: number }>,
): string {
  const lines: string[] = [
    `-- Stacks Schema Dump (${dialect})`,
    '',
  ]

  for (const stmt of ddlStatements) {
    lines.push(stmt)
    lines.push('')
  }

  if (migrations.length > 0) {
    lines.push('-- Recorded Migrations')
    for (const m of migrations) {
      const escaped = escapeSqlLiteral(m.migration, dialect)
      if (dialect === 'sqlite') {
        if (m.batch !== undefined)
          lines.push(`INSERT OR IGNORE INTO migrations (migration, batch) VALUES ('${escaped}', ${m.batch});`)
        else
          lines.push(`INSERT OR IGNORE INTO migrations (migration) VALUES ('${escaped}');`)
      }
      else if (dialect === 'postgres') {
        if (m.batch !== undefined)
          lines.push(`INSERT INTO migrations (migration, batch) VALUES ('${escaped}', ${m.batch}) ON CONFLICT (migration) DO NOTHING;`)
        else
          lines.push(`INSERT INTO migrations (migration) VALUES ('${escaped}') ON CONFLICT (migration) DO NOTHING;`)
      }
      else {
        if (m.batch !== undefined)
          lines.push(`INSERT IGNORE INTO migrations (migration, batch) VALUES ('${escaped}', ${m.batch});`)
        else
          lines.push(`INSERT IGNORE INTO migrations (migration) VALUES ('${escaped}');`)
      }
    }
    lines.push('')
  }

  return lines.join('\n')
}

/**
 * Generate a deterministic schema-only SQL dump (`database/schema/<dialect>-schema.sql`).
 */
export async function dumpDatabaseSchema(options: SchemaDumpOptions = {}): Promise<SchemaDumpResult> {
  const dialect = (options.dialect ?? getDatabaseDialect()) as 'sqlite' | 'postgres' | 'mysql'
  const outputPath = options.outputPath ?? join(process.cwd(), 'database', 'schema', `${dialect}-schema.sql`)

  let dump: { ddlStatements: string[], tableCount: number, migrations: Array<{ migration: string, batch?: number }> }

  if (dialect === 'sqlite') {
    if (options.databasePath) {
      const sqlite = new BunSqlite(options.databasePath, { readonly: true })
      try {
        dump = dumpSqliteFromHandle(sqlite)
      }
      finally {
        sqlite.close()
      }
    }
    else {
      dump = await dumpSqliteFromActiveDb()
    }
  }
  else if (dialect === 'postgres') {
    dump = await dumpPostgresSchema()
  }
  else {
    dump = await dumpMysqlSchema()
  }

  const sql = buildDumpContent(dialect, dump.ddlStatements, dump.migrations)
  mkdirSync(dirname(outputPath), { recursive: true })
  writeFileSync(outputPath, sql, 'utf8')

  const prunedMigrations: string[] = []
  if (options.prune && options.migrationsDir && existsSync(options.migrationsDir)) {
    const recorded = new Set(dump.migrations.map(m => m.migration))
    for (const file of readdirSync(options.migrationsDir).sort()) {
      if (!file.endsWith('.sql')) continue
      if (recorded.has(file) || recorded.has(file.replace(/\.sql$/, ''))) {
        unlinkSync(join(options.migrationsDir, file))
        prunedMigrations.push(file)
      }
    }
  }

  return {
    path: outputPath,
    dialect,
    sql,
    tableCount: dump.tableCount,
    migrationCount: dump.migrations.length,
    prunedMigrations,
  }
}

/**
 * Apply a schema dump SQL file cleanly to bootstrap a database.
 */
export async function loadSchemaDump(
  schemaPath?: string,
  options: LoadSchemaDumpOptions = {},
): Promise<LoadSchemaDumpResult> {
  const dialect = (options.dialect ?? getDatabaseDialect()) as 'sqlite' | 'postgres' | 'mysql'
  const resolvedPath = schemaPath ?? join(process.cwd(), 'database', 'schema', `${dialect}-schema.sql`)

  if (!existsSync(resolvedPath))
    throw new Error(`[database] Schema dump file not found: ${resolvedPath}`)

  const sqlContent = readFileSync(resolvedPath, 'utf8')
  const statements = splitSqlStatements(sqlContent)

  if (options.databasePath) {
    mkdirSync(dirname(options.databasePath), { recursive: true })
    const sqlite = new BunSqlite(options.databasePath)
    try {
      sqlite.exec('PRAGMA foreign_keys = OFF;')
      for (const stmt of statements) {
        sqlite.exec(stmt)
      }
      sqlite.exec('PRAGMA foreign_keys = ON;')
    }
    finally {
      sqlite.close()
    }
  }
  else {
    const isSqlite = dialect === 'sqlite'
    if (isSqlite) await execActiveDb('PRAGMA foreign_keys = OFF')
    try {
      for (const stmt of statements) {
        await execActiveDb(stmt)
      }
    }
    finally {
      if (isSqlite) await execActiveDb('PRAGMA foreign_keys = ON')
    }
  }

  return {
    path: resolvedPath,
    statementsExecuted: statements.length,
  }
}

/** Sorts before every migration, and the next squash overwrites it. */
const SQUASHED_SCHEMA_MIGRATION = '0000000000-squashed-schema.sql'

const SQUASHED_MIGRATION_RE = /^INSERT OR IGNORE INTO migrations \(migration\) VALUES \('((?:[^']|'')*)'\);$/gm

/**
 * Collapse the applied migrations into one schema file (`buddy migrate:squash`).
 *
 * The file holds the live tables the migrations created, with their indexes
 * and triggers, as `IF NOT EXISTS` statements, and records the migrations it
 * replaces. Tables `buddy migrate` creates in code stay out, since the run
 * creates them itself.
 */
export async function squashMigrations(options: { prune?: boolean } = {}): Promise<{ path: string, squashed: string[], pruned: string[] }> {
  await ensureDatabaseConfigLoaded()
  const dialect = getDatabaseDialect()
  if (dialect !== 'sqlite')
    throw new Error(`[database] migrate:squash supports SQLite only, and the configured database is ${dialect}.`)

  const { activeMigrationDirectory, featureGateForLedger, pendingMigrationFiles } = await import('./migrations')
  const pending = await pendingMigrationFiles()
  if (pending.length > 0)
    throw new Error(`[database] ${pending.length} migration(s) have not run yet, starting with ${pending[0]}. Run \`./buddy migrate\` first.`)

  const dir = await activeMigrationDirectory()
  const gate = await featureGateForLedger(dir)
  const squashed = (await readLedger()).filter(file => file !== SQUASHED_SCHEMA_MIGRATION && !gate.exclude.has(file) && !isPackageMigration(file))
  // Even unrecorded, the schema file holds the tables of the files --prune deleted.
  const files = [SQUASHED_SCHEMA_MIGRATION, ...squashed]
    .filter(file => existsSync(join(dir, file)))
    .map(file => ({ file, sql: gate.rewrite(readFileSync(join(dir, file), 'utf8')), recorded: true }))
  // Against an empty schema, every table the migrations leave in place is missing.
  const tables = new Set(planRequeue(files, new Set()).missing)
  for (const rename of (gate.frameworkRenames ?? []).flatMap(group => group.tables)) {
    if (tables.has(rename.from))
      tables.add(rename.to)
  }

  const objects = await queryActiveDb(
    `SELECT type, name, tbl_name, sql FROM sqlite_master
     WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
     ORDER BY CASE type
       WHEN 'table' THEN 1
       WHEN 'index' THEN 2
       WHEN 'trigger' THEN 3
       WHEN 'view' THEN 4
       ELSE 5
     END, name ASC`,
  )
  const codeTables = new Set(objects
    .filter(row => row.type === 'table' && !String(row.sql).startsWith('CREATE VIRTUAL TABLE') && !tables.has(String(row.name).toLowerCase()))
    .map(row => String(row.name).toLowerCase()))

  const path = join(dir, SQUASHED_SCHEMA_MIGRATION)
  writeFileSync(path, [
    QB_GENERATED_MARKER,
    '-- Written by `buddy migrate:squash`',
    '',
    ...objects
      .filter(row => !codeTables.has(String(row.tbl_name).toLowerCase()))
      .flatMap(row => [normalizeStatement(String(row.sql).replace(/^CREATE (TABLE|(?:UNIQUE )?INDEX|TRIGGER|VIEW|VIRTUAL TABLE) /, 'CREATE $1 IF NOT EXISTS ')), '']),
    '-- Replaced Migrations',
    ...squashed.map(file => `INSERT OR IGNORE INTO migrations (migration) VALUES ('${escapeSqlLiteral(file)}');`),
    '',
  ].join('\n'), 'utf8')

  const pruned = options.prune ? squashed.filter(file => existsSync(join(dir, file))) : []
  for (const file of pruned)
    unlinkSync(join(dir, file))

  return { path, squashed, pruned }
}

/**
 * The squashed schema file the ledger lacks, if any, and the migrations it replaces.
 *
 * A database that recorded one of those migrations predates the squash and
 * records the file without running it. A fresh one loads it first, which
 * records the migrations it replaces.
 */
export async function squashedSchemaPlan(dir: string): Promise<{ file: string, replaced: string[], load: boolean } | undefined> {
  const path = join(dir, SQUASHED_SCHEMA_MIGRATION)
  if (!existsSync(path))
    return undefined

  const ledger = await readLedger()
  if (ledger.includes(SQUASHED_SCHEMA_MIGRATION))
    return undefined

  const replaced = [...readFileSync(path, 'utf8').matchAll(SQUASHED_MIGRATION_RE)].map(match => match[1]!.replaceAll('\'\'', '\''))
  return { file: SQUASHED_SCHEMA_MIGRATION, replaced, load: !ledger.some(file => replaced.includes(file)) }
}
