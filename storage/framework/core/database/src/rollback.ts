/**
 * Migration Rollback, Refresh, and Database Wipe.
 *
 * - `rollbackMigrations({ step?, batch?, pretend?, migrationsDir? })`:
 *   tracks/reads migration batches, executes `-- down` SQL sections (or safely
 *   drops tables created by `CREATE TABLE` statements in the migration when no
 *   explicit `-- down` section exists), removes rolled-back rows from the
 *   `migrations` table, and respects `assertDestructiveCommandAllowed('migrate:rollback')`.
 * - `refreshMigrations({ step?, seed?, migrationsDir?, seeder? })`:
 *   rolls back and re-runs migrations (and optionally seeds).
 * - `wipeDatabase({ dropViews?, dialect? })`:
 *   drops all user tables (and optionally views) on SQLite, Postgres, or MySQL,
 *   respecting `assertDestructiveCommandAllowed('db:wipe')`.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { assertSafeIdentifier, toDialectPlaceholders } from '@stacksjs/query-builder'
import { assertDestructiveCommandAllowed } from './destructive-commands'
import { acquireMigrationLock, type Dialect as LockDialect } from './migration-lock'
import { resolveMigrationDirectory } from './migration-path'
import { recordPretendedQuery } from './pretend'
import { normalizeSchemaDialect } from './schema'
import { compileTypeScriptMigrationSql, executeTypeScriptMigration, isMigrationFile, isTypeScriptMigrationFile } from './ts-migrations'
import { db, getDatabaseDialect } from './utils'

export interface RollbackOptions {
  step?: number
  batch?: number
  pretend?: boolean
  migrationsDir?: string
  dialect?: string
  /** Skip acquiring the distributed migration lock (e.g. when caller already holds it). */
  skipLock?: boolean
  /** Allow deleting ledger rows when the migration SQL file is missing on disk. Defaults to `false`. */
  allowMissingFiles?: boolean
  /**
   * Roll back migrations whose changes cannot be undone, such as an
   * `ADD COLUMN` with no `-- down` section. Their ledger rows are removed and
   * the changes stay in the schema. Defaults to `false`.
   */
  allowIrreversible?: boolean
}

/** A statement a rollback has no way to undo. */
export interface IrreversibleStatement {
  migration: string
  sql: string
  /** The table it changed, when the statement names one. */
  table?: string
}

export interface RollbackStatement {
  migration: string
  sql: string
}

export interface RollbackResult {
  rolledBack: string[]
  statements: RollbackStatement[]
  /** Changes left in place, either previewed or accepted with `allowIrreversible`. */
  irreversible: IrreversibleStatement[]
  batch?: number
  pretended: boolean
}

export interface RefreshOptions {
  step?: number
  seed?: boolean
  migrationsDir?: string
  seeder?: () => void | Promise<void>
}

export interface RefreshResult {
  rolledBack: string[]
  migrated: string[]
  seeded: boolean
}

export interface WipeOptions {
  dropViews?: boolean
  dialect?: string
}

export interface WipeResult {
  droppedTables: string[]
  droppedViews: string[]
}

export interface AppliedMigrationRecord {
  id: number
  migration: string
  batch: number
  executedAt?: string
}

function normalizeRows(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw)) return raw as Record<string, unknown>[]
  if (raw && typeof raw === 'object' && Array.isArray((raw as { rows?: unknown[] }).rows))
    return (raw as { rows: Record<string, unknown>[] }).rows

  return []
}

async function runQuery(sql: string, params: unknown[] = [], dialectOverride?: string): Promise<Record<string, unknown>[]> {
  const dialect = (dialectOverride ?? getDatabaseDialect()) as 'sqlite' | 'postgres' | 'mysql'
  const adapted = toDialectPlaceholders(sql, dialect)
  return normalizeRows(await db.unsafe(adapted, params).execute())
}

async function runExec(
  sql: string,
  params: unknown[] = [],
  dialectOverride?: string,
  executor?: { unsafe: (q: string, p?: unknown[]) => { execute: () => Promise<unknown> } },
): Promise<void> {
  const dialect = (dialectOverride ?? getDatabaseDialect()) as 'sqlite' | 'postgres' | 'mysql'
  const adapted = toDialectPlaceholders(sql, dialect)
  const target = executor ?? db
  await target.unsafe(adapted, params).execute()
}

const ROLLBACK_DOLLAR_TAG_RE = /\$(?:[A-Za-z_]\w*)?\$/y
const ROLLBACK_BEGIN_RE = /BEGIN\b/iy
const ROLLBACK_CASE_RE = /CASE\b/iy
const ROLLBACK_END_RE = /END\b/iy
const ROLLBACK_TRIGGER_RE = /\bCREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i

