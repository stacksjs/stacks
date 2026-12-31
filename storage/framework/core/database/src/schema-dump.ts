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
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Database as BunSqlite } from 'bun:sqlite'
import { toDialectPlaceholders } from '@stacksjs/query-builder'
import { migrationEffects, migrationRemovals, planRequeue } from './migration-ledger'
import { stagedMigrationName } from './package-migrations'
import { extractUpSql, splitSqlStatements } from './rollback'
import { trackIgnoredSchemaDump } from './ignored-migrations'
import { compileTypeScriptMigrationSql, isMigrationFile, isTypeScriptMigrationFile } from './ts-migrations'
import { db, getDatabaseDialect, resolvedDatabaseConfig } from './utils'

export interface SchemaDumpOptions {
  dialect?: 'sqlite' | 'postgres' | 'mysql'
  format?: 'sql' | 'ts'
  outputPath?: string
  databasePath?: string
  migrationsDir?: string
  prune?: boolean
}

export interface SchemaDumpResult {
  path: string
  dialect: string
  format: 'sql' | 'ts'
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

interface SqliteObject { type: string, name: string, tbl_name: string, sql: string }

function dumpSqliteFromHandle(sqlite: BunSqlite): { objects: SqliteObject[], migrations: Array<{ migration: string, batch?: number }> } {
  const objects = (sqlite.query(
    `SELECT type, name, tbl_name, sql FROM sqlite_master
     WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
     ORDER BY CASE type
       WHEN 'table' THEN 1
       WHEN 'index' THEN 2
       WHEN 'trigger' THEN 3
       WHEN 'view' THEN 4
       ELSE 5
     END, name ASC`,
  ).all() as SqliteObject[]).filter(row => row.sql.trim())

  const migrations: Array<{ migration: string, batch?: number }> = []

  if (objects.some(row => row.type === 'table' && row.name === 'migrations')) {
    const cols = sqlite.query('PRAGMA table_info(migrations)').all() as Array<{ name: string }>
    const hasBatch = cols.some(c => c.name === 'batch')
    const rows: Array<{ migration: string, batch?: number }> = hasBatch
      ? sqlite.query('SELECT migration, batch FROM migrations ORDER BY id ASC, migration ASC').all() as Array<{ migration: string, batch?: number }>
      : sqlite.query('SELECT migration FROM migrations ORDER BY id ASC, migration ASC').all() as Array<{ migration: string }>

    for (const row of rows) {
      if (row.migration) migrations.push({ migration: String(row.migration), batch: row.batch !== undefined ? Number(row.batch) : undefined })
    }
  }

  return { objects, migrations }
}

async function dumpSqliteFromActiveDb(): Promise<{ objects: SqliteObject[], migrations: Array<{ migration: string, batch?: number }> }> {
  const objects = (await queryActiveDb(
    `SELECT type, name, tbl_name, sql FROM sqlite_master
     WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
     ORDER BY CASE type
       WHEN 'table' THEN 1
       WHEN 'index' THEN 2
       WHEN 'trigger' THEN 3
       WHEN 'view' THEN 4
       ELSE 5
     END, name ASC`,
  ))
    .map(row => ({ type: String(row.type ?? ''), name: String(row.name ?? ''), tbl_name: String(row.tbl_name ?? ''), sql: String(row.sql ?? '') }))
    .filter(row => row.sql.trim())

  const migrations: Array<{ migration: string, batch?: number }> = []

  if (objects.some(row => row.type === 'table' && row.name === 'migrations')) {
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

  return { objects, migrations }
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

function buildMigrationInsertStatements(
  dialect: 'sqlite' | 'postgres' | 'mysql',
  migrations: Array<{ migration: string, batch?: number }>,
): string[] {
  const statements: string[] = []

  for (const m of migrations) {
    const escaped = escapeSqlLiteral(m.migration, dialect)

    if (dialect === 'sqlite') {
      if (m.batch !== undefined)
        statements.push(`INSERT OR IGNORE INTO migrations (migration, batch) VALUES ('${escaped}', ${m.batch});`)
      else
        statements.push(`INSERT OR IGNORE INTO migrations (migration) VALUES ('${escaped}');`)
    }
    else if (dialect === 'postgres') {
      if (m.batch !== undefined)
        statements.push(`INSERT INTO migrations (migration, batch) VALUES ('${escaped}', ${m.batch}) ON CONFLICT (migration) DO NOTHING;`)
      else
        statements.push(`INSERT INTO migrations (migration) VALUES ('${escaped}') ON CONFLICT (migration) DO NOTHING;`)
    }
    else {
      if (m.batch !== undefined)
        statements.push(`INSERT IGNORE INTO migrations (migration, batch) VALUES ('${escaped}', ${m.batch});`)
      else
        statements.push(`INSERT IGNORE INTO migrations (migration) VALUES ('${escaped}');`)
    }
  }

  return statements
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
    lines.push(...buildMigrationInsertStatements(dialect, migrations))
    lines.push('')
  }

  return lines.join('\n')
}

interface SqliteTableColumnInfo {
  name: string
  type: string
  notnull: number
  dflt_value: string | null
  pk: number
}

interface SqliteTableIndexInfo {
  name: string
  unique: boolean
  origin: string
  columns: string[]
}

interface SqliteTableFkInfo {
  from: string
  table: string
  to: string
  on_update: string
  on_delete: string
}

interface SqliteTableSchemaSnapshot {
  name: string
  columns: SqliteTableColumnInfo[]
  indexes: SqliteTableIndexInfo[]
  foreignKeys: SqliteTableFkInfo[]
}

function quoteTsString(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, '\\\'')}'`
}

