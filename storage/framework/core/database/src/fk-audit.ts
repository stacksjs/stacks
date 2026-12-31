import type { Model } from '@stacksjs/types'
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { plural, snakeCase } from '@stacksjs/strings'
import { path } from '@stacksjs/path'
import { globSync } from '@stacksjs/storage/glob'
import { dialectCapabilities, isKnownDialect, resolvedDatabaseDriver, toSqlIntrospectionDialect } from './dialect'

/**
 * Glob, but resilient to "directory doesn't exist yet" (the userland
 * `app/Models/` directory in particular often doesn't exist when the
 * audit runs in framework tests or scaffolded apps that haven't
 * created any models yet). Avoids the Bun Glob ENOENT.
 */
/**
 * Lowercased table names belonging to disabled optional feature bundles.
 *
 * Used by audits and model seeders so a `--minimal` app (or any app with
 * optional bundles disabled) does not inspect or attempt to seed framework
 * default models for features it has not installed.
 */
export async function disabledFeatureTableSet(): Promise<Set<string>> {
  const disabled = new Set<string>()

  try {
    const { FEATURE_NAMES, FEATURE_TABLES } = await import('@stacksjs/features')
    const { feature, overridesReady } = await import('@stacksjs/config')
    await overridesReady.catch(() => {})

    for (const name of FEATURE_NAMES) {
      if (feature(name))
        continue

      for (const table of FEATURE_TABLES[name])
        disabled.add(table.toLowerCase())
    }
  }
  catch {
    // Best-effort: if config or features are unavailable in an isolated test,
    // fall back to including every declared default model.
  }

  return disabled
}