/**
 * Split a SQL script into executable statements, respecting string literals,
 * dollar-quoted Postgres blocks (`DO $$ ... END $$;`), quoted identifiers,
 * SQL comments, and `BEGIN ... END` trigger blocks in O(N) time.
 */
export function splitSqlStatements(sql: string, options?: { dialect?: string }): string[] {
  const statements: string[] = []
  let current = ''
  let inSingleQuote = false
  let singleQuoteAllowsBackslash = false
  let inDoubleQuote = false
  let inBacktick = false
  let inLineComment = false
  let inBlockComment = false
  let dollarTag: string | null = null
  let beginDepth = 0
  const isMysql = options?.dialect === 'mysql' || options?.dialect === 'vitess'

  const len = sql.length

  for (let i = 0; i < len; i++) {
    const ch = sql[i]!
    const next = i + 1 < len ? sql[i + 1] : ''

    if (dollarTag) {
      current += ch

      if (ch === '$' && sql.startsWith(dollarTag, i)) {
        current += sql.slice(i + 1, i + dollarTag.length)
        i += dollarTag.length - 1
        dollarTag = null
      }
      continue
    }

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false
        current += ch
      }
      continue
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i++
      }
      continue
    }

    if (inSingleQuote) {
      if (singleQuoteAllowsBackslash && ch === '\\' && i + 1 < len) {
        current += ch + next
        i++
        continue
      }

      current += ch

      if (ch === '\'' && next === '\'') {
        current += next
        i++
      }
      else if (ch === '\'') {
        inSingleQuote = false
        singleQuoteAllowsBackslash = false
      }
      continue
    }

    if (inDoubleQuote) {
      current += ch

      if (ch === '"' && next === '"') {
        current += next
        i++
      }
      else if (ch === '"') {
        inDoubleQuote = false
      }
      continue
    }

    if (inBacktick) {
      current += ch

      if (ch === '`' && next === '`') {
        current += next
        i++
      }
      else if (ch === '`') {
        inBacktick = false
      }
      continue
    }

    if (ch === '-' && next === '-') {
      inLineComment = true
      i++
      continue
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true
      i++
      continue
    }

    if (ch === '$') {
      ROLLBACK_DOLLAR_TAG_RE.lastIndex = i
      const dollar = ROLLBACK_DOLLAR_TAG_RE.exec(sql)

      if (dollar) {
        dollarTag = dollar[0]
        current += dollarTag
        i += dollarTag.length - 1
        continue
      }
    }

    if (ch === '\'') {
      inSingleQuote = true
      const prev = i > 0 ? sql[i - 1] : ''
      const beforePrev = i > 1 ? sql[i - 2] : ''
      const isPgEscapeString = (prev === 'E' || prev === 'e') && !/[\w$]/.test(beforePrev ?? '')
      singleQuoteAllowsBackslash = isMysql || isPgEscapeString
      current += ch
      continue
    }

    if (ch === '"') {
      inDoubleQuote = true
      current += ch
      continue
    }

    if (ch === '`') {
      inBacktick = true
      current += ch
      continue
    }

    // Track BEGIN ... END and nested CASE ... END blocks (e.g. CREATE TRIGGER ... BEGIN ...; END;)
    // using O(1) sticky regex matches instead of O(N) sql.slice(i) copies.
    if (
      (ch === 'B' || ch === 'b' || ch === 'C' || ch === 'c' || ch === 'E' || ch === 'e')
      && (i === 0 || !/[a-z0-9_]/i.test(sql[i - 1]!))
    ) {
      if (ch === 'B' || ch === 'b') {
        ROLLBACK_BEGIN_RE.lastIndex = i
        if (ROLLBACK_BEGIN_RE.test(sql) && ROLLBACK_TRIGGER_RE.test(current))
          beginDepth++
      }
      else if (beginDepth > 0 && (ch === 'C' || ch === 'c')) {
        ROLLBACK_CASE_RE.lastIndex = i
        if (ROLLBACK_CASE_RE.test(sql))
          beginDepth++
      }
      else if (beginDepth > 0 && (ch === 'E' || ch === 'e')) {
        ROLLBACK_END_RE.lastIndex = i
        if (ROLLBACK_END_RE.test(sql))
          beginDepth--
      }
    }

    if (ch === ';' && beginDepth === 0) {
      const trimmed = current.trim()
      if (trimmed.length > 0) statements.push(trimmed)
      current = ''
      continue
    }

    current += ch
  }

  const tail = current.trim()
  if (tail.length > 0) statements.push(tail)
  return statements
}