function sqliteColumnToBlueprintLine(col: SqliteTableColumnInfo, isSingleAutoId: boolean, usesRawSql: { value: boolean }): string {
  if (isSingleAutoId)
    return '    table.id()'

  const rawType = (col.type || '').trim().toUpperCase()
  let call: string
  const varcharMatch = /^(?:VAR)?CHAR\s*\(\s*(\d+)\s*\)$/.exec(rawType)

  if (varcharMatch) {
    const len = Number(varcharMatch[1])
    call = len === 255 ? `table.string(${quoteTsString(col.name)})` : `table.string(${quoteTsString(col.name)}, ${len})`
  }
  else if (rawType.includes('BOOL')) {
    call = `table.boolean(${quoteTsString(col.name)})`
  }
  else if (rawType.includes('BIGINT')) {
    call = `table.bigInteger(${quoteTsString(col.name)})`
  }
  else if (rawType.includes('INT')) {
    call = `table.integer(${quoteTsString(col.name)})`
  }
  else if (rawType.includes('DOUBLE')) {
    call = `table.double(${quoteTsString(col.name)})`
  }
  else if (rawType.includes('REAL') || rawType.includes('FLOAT')) {
    call = `table.float(${quoteTsString(col.name)})`
  }
  else if (rawType.includes('DECIMAL') || rawType.includes('NUMERIC')) {
    call = `table.decimal(${quoteTsString(col.name)})`
  }
  else if (rawType.includes('DATETIME') || rawType.includes('TIMESTAMP')) {
    call = `table.timestamp(${quoteTsString(col.name)})`
  }
  else if (rawType === 'DATE') {
    call = `table.date(${quoteTsString(col.name)})`
  }
  else if (rawType.includes('JSON')) {
    call = `table.json(${quoteTsString(col.name)})`
  }
  else if (rawType.includes('BLOB')) {
    call = `table.binary(${quoteTsString(col.name)})`
  }
  else if (rawType.includes('TEXT')) {
    call = `table.text(${quoteTsString(col.name)})`
  }
  else {
    call = `table.string(${quoteTsString(col.name)})`
  }

  const modifiers: string[] = []
  if (col.pk > 0)
    modifiers.push('.primary()')
  else if (col.notnull === 0)
    modifiers.push('.nullable()')

  if (col.dflt_value !== null && col.dflt_value !== undefined) {
    const trimmed = String(col.dflt_value).trim()
    const unwrapped = trimmed.startsWith('(') && trimmed.endsWith(')') ? trimmed.slice(1, -1).trim() : trimmed

    if (/^CURRENT_TIMESTAMP$/i.test(unwrapped)) {
      modifiers.push('.useCurrent()')
    }
    else if (/^'(?:[^']|'')*'$/.test(trimmed)) {
      const inner = trimmed.slice(1, -1).replace(/''/g, '\'')
      modifiers.push(`.default(${quoteTsString(inner)})`)
    }
    else if (rawType.includes('BOOL') && (unwrapped === '0' || unwrapped === '1' || /^true$/i.test(unwrapped) || /^false$/i.test(unwrapped))) {
      modifiers.push(`.default(${unwrapped === '1' || /^true$/i.test(unwrapped) ? 'true' : 'false'})`)
    }
    else if (/^-?\d+(?:\.\d+)?$/.test(unwrapped)) {
      modifiers.push(`.default(${unwrapped})`)
    }
    else if (!/^NULL$/i.test(unwrapped)) {
      usesRawSql.value = true
      modifiers.push(`.default(rawSql(${quoteTsString(unwrapped)}))`)
    }
  }

  return `    ${call}${modifiers.join('')}`
}