export function safeGlob(pattern: string): string[] {
  // Pull off the prefix up to the first glob metachar; if that root
  // dir doesn't exist, skip the glob entirely.
  const metaIdx = pattern.search(/[*?[]/)
  const root = metaIdx === -1 ? dirname(pattern) : dirname(pattern.slice(0, metaIdx))
  if (!existsSync(root)) return []

  try {
    return globSync(pattern, { absolute: true })
  }
  catch {
    return []
  }
}

// stacksjs/stacks#1916 — Foreign-key audit. Compares each model's
// declared `belongsTo` relationships against the FKs that actually
// exist in the live database. Drives `buddy doctor`'s FK integrity
// check, surfaces the "you flipped DB_CONNECTION but the FKs didn't
// follow" failure mode that motivated #1915 and #1916.
//
// Two halves:
//
//   1. Declared FKs: walk model files, look at `belongsTo`, compute
//      the implied FK shape `{ fromTable, fromColumn, toTable,
//      toColumn }`. Convention is `<related>_id` → `<related>.id`, and —
//      exactly as in the migration generator — it applies only to models
//      that declare no `belongsTo` at all. Once a model documents its
//      relations, that list is the whole answer.
//
//   2. Live FKs: query the live database. SQLite via
//      `PRAGMA foreign_key_list("…")`, MySQL/Postgres via
//      `information_schema.key_column_usage`.

export interface DeclaredFK {
  fromTable: string
  fromColumn: string
  toTable: string
  toColumn: string
  model: string
}

export interface LiveFK {
  fromTable: string
  fromColumn: string
  toTable: string
  toColumn: string
}

export interface FkAuditResult {
  declared: DeclaredFK[]
  live: LiveFK[]
  /**
   * Declared FKs whose table EXISTS in the live database but which carry no
   * matching constraint. These are the real finding: the table is there, rows
   * are going into it, and nothing is enforcing the reference.
   */
  missing: DeclaredFK[]
  /**
   * Declared FKs whose table is not in the live database at all.
   *
   * A constraint on a table that was never created is not an unenforced
   * reference, it is an absent table, and reporting it as the former sends the
   * reader looking for a broken migration that is working correctly. The
   * common cause is a feature the app has not installed: `buddy migrate` gates
   * those migrations out on purpose and then this audit warned about the four
   * foreign keys belonging to the tables it had just decided to skip, on every
   * single run. A warning that cries wolf every time is a warning nobody reads
   * the day it is right.
   *
   * A table that SHOULD exist and does not is drift, and schema-drift.ts is
   * what reports that.
   */
  absentTable: DeclaredFK[]
}

function modelTable(model: Model): string {
  return (model.table as string) || plural(snakeCase((model.name as string) || ''))
}

function modelNameForColumn(column: string): string {
  return column
    .replace(/_id$/, '')
    .split('_')
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

/** Build the same FK shapes as bun-query-builder's model migration plan. */
export function getDeclaredFKsFromModels(models: Model[]): DeclaredFK[] {
  const meta = new Map(models.map(model => [String(model.name ?? ''), {
    primaryKey: String(model.primaryKey ?? 'id'),
    table: modelTable(model),
  }]))
  const declared: DeclaredFK[] = []
  const seen = new Set<string>()

  const push = (fk: DeclaredFK): void => {
    const key = `${fk.fromTable}.${fk.fromColumn}→${fk.toTable}.${fk.toColumn}`.toLowerCase()
    if (seen.has(key)) return

    seen.add(key)
    declared.push(fk)
  }

  for (const model of models) {
    const fromTable = modelTable(model)
    const modelName = String(model.name ?? '')
    const attributes = (model.attributes ?? {}) as Record<string, { foreignKey?: boolean | { table: string, column?: string } }>

    const belongsTo = (model as { belongsTo?: unknown }).belongsTo
    const relations = Array.isArray(belongsTo)
      ? belongsTo
      : (belongsTo && typeof belongsTo === 'object'
          ? Object.keys(belongsTo).map(name => ({ model: name }))
          : [])

    // A model that documents its `belongsTo` has already answered the
    // question, so a `_id` column outside that list is a column that happens
    // to end in `_id` — not a foreign key.
    //
    // This mirrors the migration generator exactly (bun-query-builder's
    // `migrations.ts`, `declaredFkTargets` / `declaresBelongsTo`). Auditing by
    // convention regardless meant reporting foreign keys the generator was
    // never going to emit, and then recommending `migrate:fresh` — a
    // destructive command — to reconcile a difference that was never a defect.
    // The two halves have to agree about what "declared" means or the audit is
    // just noise.
    const declaresBelongsTo = relations.length > 0

    // One half of a polymorphic pair: `categorizable_id` beside
    // `categorizable_type` points at whichever table the row's type names, so
    // no single-table constraint can be right. The generator never emits one
    // for such a column, declared or inferred (bun-query-builder's
    // `polymorphicColumns`), and the audit has to agree. It did not, so
    // `Categorizable.categorizableId` read as a self-reference to
    // `categorizables.id` and every migrate - a fresh one included - reported
    // it missing and recommended `migrate:fresh`, which wipes the database.
    const columns = new Set(Object.keys(attributes).map(name => snakeCase(name)))
    const polymorphic = (column: string): boolean => columns.has(`${column.slice(0, -'_id'.length)}_type`)

    for (const [attributeName, attribute] of Object.entries(attributes)) {
      const fromColumn = snakeCase(attributeName)
      if (!fromColumn.endsWith('_id') || attribute.foreignKey === false || polymorphic(fromColumn))
        continue

      // An explicit `foreignKey` on the attribute is authoritative either way.
      if (attribute.foreignKey && typeof attribute.foreignKey === 'object') {
        push({
          fromTable,
          fromColumn,
          toTable: attribute.foreignKey.table,
          toColumn: attribute.foreignKey.column ?? 'id',
          model: modelName,
        })
        continue
      }

      const declaredTarget = relations.some((entry) => {
        const relatedName = typeof entry === 'string' ? entry : String((entry as { model?: string }).model ?? '')
        const relatedColumn = typeof entry === 'object' && (entry as { foreignKey?: string }).foreignKey
          ? String((entry as { foreignKey: string }).foreignKey)
          : `${snakeCase(relatedName)}_id`
        return relatedColumn === fromColumn
      })

      if (declaresBelongsTo && !declaredTarget)
        continue

      const related = meta.get(modelNameForColumn(fromColumn))

      if (related) {
        push({ fromTable, fromColumn, toTable: related.table, toColumn: related.primaryKey, model: modelName })
      }
    }

    for (const entry of relations) {
      const relatedName = typeof entry === 'string' ? entry : String((entry as { model?: string }).model ?? '')
      if (!relatedName) continue

      const fromColumn = typeof entry === 'object' && (entry as { foreignKey?: string }).foreignKey
        ? String((entry as { foreignKey: string }).foreignKey)
        : `${snakeCase(relatedName)}_id`
      // An explicit attribute is already authoritative above, just as it is
      // in the migration planner.
      if (Object.keys(attributes).some(attribute => snakeCase(attribute) === fromColumn) || polymorphic(fromColumn))
        continue

      const related = meta.get(relatedName)
      if (related)
        push({ fromTable, fromColumn, toTable: related.table, toColumn: related.primaryKey, model: modelName })
    }
  }

  return declared
}

/**
 * Walk every model file (user + framework defaults) and return the
 * full list of declared `belongsTo` foreign keys.
 *
 * Convention: `Comment` with `belongsTo: ['Post']` implies the FK
 * `comments.post_id → posts.id`. Same shape the migration generator
 * uses, so we keep it consistent here. Other relationship types
 * (`hasOne`, `hasMany`, `belongsToMany` through tables) imply FKs in
 * the *other* direction or in pivot tables — we only check
 * `belongsTo` here for the simplest, highest-signal audit.
 */
export async function getDeclaredFKs(): Promise<DeclaredFK[]> {
  const userModelFiles = safeGlob(path.userModelsPath('*.ts'))
  // Match migration generation: an app model set is authoritative. Framework
  // defaults are the fallback for a scaffold with no app/Models yet, not an
  // additional schema silently audited alongside the app.
  const usingDefaults = userModelFiles.length === 0
  const modelFiles = usingDefaults
    ? safeGlob(path.defaultsPath('app/Models/**/*.ts'))
    : userModelFiles
  const disabledTables = usingDefaults ? await disabledFeatureTableSet() : new Set<string>()

  const models: Model[] = []

  for (const modelFile of modelFiles) {
    let model: Model

    try {
      model = (await import(modelFile)).default as Model
    }
    catch {
      // A model file with a syntax error or missing dep shouldn't
      // crash the whole audit — skip and move on. Other doctor
      // checks (typecheck, lint) will catch the underlying issue.
      continue
    }

    if (!model || typeof model !== 'object') continue

    if (usingDefaults) {
      const table = ((model.table as string) || plural(snakeCase((model.name as string) || ''))).toLowerCase()
      if (disabledTables.has(table))
        continue
    }

    models.push(model)
  }

  return getDeclaredFKsFromModels(models)
}

/**
 * Query the live database for every foreign key constraint, returning
 * a normalised shape. Dialect-aware: PRAGMA on SQLite,
 * information_schema on MySQL / PostgreSQL.
 */
export async function getLiveFKs(): Promise<LiveFK[]> {
  const { db } = await import('./utils')
  const dialect = currentDialect()

  if (dialect === 'sqlite')
    return getSqliteLiveFKs(db)
  if (dialect === 'mysql')
    return getMysqlLiveFKs(db)
  if (dialect === 'postgres')
    return getPostgresLiveFKs(db)

  return []
}

/**
 * The tables that exist in the live database, lowercased.
 *
 * Used to tell "this table has no such constraint" apart from "there is no
 * such table", which are different findings with different fixes.
 */
export async function getLiveTables(): Promise<Set<string>> {
  const { db } = await import('./utils')
  const dialect = currentDialect()

  const query = dialect === 'sqlite'
    ? `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`
    : dialect === 'mysql'
      ? `SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()`
      : dialect === 'postgres'
        ? `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()`
        : ''

  if (!query)
    return new Set()

  try {
    const rows = await db.unsafe(query)
    return new Set(
      (Array.isArray(rows) ? rows : [])
        .map(row => (row as { name?: string }).name)
        .filter((name): name is string => Boolean(name))
        .map(name => name.toLowerCase()),
    )
  }
  catch {
    // An unreadable catalog must not turn every declared FK into a finding.
    // An empty set would classify all of them as absent-table; undefined
    // behaviour here is better expressed as "we could not check", which the
    // caller gets by seeing both lists empty.
    return new Set()
  }
}

/**
 * Diff declared FKs against live FKs. Returns the declared FKs that
 * have no matching row in the live database — these are the silent
 * "FK should be enforcing referential integrity but isn't" cases that
 * motivated this audit.
 *
 * Match key is `fromTable.fromColumn → toTable.toColumn` (case-
 * insensitive). Extra live FKs (present in DB but not in any model)
 * are not reported — those usually come from manual migrations or
 * external tooling, both legitimate.
 */
export async function auditForeignKeys(): Promise<FkAuditResult> {
  const declared = await getDeclaredFKs()
  const live = await getLiveFKs()
  const liveKeys = new Set(
    live.map(fk => `${fk.fromTable.toLowerCase()}.${fk.fromColumn.toLowerCase()}→${fk.toTable.toLowerCase()}.${fk.toColumn.toLowerCase()}`),
  )

  const liveTables = await getLiveTables()

  return { declared, live, ...classifyDeclaredFKs(declared, liveKeys, liveTables) }
}

/**
 * Split declared FKs into the ones a live table is missing and the ones whose
 * table is not there at all. Pure, and exported, so the rule can be tested
 * against inputs instead of against a database.
 *
 * `liveTables` empty means the catalog could not be read. Treating that as
 * "no tables exist" would file every declared FK as absent-table and hide
 * every real finding, so nothing is classified absent in that case.
 */
export function classifyDeclaredFKs(
  declared: DeclaredFK[],
  liveKeys: Set<string>,
  liveTables: Set<string>,
): { missing: DeclaredFK[], absentTable: DeclaredFK[] } {
  const canClassify = liveTables.size > 0
  const missing: DeclaredFK[] = []
  const absentTable: DeclaredFK[] = []

  for (const d of declared) {
    const key = `${d.fromTable.toLowerCase()}.${d.fromColumn.toLowerCase()}→${d.toTable.toLowerCase()}.${d.toColumn.toLowerCase()}`
    if (liveKeys.has(key))
      continue

    if (canClassify && !liveTables.has(d.fromTable.toLowerCase()))
      absentTable.push(d)
    else
      missing.push(d)
  }

  return { missing, absentTable }
}

/** The match key `auditForeignKeys` compares on, for callers building one. */
export function fkKey(fk: { fromTable: string, fromColumn: string, toTable: string, toColumn: string }): string {
  return `${fk.fromTable.toLowerCase()}.${fk.fromColumn.toLowerCase()}→${fk.toTable.toLowerCase()}.${fk.toColumn.toLowerCase()}`
}

// stacksjs/stacks#1951 — FK orphan detection. FK enforcement flipped
// ON (utils.ts bootstrap pragmas) against databases that were written
// while `foreign_keys = OFF`, so legacy rows can reference parents that
// no longer exist. Those orphans silently turn previously-working
// deletes/inserts into runtime FK failures. This READ-ONLY scan finds
// them so `buddy doctor` can report before they bite.
//
// SQLite-specific: MySQL/Postgres enforce FKs natively, so the
// FK-off-legacy-data failure mode can't arise there — we degrade to
// `supported: false` rather than run an expensive per-FK anti-join.

export interface FkOrphan {
  table: string
  column: string
  parent: string
  count: number
  /** Up to 5 rowids of offending child rows, for triage. */
  sampleRowids: number[]
}

export interface FkOrphanReport {
  /** False on non-sqlite dialects (FKs enforced natively). */
  supported: boolean
  total: number
  orphans: FkOrphan[]
}

/**
 * Scan the live database for rows whose foreign key references a
 * parent row that doesn't exist. SQLite's `PRAGMA foreign_key_check`
 * does this regardless of the `foreign_keys` pragma state and excludes
 * NULL-FK rows. The violating column is resolved by joining the
 * reported `fkid` against `PRAGMA foreign_key_list(table)`.
 */
export async function findFkOrphans(dialect?: 'sqlite' | 'mysql' | 'postgres' | 'other'): Promise<FkOrphanReport> {
  const d = dialect ?? currentDialect()
  if (d !== 'sqlite')
    return { supported: false, total: 0, orphans: [] }

  const { db } = await import('./utils')
  const rows = await db.unsafe('PRAGMA foreign_key_check').execute()
  const checkRows = Array.isArray(rows) ? rows : []

  // Cache `foreign_key_list` per table so we resolve fkid → column once.
  const fkListCache = new Map<string, unknown[]>()

  async function fkListFor(table: string): Promise<unknown[]> {
    if (fkListCache.has(table)) return fkListCache.get(table)!

    if (!/^[a-z_]\w*$/i.test(table)) {
      fkListCache.set(table, [])
      return []
    }

    const list = await db.unsafe(`PRAGMA foreign_key_list("${table}")`).execute()
    const arr = Array.isArray(list) ? list : []
    fkListCache.set(table, arr)
    return arr
  }

  // Group by table+parent+fkid; accumulate counts and sample rowids.
  const grouped = new Map<string, FkOrphan>()

  for (const raw of checkRows) {
    const r = raw as { table?: string, rowid?: number, parent?: string, fkid?: number }
    const table = String(r.table ?? '')
    const parent = String(r.parent ?? '')
    if (!table || !parent) continue

    const fkid = Number(r.fkid ?? 0)

    let column = ''
    const fkList = await fkListFor(table)

    for (const fk of fkList) {
      const f = fk as { id?: number, from?: string }

      if (Number(f.id) === fkid && f.from) {
        column = String(f.from)
        break
      }
    }

    const key = `${table}\0${parent}\0${fkid}`
    let entry = grouped.get(key)

    if (!entry) {
      entry = { table, column, parent, count: 0, sampleRowids: [] }
      grouped.set(key, entry)
    }

    entry.count++
    if (entry.sampleRowids.length < 5 && typeof r.rowid === 'number')
      entry.sampleRowids.push(r.rowid)
  }

  const orphans = [...grouped.values()]
  const total = orphans.reduce((sum, o) => sum + o.count, 0)
  return { supported: true, total, orphans }
}

function currentDialect(): 'sqlite' | 'mysql' | 'postgres' | 'other' {
  const driver = resolvedDatabaseDriver().toLowerCase()
  if (!isKnownDialect(driver) || !dialectCapabilities(driver).supportsForeignKeys)
    return 'other'

  return toSqlIntrospectionDialect(driver)
}

interface UnsafeQueryRunner {
  unsafe: (sql: string, params?: unknown[]) => Promise<unknown> | { execute: () => Promise<unknown> }
}

async function getSqliteLiveFKs(db: UnsafeQueryRunner): Promise<LiveFK[]> {
  // List tables, then enumerate FKs per table via PRAGMA. PRAGMA
  // foreign_key_list returns columns `id, seq, table, from, to,
  // on_update, on_delete, match`. We ignore composite keys (seq > 0)
  // for simplicity — Stacks doesn't generate composite FKs.
  const tables = await db.unsafe(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
  const rows = Array.isArray(tables) ? tables : []
  const fks: LiveFK[] = []
  const primaryKeys = new Map<string, string | undefined>()
  const identifier = (value: string) => `"${value.replaceAll('"', '""')}"`

  for (const row of rows) {
    const fromTable = (row as { name?: string }).name
    if (!fromTable) continue

    const fkRows = await db.unsafe(`PRAGMA foreign_key_list(${identifier(fromTable)})`)

    for (const fk of (Array.isArray(fkRows) ? fkRows : [])) {
      const r = fk as { from?: string, to?: string, table?: string, seq?: number }
      if ((r.seq ?? 0) !== 0) continue
      if (!r.from || !r.table) continue

      let toColumn = r.to

      if (!toColumn) {
        // REFERENCES teams can omit (id). SQLite then targets the primary key.
        if (!primaryKeys.has(r.table)) {
          const columns = await db.unsafe(`PRAGMA table_info(${identifier(r.table)})`)
          const primary = (columns as { name: string, pk: number }[]).filter(column => column.pk > 0)
          primaryKeys.set(r.table, primary.length === 1 ? primary[0]!.name : undefined)
        }

        toColumn = primaryKeys.get(r.table)
      }

      if (toColumn)
        fks.push({ fromTable, fromColumn: r.from, toTable: r.table, toColumn })
    }
  }

  return fks
}

async function getMysqlLiveFKs(db: UnsafeQueryRunner): Promise<LiveFK[]> {
  // MySQL: information_schema.KEY_COLUMN_USAGE. Filter by current
  // schema and only FK rows (REFERENCED_TABLE_NAME present).
  const rows = await db.unsafe(`
    SELECT TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
    FROM information_schema.KEY_COLUMN_USAGE
    WHERE TABLE_SCHEMA = DATABASE()
      AND REFERENCED_TABLE_NAME IS NOT NULL
  `)
  return (Array.isArray(rows) ? rows : []).map((row: Record<string, unknown>) => ({
    fromTable: String(row.TABLE_NAME ?? row.table_name ?? ''),
    fromColumn: String(row.COLUMN_NAME ?? row.column_name ?? ''),
    toTable: String(row.REFERENCED_TABLE_NAME ?? row.referenced_table_name ?? ''),
    toColumn: String(row.REFERENCED_COLUMN_NAME ?? row.referenced_column_name ?? ''),
  })).filter((fk: LiveFK) => fk.fromTable && fk.fromColumn && fk.toTable && fk.toColumn)
}

async function getPostgresLiveFKs(db: UnsafeQueryRunner): Promise<LiveFK[]> {
  // PostgreSQL: join referential_constraints with key_column_usage
  // and constraint_column_usage to walk the FK → referenced-column
  // mapping. Scoped to the active schema and database.
  const rows = await db.unsafe(`
    SELECT
      kcu.table_name AS from_table,
      kcu.column_name AS from_column,
      ccu.table_name AS to_table,
      ccu.column_name AS to_column
    FROM information_schema.referential_constraints rc
    JOIN information_schema.key_column_usage kcu
      ON kcu.constraint_name = rc.constraint_name
    AND kcu.constraint_schema = rc.constraint_schema
    JOIN information_schema.constraint_column_usage ccu
      ON ccu.constraint_name = rc.constraint_name
    AND ccu.constraint_schema = rc.constraint_schema
    WHERE rc.constraint_schema = current_schema()
  `)
  return (Array.isArray(rows) ? rows : []).map((row: Record<string, unknown>) => ({
    fromTable: String(row.from_table ?? ''),
    fromColumn: String(row.from_column ?? ''),
    toTable: String(row.to_table ?? ''),
    toColumn: String(row.to_column ?? ''),
  })).filter((fk: LiveFK) => fk.fromTable && fk.fromColumn && fk.toTable && fk.toColumn)
}