const DOWN_SECTION_MARKER = /^[ \t]*--[ \t]*(?:@?down|migrate:down)\b[^\n]*$/im

/**
 * Extract the UP SQL section of a migration file (everything before `-- down`).
 */
export function extractUpSql(sqlContent: string): string {
  const match = DOWN_SECTION_MARKER.exec(sqlContent)
  if (!match) return sqlContent

  return sqlContent.slice(0, match.index).trim()
}

/**
 * Extract table names created by `CREATE TABLE [IF NOT EXISTS] <table>` statements.
 */
export function extractCreatedTables(sqlContent: string): string[] {
  const upSql = extractUpSql(sqlContent)
  const stripped = upSql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
  const tables: string[] = []
  const pattern = /\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:[`"']?[\w]+[`"']?\.)?[`"']?([A-Za-z_][A-Za-z0-9_]*)[`"']?/gi
  let match: RegExpExecArray | null

  while ((match = pattern.exec(stripped)) !== null) {
    const tableName = match[1]

    if (tableName && !tables.includes(tableName)) {
      tables.push(tableName)
    }
  }

  return tables
}

/**
 * Extract down-migration SQL statements from a migration file.
 *
 * Uses an explicit `-- down` / `-- @down` / `-- migrate:down` section when
 * present; otherwise safely generates `DROP TABLE IF EXISTS <table>` for every
 * `CREATE TABLE` in reverse creation order.
 */
export function extractDownStatements(sqlContent: string, dialect: string = getDatabaseDialect()): string[] {
  const match = DOWN_SECTION_MARKER.exec(sqlContent)

  if (match) {
    const downSql = sqlContent.slice(match.index + match[0].length).trim()
    return splitSqlStatements(downSql, { dialect })
  }

  const createdTables = extractCreatedTables(sqlContent)
  if (createdTables.length === 0) return []

  const isMysql = dialect === 'mysql' || dialect === 'singlestore' || dialect === 'vitess'
  return [...createdTables]
    .reverse()
    .map((table) => {
      assertSafeIdentifier(table, { context: 'rollback drop table' })
      const quoted = isMysql ? `\`${table.replace(/`/g, '``')}\`` : `"${table.replace(/"/g, '""')}"`
      return `DROP TABLE IF EXISTS ${quoted}`
    })
}