async function introspectSqliteTable(
  tableName: string,
  queryFn: (sql: string) => Promise<Record<string, unknown>[]> | Record<string, unknown>[],
): Promise<SqliteTableSchemaSnapshot> {
  const safeTable = tableName.replace(/"/g, '""')
  const colRows = await queryFn(`PRAGMA table_info("${safeTable}")`)
  const columns: SqliteTableColumnInfo[] = colRows.map(r => ({
    name: String(r.name ?? ''),
    type: String(r.type ?? ''),
    notnull: Number(r.notnull ?? 0),
    dflt_value: r.dflt_value !== null && r.dflt_value !== undefined ? String(r.dflt_value) : null,
    pk: Number(r.pk ?? 0),
  }))

  const idxRows = await queryFn(`PRAGMA index_list("${safeTable}")`)
  const indexes: SqliteTableIndexInfo[] = []

  for (const idx of idxRows) {
    const idxName = String(idx.name ?? '')
    const origin = String(idx.origin ?? '')
    if (!idxName || origin === 'pk')
      continue

    const safeIdx = idxName.replace(/"/g, '""')
    const idxCols = await queryFn(`PRAGMA index_info("${safeIdx}")`)
    const cols = idxCols
      .sort((a, b) => Number(a.seqno ?? 0) - Number(b.seqno ?? 0))
      .map(c => String(c.name ?? ''))
      .filter(Boolean)

    if (cols.length > 0) {
      indexes.push({
        name: idxName,
        unique: Number(idx.unique ?? 0) === 1,
        origin,
        columns: cols,
      })
    }
  }

  const fkRows = await queryFn(`PRAGMA foreign_key_list("${safeTable}")`)
  const foreignKeys: SqliteTableFkInfo[] = fkRows
    .map(r => ({
      from: String(r.from ?? ''),
      table: String(r.table ?? ''),
      to: String(r.to ?? 'id') || 'id',
      on_update: String(r.on_update ?? 'NO ACTION'),
      on_delete: String(r.on_delete ?? 'NO ACTION'),
    }))
    .filter(fk => fk.from && fk.table)

  return { name: tableName, columns, indexes, foreignKeys }
}

function buildTsSchemaDumpContent(options: {
  dialect: 'sqlite' | 'postgres' | 'mysql'
  sqliteTables?: SqliteTableSchemaSnapshot[]
  rawStatements: string[]
  migrations: Array<{ migration: string, batch?: number }>
}): string {

  const usesRawSql = { value: false }
  const blocks: string[] = []

  if (options.sqliteTables && options.sqliteTables.length > 0) {
    for (const snap of options.sqliteTables) {
      const pkCols = snap.columns.filter(c => c.pk > 0)
      const hasSingleAutoId = pkCols.length === 1 && pkCols[0]!.name === 'id' && /INT/i.test(pkCols[0]!.type)
      const colLines = snap.columns.map(col =>
        sqliteColumnToBlueprintLine(col, hasSingleAutoId && col.name === 'id', usesRawSql),
      )

      if (pkCols.length > 1) {
        const pkList = pkCols.sort((a, b) => a.pk - b.pk).map(c => quoteTsString(c.name)).join(', ')
        colLines.push(`    table.primary([${pkList}])`)
      }

      for (const idx of snap.indexes) {
        const colsExpr = idx.columns.length === 1
          ? quoteTsString(idx.columns[0]!)
          : `[${idx.columns.map(quoteTsString).join(', ')}]`
        const customName = !idx.name.startsWith('sqlite_autoindex_') ? `, ${quoteTsString(idx.name)}` : ''
        colLines.push(idx.unique
          ? `    table.unique(${colsExpr}${customName})`
          : `    table.index(${colsExpr}${customName})`)
      }

      for (const fk of snap.foreignKeys) {
        const parts = [
          `table.foreign(${quoteTsString(fk.from)})`,
          `.references(${quoteTsString(fk.to)})`,
          `.on(${quoteTsString(fk.table)})`,
        ]
        if (fk.on_delete && fk.on_delete.toUpperCase() !== 'NO ACTION')
          parts.push(`.onDelete(${quoteTsString(fk.on_delete.toLowerCase())})`)
        if (fk.on_update && fk.on_update.toUpperCase() !== 'NO ACTION')
          parts.push(`.onUpdate(${quoteTsString(fk.on_update.toLowerCase())})`)
        colLines.push(`    ${parts.join('')}`)
      }

      blocks.push([
        `  await Schema.createIfNotExists(${quoteTsString(snap.name)}, (table) => {`,
        ...colLines,
        '  })',
      ].join('\n'))
    }
  }

  for (const stmt of options.rawStatements) {
    const escaped = stmt.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')
    blocks.push(`  await Schema.raw(\`${escaped}\`)`)
  }

  const imports = usesRawSql.value
    ? `import { rawSql, Schema } from '@stacksjs/database'`
    : `import { Schema } from '@stacksjs/database'`

  const lines: string[] = [
    imports,
    '',
  ]

  if (options.migrations.length > 0) {
    lines.push('export const recordedMigrations = [')

    for (const m of options.migrations) {
      const batchPart = m.batch !== undefined ? `, batch: ${m.batch}` : ''
      lines.push(`  { migration: ${quoteTsString(m.migration)}${batchPart} },`)
    }

    lines.push('] as const')
    lines.push('')
  }

  lines.push('export default async () => {')
  if (blocks.length > 0)
    lines.push(blocks.join('\n\n'))
  lines.push('}')
  lines.push('')

  return lines.join('\n')
}

/**
 * Where `schema:dump` writes, and where a fresh `buddy migrate` looks for the
 * dump to load first. `DB_SCHEMA_PATH` names another folder, for a second
 * database whose migrations `DB_MIGRATIONS_PATH` already keeps apart: loading
 * the first one's dump would give it every table the first one has.
 */
export function schemaDumpPath(dialect: string, format: 'sql' | 'ts' = 'sql'): string {
  return join(resolve(process.cwd(), process.env.DB_SCHEMA_PATH || 'database/schema'), `${dialect}-schema.${format}`)
}

/**
 * Find an existing schema dump for `dialect` (prefers `.ts`, falls back to `.sql`).
 */
export function findSchemaDumpPath(dialect: string): string | null {
  const tsPath = schemaDumpPath(dialect, 'ts')
  if (existsSync(tsPath))
    return tsPath

  const sqlPath = schemaDumpPath(dialect, 'sql')
  if (existsSync(sqlPath))
    return sqlPath

  return null
}

/**
 * The live tables no recorded migration creates: `buddy migrate` creates them
 * in code. Recorded files count whatever their feature, as do the previous
 * dump and installed packages' staged migrations. The ledger stays, for its rows.
 */
async function tablesCreatedInCode(found: { objects: SqliteObject[], migrations: Array<{ migration: string }> }, dir: string, previousDump: string): Promise<Set<string>> {
  const { featureGateForLedger } = await import('./migrations')
  const { frameworkRenames } = await featureGateForLedger(dir)
  const recorded = new Set(found.migrations.map(row => row.migration))
  const sources = [...recorded]
    .filter(file => existsSync(join(dir, file)))
    .map(file => ({ file, path: join(dir, file) }))
  if (existsSync(previousDump))
    sources.push({ file: basename(previousDump), path: previousDump })
  const { packageMigrationRoots } = await import('@stacksjs/config')

  for (const root of packageMigrationRoots()) {
    for (const file of readdirSync(root.dir).filter(name => name.endsWith('.sql'))) {
      if (recorded.has(stagedMigrationName(root.package, file)))
        sources.push({ file: stagedMigrationName(root.package, file), path: join(root.dir, file) })
    }
  }

  const compiledSources = await Promise.all(sources.map(async ({ file, path }) => ({
    file,
    sql: isTypeScriptMigrationFile(path)
      ? (await compileTypeScriptMigrationSql(path, 'sqlite')).join(';\n')
      : extractUpSql(readFileSync(path, 'utf8')),
    recorded: true,
  })))
  const created = new Set(planRequeue(compiledSources, new Set()).missing)

  for (const rename of (frameworkRenames ?? []).flatMap(group => group.tables)) {
    if (created.has(rename.from))
      created.add(rename.to)
  }

  return new Set(found.objects
    .filter(row => row.type === 'table' && row.name !== 'migrations' && !row.sql.startsWith('CREATE VIRTUAL TABLE') && !created.has(row.name.toLowerCase()))
    .map(row => row.name.toLowerCase()))
}

/**
 * Generate a deterministic schema-only SQL dump (`database/schema/<dialect>-schema.sql`).
 */
export async function dumpDatabaseSchema(options: SchemaDumpOptions = {}): Promise<SchemaDumpResult> {
  const dialect = (options.dialect ?? getDatabaseDialect()) as 'sqlite' | 'postgres' | 'mysql'
  const format: 'sql' | 'ts' = options.format
    ?? (options.outputPath?.toLowerCase().endsWith('.ts') ? 'ts' : 'sql')
  if (options.prune && dialect !== 'sqlite')
    throw new Error(`[database] schema:dump --prune is SQLite-only: buddy migrate does not load a ${dialect} dump, so a fresh database would miss the pruned tables.`)

  const defaultPath = schemaDumpPath(dialect, format)
  const validAutoPaths = new Set([schemaDumpPath(dialect, 'sql'), schemaDumpPath(dialect, 'ts')])
  if (options.prune && options.outputPath && !validAutoPaths.has(resolve(options.outputPath)))
    throw new Error(`[database] buddy migrate never loads ${options.outputPath}, so a fresh database would miss the pruned tables. Drop --output, or run without --prune.`)

  const outputPath = options.outputPath ?? defaultPath

  let dump: { ddlStatements: string[], tableCount: number, migrations: Array<{ migration: string, batch?: number }> }
  let sqliteSnapshots: SqliteTableSchemaSnapshot[] | undefined
  let tsRawStatements: string[] = []
  let inCode = new Set<string>()

  if (dialect === 'sqlite') {
    let found: Awaited<ReturnType<typeof dumpSqliteFromActiveDb>>

    if (options.databasePath) {
      const sqlite = new BunSqlite(options.databasePath, { readonly: true })

      try {
        found = dumpSqliteFromHandle(sqlite)

        if (format === 'ts') {
          if (options.migrationsDir && existsSync(options.migrationsDir))
            inCode = await tablesCreatedInCode(found, options.migrationsDir, outputPath)
          const kept = found.objects.filter(row => !inCode.has(row.tbl_name.toLowerCase()))
          sqliteSnapshots = []

          for (const row of kept) {
            if (row.type === 'table' && !row.sql.toUpperCase().startsWith('CREATE VIRTUAL TABLE')) {
              sqliteSnapshots.push(await introspectSqliteTable(row.name, sql => sqlite.query(sql).all() as Record<string, unknown>[]))
            }
            else if (row.type !== 'index') {
              tsRawStatements.push(normalizeStatement(row.sql.replace(/^CREATE (TABLE|(?:UNIQUE )?INDEX|TRIGGER|VIEW|VIRTUAL TABLE) /, 'CREATE $1 IF NOT EXISTS ')))
            }
          }
        }
      }
      finally {
        sqlite.close()
      }
    }
    else {
      found = await dumpSqliteFromActiveDb()

      if (format === 'ts') {
        if (options.migrationsDir && existsSync(options.migrationsDir))
          inCode = await tablesCreatedInCode(found, options.migrationsDir, outputPath)
        const kept = found.objects.filter(row => !inCode.has(row.tbl_name.toLowerCase()))
        sqliteSnapshots = []

        for (const row of kept) {
          if (row.type === 'table' && !row.sql.toUpperCase().startsWith('CREATE VIRTUAL TABLE')) {
            sqliteSnapshots.push(await introspectSqliteTable(row.name, sql => queryActiveDb(sql)))
          }
          else if (row.type !== 'index') {
            tsRawStatements.push(normalizeStatement(row.sql.replace(/^CREATE (TABLE|(?:UNIQUE )?INDEX|TRIGGER|VIEW|VIRTUAL TABLE) /, 'CREATE $1 IF NOT EXISTS ')))
          }
        }
      }
    }

    if (format !== 'ts' && options.migrationsDir && existsSync(options.migrationsDir))
      inCode = await tablesCreatedInCode(found, options.migrationsDir, outputPath)
    const kept = found.objects.filter(row => !inCode.has(row.tbl_name.toLowerCase()))
    dump = {
      ddlStatements: kept.map(row => normalizeStatement(row.sql.replace(/^CREATE (TABLE|(?:UNIQUE )?INDEX|TRIGGER|VIEW|VIRTUAL TABLE) /, 'CREATE $1 IF NOT EXISTS '))),
      tableCount: kept.filter(row => row.type === 'table').length,
      migrations: found.migrations,
    }
  }
  else if (dialect === 'postgres') {
    dump = await dumpPostgresSchema()
    tsRawStatements = dump.ddlStatements
  }
  else {
    dump = await dumpMysqlSchema()
    tsRawStatements = dump.ddlStatements
  }

  const pruneDir = options.prune && options.migrationsDir && existsSync(options.migrationsDir) ? options.migrationsDir : undefined
  const recorded = new Set(dump.migrations.map(m => m.migration))
  const pruned = pruneDir
    ? readdirSync(pruneDir).sort().filter(file => isMigrationFile(file) && (recorded.has(file) || recorded.has(file.replace(/\.(?:sql|ts)$/i, '')))).map(file => join(pruneDir, file))
    : []

  for (const path of pruned) {
    const up = isTypeScriptMigrationFile(path)
      ? (await compileTypeScriptMigrationSql(path, dialect)).join(';\n')
      : extractUpSql(readFileSync(path, 'utf8'))
    const table = [...migrationEffects(up), ...migrationRemovals(up)].map(effect => effect.table?.toLowerCase()).find(name => name !== undefined && inCode.has(name))
    if (table)
      throw new Error(`[database] ${basename(path)} changes ${table}, which buddy migrate builds in code and the dump leaves out, so a fresh database would miss that change. Run without --prune.`)
  }

  const content = format === 'ts'
    ? buildTsSchemaDumpContent({
        dialect,
        sqliteTables: sqliteSnapshots,
        rawStatements: tsRawStatements,
        migrations: dump.migrations,
      })
    : buildDumpContent(dialect, dump.ddlStatements, dump.migrations)
  mkdirSync(dirname(outputPath), { recursive: true })
  writeFileSync(outputPath, content, 'utf8')
  trackIgnoredSchemaDump(outputPath)
  for (const path of pruned)
    unlinkSync(path)

  return {
    path: outputPath,
    dialect,
    format,
    sql: content,
    tableCount: dump.tableCount,
    migrationCount: dump.migrations.length,
    prunedMigrations: pruned.map(path => basename(path)),
  }
}

/**
 * Apply a schema dump file (`.sql` or `.ts`) cleanly to bootstrap a database.
 */
export async function loadSchemaDump(
  schemaPath?: string,
  options: LoadSchemaDumpOptions = {},
): Promise<LoadSchemaDumpResult> {
  const dialect = (options.dialect ?? getDatabaseDialect()) as 'sqlite' | 'postgres' | 'mysql'
  const resolvedPath = schemaPath ?? findSchemaDumpPath(dialect) ?? schemaDumpPath(dialect)

  if (!existsSync(resolvedPath))
    throw new Error(`[database] Schema dump file not found: ${resolvedPath}`)

  let statements: string[]

  if (isTypeScriptMigrationFile(resolvedPath)) {
    const ddlStatements = await compileTypeScriptMigrationSql(resolvedPath, dialect)
    let recorded: Array<{ migration: string, batch?: number }> = []

    try {
      const mod = await import(`${pathToFileURL(resolve(resolvedPath)).href}?schemaDump=${Date.now()}`) as {
        recordedMigrations?: ReadonlyArray<{ migration: string, batch?: number }>
      }
      if (Array.isArray(mod.recordedMigrations))
        recorded = mod.recordedMigrations.map(m => ({ migration: String(m.migration), batch: m.batch }))
    }
    catch {
      // No recordedMigrations export is still valid for pure schema files.
    }

    statements = [
      ...ddlStatements,
      ...buildMigrationInsertStatements(dialect, recorded),
    ]
  }
  else {
    const sqlContent = readFileSync(resolvedPath, 'utf8')
    statements = splitSqlStatements(sqlContent)
  }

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