const IDENT = '(?:[`"\']?\\w+[`"\']?\\.)?[`"\']?([A-Za-z_]\\w*)[`"\']?'
const CREATE_TABLE_RE = /^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\b/i
/** Statements that change no schema or data, so there is nothing to undo. */
const NEUTRAL_RE = /^(?:BEGIN|COMMIT|END|START\s+TRANSACTION|SAVEPOINT|RELEASE|PRAGMA|SET|SELECT|ANALYZE|VACUUM|REINDEX|COMMENT)\b/i
const SQLITE_SEQUENCE_RE = /^(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+["`]?sqlite_sequence\b/i
const CREATE_INDEX_RE = new RegExp(`^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?${IDENT}\\s+ON\\s+(?:ONLY\\s+)?${IDENT}`, 'i')
const DROP_INDEX_RE = new RegExp(`^DROP\\s+INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+EXISTS\\s+)?${IDENT}`, 'i')
const DROP_TABLE_RE = new RegExp(`^DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?${IDENT}`, 'i')
const RENAME_TABLE_RE = new RegExp(`\\bRENAME\\s+(?:TO|AS)\\s+${IDENT}\\s*$`, 'i')
const TABLE_TARGET_RES = [
  new RegExp(`^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?${IDENT}`, 'i'),
  new RegExp(`^(?:INSERT|REPLACE)\\s+(?:OR\\s+\\w+\\s+|IGNORE\\s+)?INTO\\s+${IDENT}`, 'i'),
  new RegExp(`^UPDATE\\s+(?:OR\\s+\\w+\\s+|ONLY\\s+)?${IDENT}`, 'i'),
  new RegExp(`^DELETE\\s+FROM\\s+${IDENT}`, 'i'),
  new RegExp(`^CREATE\\s+(?:TEMP(?:ORARY)?\\s+)?TRIGGER\\b[\\s\\S]*?\\bON\\s+${IDENT}`, 'i'),
  DROP_TABLE_RE,
]

/** The tables a down script drops. */
function extractDroppedTables(statements: readonly string[]): string[] {
  return statements.flatMap(sql => DROP_TABLE_RE.exec(sql)?.[1] ?? [])
}

/**
 * What undoing one migration takes, given every table the whole rollback
 * drops. Dropping a table undoes whatever was done to it, so only changes to
 * a table that survives matter: an index on it is dropped, and anything else
 * is reported as irreversible rather than passed over.
 */
function planMigrationDown(sqlContent: string, dialect: string, droppedTables: ReadonlySet<string>): { statements: string[], irreversible: Array<Omit<IrreversibleStatement, 'migration'>> } {
  const tableDrops = extractDownStatements(sqlContent, dialect)
  if (DOWN_SECTION_MARKER.test(sqlContent))
    return { statements: tableDrops, irreversible: [] }

  const isMysql = dialect === 'mysql' || dialect === 'singlestore' || dialect === 'vitess'
  const quote = (name: string): string => isMysql ? `\`${name}\`` : `"${name}"`
  const upStatements = splitSqlStatements(sqlContent, { dialect })
  const createdIndexes = new Set(upStatements.flatMap(sql => CREATE_INDEX_RE.exec(sql)?.[1] ?? []))
  const indexDrops: string[] = []
  const irreversible: Array<Omit<IrreversibleStatement, 'migration'>> = []

  for (const sql of upStatements) {
    if (CREATE_TABLE_RE.test(sql) || NEUTRAL_RE.test(sql))
      continue

    const index = CREATE_INDEX_RE.exec(sql)

    if (index) {
      const [, name, table] = index
      if (!droppedTables.has(table!))
        indexDrops.unshift(isMysql ? `DROP INDEX ${quote(name!)} ON ${quote(table!)}` : `DROP INDEX IF EXISTS ${quote(name!)}`)
      continue
    }

    // `DROP INDEX x` ahead of `CREATE INDEX x` only makes the file repeatable.
    const droppedIndex = DROP_INDEX_RE.exec(sql)?.[1]
    if (droppedIndex && createdIndexes.has(droppedIndex))
      continue

    // SQLite's autoincrement counters, carried over by a table rebuild.
    if (SQLITE_SEQUENCE_RE.test(sql))
      continue

    let table: string | undefined

    for (const pattern of TABLE_TARGET_RES) {
      table = pattern.exec(sql)?.[1]
      if (table)
        break
    }

    const renamedTo = /^ALTER\s+TABLE\b/i.test(sql) ? RENAME_TABLE_RE.exec(sql)?.[1] : undefined
    if (table && droppedTables.has(table) && (!renamedTo || droppedTables.has(renamedTo)))
      continue

    irreversible.push({ sql, ...(table ? { table } : {}) })
  }

  return { statements: [...indexDrops, ...tableDrops], irreversible }
}

interface MigrationsTableShape {
  exists: boolean
  hasId: boolean
  nameColumn: 'migration' | 'name'
  hasBatch: boolean
  hasExecutedAt: boolean
}

async function inspectMigrationsTable(dialectOverride?: string): Promise<MigrationsTableShape> {
  const dialect = dialectOverride ?? getDatabaseDialect()
  let rows: Record<string, unknown>[]

  if (dialect === 'postgres') {
    rows = await runQuery(
      `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'migrations'`,
      [],
      dialect,
    )
  }
  else if (dialect === 'mysql' || dialect === 'singlestore' || dialect === 'vitess') {
    rows = await runQuery(
      `SELECT COLUMN_NAME AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'migrations'`,
      [],
      dialect,
    )
  }
  else {
    rows = await runQuery('PRAGMA table_info(migrations)', [], dialect)
  }

  const colNames = new Set(
    rows
      .map(row => String(row.name ?? row.column_name ?? row.COLUMN_NAME ?? '').toLowerCase())
      .filter(Boolean),
  )

  return {
    exists: colNames.size > 0,
    hasId: colNames.has('id'),
    nameColumn: colNames.has('migration') ? 'migration' : colNames.has('name') ? 'name' : 'migration',
    hasBatch: colNames.has('batch'),
    hasExecutedAt: colNames.has('executed_at'),
  }
}

/**
 * Ensure the `migrations` table exists and carries a `batch` column for
 * batch-level rollbacks.
 *
 * Supports both the standard Stacks `(id, migration, batch, executed_at)` schema
 * and legacy / `bun-query-builder` `(name TEXT PRIMARY KEY)` tables without
 * clobbering legacy tables during read-only / no-op migration checks.
 */
export async function ensureMigrationBatchColumn(options: { forceAddBatch?: boolean, dialect?: string } = {}): Promise<void> {
  const dialect = options.dialect ?? getDatabaseDialect()
  const shape = await inspectMigrationsTable(dialect)

  if (!shape.exists) {
    if (dialect === 'postgres') {
      await runExec(`CREATE TABLE IF NOT EXISTS migrations (
        id SERIAL PRIMARY KEY,
        migration TEXT NOT NULL UNIQUE,
        batch INTEGER NOT NULL DEFAULT 1,
        executed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )`, [], dialect)
    }
    else if (dialect === 'mysql' || dialect === 'singlestore' || dialect === 'vitess') {
      await runExec(`CREATE TABLE IF NOT EXISTS migrations (
        id INT AUTO_INCREMENT PRIMARY KEY,
        migration VARCHAR(255) NOT NULL UNIQUE,
        batch INT NOT NULL DEFAULT 1,
        executed_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`, [], dialect)
    }
    else {
      await runExec(`CREATE TABLE IF NOT EXISTS migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        migration TEXT NOT NULL UNIQUE,
        batch INTEGER NOT NULL DEFAULT 1,
        executed_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`, [], dialect)
    }

    return
  }

  if (shape.hasBatch)
    return

  // Leave legacy `(name TEXT PRIMARY KEY)` tables untouched until a new batch
  // is actually recorded, so no-op runs preserve pre-existing ledger schemas.
  if (shape.nameColumn !== 'migration' && !options.forceAddBatch)
    return

  if (dialect === 'postgres') {
    try {
      await runExec('ALTER TABLE migrations ADD COLUMN IF NOT EXISTS batch INTEGER NOT NULL DEFAULT 1', [], dialect)
    }
    catch {
      // Column already exists
    }
  }
  else if (dialect === 'mysql' || dialect === 'singlestore' || dialect === 'vitess') {
    await runExec('ALTER TABLE migrations ADD COLUMN batch INT NOT NULL DEFAULT 1', [], dialect)
  }
  else {
    await runExec('ALTER TABLE migrations ADD COLUMN batch INTEGER NOT NULL DEFAULT 1', [], dialect)
  }
}

/**
 * Return the highest recorded migration batch number (0 if none).
 */
export async function getLastMigrationBatch(): Promise<number> {
  await ensureMigrationBatchColumn()
  const shape = await inspectMigrationsTable()
  if (!shape.exists)
    return 0

  if (!shape.hasBatch) {
    const rows = await runQuery('SELECT COUNT(*) AS cnt FROM migrations')
    return Number(rows[0]?.cnt ?? 0) > 0 ? 1 : 0
  }

  const rows = await runQuery('SELECT MAX(batch) AS max_batch FROM migrations')
  return Number(rows[0]?.max_batch ?? 0)
}

/**
 * Return applied migrations ordered by `batch DESC, id DESC`.
 */
export async function getAppliedMigrations(dialectOverride?: string): Promise<AppliedMigrationRecord[]> {
  const dialect = dialectOverride ?? getDatabaseDialect()
  await ensureMigrationBatchColumn({ dialect })
  const shape = await inspectMigrationsTable(dialect)
  if (!shape.exists)
    return []

  const isSqlite = dialect === 'sqlite'
  const idExpr = shape.hasId ? 'id' : (isSqlite ? 'rowid AS id' : '0 AS id')
  const nameCol = shape.nameColumn
  const batchExpr = shape.hasBatch ? 'batch' : '1 AS batch'
  const executedAtExpr = shape.hasExecutedAt ? 'executed_at' : 'NULL AS executed_at'
  const secondaryOrder = shape.hasId ? 'id DESC' : (isSqlite ? 'rowid DESC' : `${nameCol} DESC`)
  const orderBy = shape.hasBatch ? `batch DESC, ${secondaryOrder}` : secondaryOrder

  const rows = await runQuery(`SELECT ${idExpr}, ${nameCol} AS migration, ${batchExpr}, ${executedAtExpr} FROM migrations ORDER BY ${orderBy}`, [], dialect)
  return rows.map(row => ({
    id: Number(row.id ?? 0),
    migration: String(row.migration ?? ''),
    batch: Number(row.batch ?? 1),
    executedAt: row.executed_at != null ? String(row.executed_at) : undefined,
  }))
}

/**
 * Record one or more migration filenames in `migrations` under the next (or
 * specified) batch number.
 */
export async function recordMigrationBatch(migrations: string[], batch?: number): Promise<number> {
  if (migrations.length === 0)
    return batch ?? (await getLastMigrationBatch())

  await ensureMigrationBatchColumn({ forceAddBatch: true })
  const shape = await inspectMigrationsTable()
  const nameCol = shape.nameColumn
  const targetBatch = batch ?? ((await getLastMigrationBatch()) + 1)
  const dialect = getDatabaseDialect()

  // Update the row when it exists, insert it when it does not. Not an upsert:
  // ON CONFLICT / ON DUPLICATE KEY need a unique constraint on the name, and a
  // `migrations` table created by an older release has none. On PostgreSQL the
  // upsert then failed outright ("no unique or exclusion constraint matching
  // the ON CONFLICT specification") and the deploy stopped after the
  // migrations had already run; on MySQL it silently inserted a duplicate.
  for (const migration of migrations) {
    const existing = await runQuery(
      `SELECT COUNT(*) AS n FROM migrations WHERE ${nameCol} = ?`,
      [migration],
      dialect,
    )
    if (Number(existing[0]?.n ?? 0) > 0)
      await runExec(`UPDATE migrations SET batch = ? WHERE ${nameCol} = ?`, [targetBatch, migration], dialect)
    else
      await runExec(`INSERT INTO migrations (${nameCol}, batch) VALUES (?, ?)`, [migration, targetBatch], dialect)
  }

  return targetBatch
}

export function findMigrationFilePath(dir: string, migrationName: string): string | null {
  if (!migrationName || migrationName.includes('\0')) return null

  const root = resolve(dir)
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`

  const tryCandidate = (name: string): string | null => {
    const candidate = resolve(root, name)
    if (!candidate.startsWith(rootPrefix))
      return null

    return existsSync(candidate) ? candidate : null
  }

  const direct = tryCandidate(migrationName)
  if (direct) return direct

  if (!migrationName.endsWith('.sql') && !migrationName.endsWith('.ts')) {
    const withSql = tryCandidate(`${migrationName}.sql`)
    if (withSql) return withSql

    const withTs = tryCandidate(`${migrationName}.ts`)
    if (withTs) return withTs
  }

  return null
}

/**
 * Roll back applied migrations by latest batch, explicit `batch`, or `step` count.
 */
export async function rollbackMigrations(options: RollbackOptions = {}): Promise<RollbackResult> {
  assertDestructiveCommandAllowed('migrate:rollback')

  const dialect = options.dialect ?? getDatabaseDialect()
  const pretendMode = Boolean(options.pretend)
  const lockDialect: LockDialect | null = (dialect === 'sqlite' || dialect === 'postgres' || dialect === 'mysql' || dialect === 'vitess')
    ? dialect
    : null
  const lock = !pretendMode && !options.skipLock && lockDialect
    ? await acquireMigrationLock(
        lockDialect,
        lockDialect === 'sqlite' ? null : (db as unknown as { unsafe: (sql: string) => Promise<unknown> }),
      )
    : null

  try {
    await ensureMigrationBatchColumn({ dialect })
    const applied = await getAppliedMigrations(dialect)
    if (applied.length === 0) {
      return { rolledBack: [], statements: [], irreversible: [], pretended: pretendMode }
    }

    let targets: AppliedMigrationRecord[]
    let targetBatch: number | undefined

    if (options.step !== undefined) {
      const count = Math.max(0, Math.floor(options.step))
      targets = applied.slice(0, count)
    }
    else if (options.batch !== undefined) {
      targetBatch = Math.floor(options.batch)
      targets = applied.filter(row => row.batch === targetBatch)
    }
    else {
      targetBatch = applied[0]!.batch
      targets = applied.filter(row => row.batch === targetBatch)
    }

    const migrationsDir = options.migrationsDir ?? resolveMigrationDirectory(dialect)
    const rolledBack: string[] = []
    const statements: RollbackStatement[] = []

    const shape = await inspectMigrationsTable(dialect)
    const nameCol = shape.nameColumn
    assertSafeIdentifier(nameCol, { context: 'rollback migrations column' })

    // Read every file and plan the whole rollback before changing anything, so
    // a migration that cannot be undone stops it with nothing half reverted.
    const sources = new Map<string, string>()
    const droppedTables = new Set<string>()

    for (const record of targets) {
      const filePath = migrationsDir ? findMigrationFilePath(migrationsDir, record.migration) : null

      if (!filePath || !existsSync(filePath)) {
        if (!options.allowMissingFiles) {
          throw new Error(
            `[rollback] Migration file for '${record.migration}' was not found in '${migrationsDir ?? ''}'. `
            + 'Refusing to delete ledger record without executing down migration (pass allowMissingFiles: true to override).',
          )
        }
      }

      if (!filePath || !existsSync(filePath))
        continue

      const sqlSource = isTypeScriptMigrationFile(filePath)
        ? (await compileTypeScriptMigrationSql(filePath, normalizeSchemaDialect(dialect))).join(';\n')
        : readFileSync(filePath, 'utf8')
      sources.set(record.migration, sqlSource)
      for (const table of extractDroppedTables(extractDownStatements(sqlSource, dialect)))
        droppedTables.add(table)
    }

    const plans = new Map<string, string[]>()
    const irreversible: IrreversibleStatement[] = []

    for (const [migration, sqlSource] of sources) {
      const plan = planMigrationDown(sqlSource, dialect, droppedTables)
      plans.set(migration, plan.statements)
      irreversible.push(...plan.irreversible.map(statement => ({ migration, ...statement })))
    }

    if (irreversible.length > 0 && !pretendMode && !options.allowIrreversible) {
      const files = [...new Set(irreversible.map(statement => statement.migration))]
      const example = irreversible[0]!.sql.replace(/\s+/g, ' ')
      throw new Error(
        `[rollback] ${files.length === 1 ? 'This migration changes' : 'These migrations change'} the schema or data in a way that cannot be undone automatically: ${files.join(', ')} `
        + `(for example \`${example.length > 120 ? `${example.slice(0, 120)}...` : example}\`). Nothing was rolled back. `
        + 'Add a `-- down` section that reverses it, or pass allowIrreversible: true (--allow-irreversible) to remove the ledger rows and leave the changes in place.',
      )
    }

    for (const record of targets) {
      const downStatements = plans.get(record.migration) ?? []

      for (const stmt of downStatements) {
        statements.push({ migration: record.migration, sql: stmt })
      }

      if (pretendMode) {
        for (const stmt of downStatements) {
          recordPretendedQuery(stmt, [])
        }
      }
      else {
        const executeMigrationRollback = async (executor?: { unsafe: (q: string, p?: unknown[]) => { execute: () => Promise<unknown> } }): Promise<void> => {
          for (const stmt of downStatements) {
            await runExec(stmt, [], dialect, executor)
          }

          await runExec(`DELETE FROM migrations WHERE ${nameCol} = ?`, [record.migration], dialect, executor)
        }

        if (typeof db.transaction === 'function') {
          await db.transaction(async (tx: unknown) => {
            const txExec = tx && typeof (tx as { unsafe?: unknown }).unsafe === 'function'
              ? (tx as { unsafe: (q: string, p?: unknown[]) => { execute: () => Promise<unknown> } })
              : undefined
            await executeMigrationRollback(txExec)
          })
        }
        else {
          await executeMigrationRollback()
        }
      }

      rolledBack.push(record.migration)
    }

    return {
      rolledBack,
      statements,
      irreversible,
      batch: targetBatch,
      pretended: pretendMode,
    }
  }
  finally {
    await lock?.release()
  }
}

/**
 * Roll back migrations and re-run them cleanly (and optionally run seeders).
 */
export async function refreshMigrations(options: RefreshOptions = {}): Promise<RefreshResult> {
  assertDestructiveCommandAllowed('migrate:refresh')

  await ensureMigrationBatchColumn()
  const applied = await getAppliedMigrations()
  const stepCount = options.step !== undefined ? Math.max(0, Math.floor(options.step)) : applied.length

  // The same files run again below, so nothing is left recorded as undone when
  // it was not; a change that cannot be repeated fails there, by name.
  const rollbackResult = stepCount > 0
    ? await rollbackMigrations({ step: stepCount, migrationsDir: options.migrationsDir, allowIrreversible: true })
    : { rolledBack: [], statements: [], irreversible: [], pretended: false }

  const migrated: string[] = []

  if (options.migrationsDir && existsSync(options.migrationsDir)) {
    const files = readdirSync(options.migrationsDir)
      .filter(f => isMigrationFile(f))
      .sort()
    const stillApplied = new Set((await getAppliedMigrations()).map(m => m.migration))
    const nextBatch = (await getLastMigrationBatch()) + 1

    for (const file of files) {
      if (stillApplied.has(file)) continue

      const fullPath = join(options.migrationsDir, file)

      if (isTypeScriptMigrationFile(file)) {
        await executeTypeScriptMigration(fullPath, {
          recordInLedger: true,
          migrationName: file,
          batch: nextBatch,
        })
      }
      else {
        const content = readFileSync(fullPath, 'utf8')
        const upStatements = splitSqlStatements(extractUpSql(content))

        for (const stmt of upStatements) {
          await runExec(stmt)
        }

        await recordMigrationBatch([file], nextBatch)
      }

      migrated.push(file)
    }
  }
  else {
    const { runDatabaseMigration } = await import('./migrations')
    const result = await runDatabaseMigration()
    if (result.isErr) throw result.error

    const nowApplied = await getAppliedMigrations()
    migrated.push(...nowApplied.map(m => m.migration))
  }

  let seeded = false

  if (options.seed) {
    if (typeof options.seeder === 'function') {
      await options.seeder()
    }
    else {
      const { seed } = await import('./seeder')
      await seed()
    }

    seeded = true
  }

  return {
    rolledBack: rollbackResult.rolledBack,
    migrated,
    seeded,
  }
}

/**
 * Drop all user tables (and optionally views) in the active database.
 * Respects `assertDestructiveCommandAllowed('db:wipe')`.
 */
export async function wipeDatabase(options: WipeOptions = {}): Promise<WipeResult> {
  assertDestructiveCommandAllowed('db:wipe')

  const dialect = options.dialect ?? getDatabaseDialect()
  const dropViews = options.dropViews ?? true
  const droppedViews: string[] = []
  const droppedTables: string[] = []

  if (dialect === 'postgres') {
    if (dropViews) {
      const views = await runQuery(`SELECT table_name FROM information_schema.views WHERE table_schema = current_schema()`, [], dialect)

      for (const row of views) {
        const name = String(row.table_name ?? '')
        if (!name) continue

        assertSafeIdentifier(name, { context: 'wipe view' })
        await runExec(`DROP VIEW IF EXISTS "${name}" CASCADE`, [], dialect)
        droppedViews.push(name)
      }
    }

    const tables = await runQuery(`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`, [], dialect)

    for (const row of tables) {
      const name = String(row.table_name ?? '')
      if (!name) continue

      assertSafeIdentifier(name, { context: 'wipe table' })
      await runExec(`DROP TABLE IF EXISTS "${name}" CASCADE`, [], dialect)
      droppedTables.push(name)
    }

    return { droppedTables, droppedViews }
  }

  if (dialect === 'mysql' || dialect === 'singlestore' || dialect === 'vitess') {
    const execMysqlOnSingleConn = async (fn: (exec: (q: string) => Promise<Record<string, unknown>[]>) => Promise<void>): Promise<void> => {
      const maybeTx = (db as unknown as { transaction?: (cb: (tx: { unsafe: (q: string) => { execute: () => Promise<unknown> } }) => Promise<void>) => Promise<void> }).transaction

      if (typeof maybeTx === 'function') {
        await maybeTx.call(db, async (tx) => {
          await fn(async q => normalizeRows(await tx.unsafe(q).execute()))
        })
        return
      }

      await fn(async q => await runQuery(q, [], dialect))
    }

    await execMysqlOnSingleConn(async (exec) => {
      await exec('SET FOREIGN_KEY_CHECKS = 0')

      try {
        if (dropViews) {
          const views = await exec(`SELECT table_name FROM information_schema.views WHERE table_schema = DATABASE()`)

          for (const row of views) {
            const name = String(row.table_name ?? row.TABLE_NAME ?? '')
            if (!name) continue

            assertSafeIdentifier(name, { context: 'wipe view' })
            await exec(`DROP VIEW IF EXISTS \`${name}\``)
            droppedViews.push(name)
          }
        }

        const tables = await exec(`SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'`)

        for (const row of tables) {
          const name = String(row.table_name ?? row.TABLE_NAME ?? '')
          if (!name) continue

          assertSafeIdentifier(name, { context: 'wipe table' })
          await exec(`DROP TABLE IF EXISTS \`${name}\``)
          droppedTables.push(name)
        }
      }
      finally {
        await exec('SET FOREIGN_KEY_CHECKS = 1')
      }
    })
    return { droppedTables, droppedViews }
  }

  // SQLite
  await runExec('PRAGMA foreign_keys = OFF')

  try {
    if (dropViews) {
      const views = await runQuery(`SELECT name FROM sqlite_master WHERE type = 'view' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`)

      for (const row of views) {
        const name = String(row.name ?? '')
        if (!name) continue

        assertSafeIdentifier(name, { context: 'wipe view' })
        await runExec(`DROP VIEW IF EXISTS "${name}"`)
        droppedViews.push(name)
      }
    }

    const tables = await runQuery(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`)

    for (const row of tables) {
      const name = String(row.name ?? '')
      if (!name) continue

      assertSafeIdentifier(name, { context: 'wipe table' })
      await runExec(`DROP TABLE IF EXISTS "${name}"`)
      droppedTables.push(name)
    }
  }
  finally {
    await runExec('PRAGMA foreign_keys = ON')
  }

  return { droppedTables, droppedViews }
}
