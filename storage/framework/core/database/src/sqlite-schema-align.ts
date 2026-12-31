import { Database as SqliteDatabase } from 'bun:sqlite'
import type { FullModelMigration } from './migrations'
import type { AlignAction, AlignResult, AlignmentPlan } from './schema-align'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { comparableIndexKey } from './index-shape'
import { columnDefinitionsOf } from './schema-align'

interface Column {
  name: string
  type: string
  notnull: number
  dflt_value: string | null
  pk: number
  hidden: number
}

interface ForeignKey {
  table: string
  from: string
  to: string
  on_update: string
  on_delete: string
}

interface Index {
  name: string
  unique: number
  partial: number
}

const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`
const columns = (db: SqliteDatabase, table: string) => db.query<Column, []>(`PRAGMA table_xinfo(${quote(table)})`).all()
const columnNamed = (db: SqliteDatabase, table: string, column: string) => db.query<Column, [string, string]>('SELECT * FROM pragma_table_xinfo(?) WHERE name = ? COLLATE NOCASE').get(table, column)
const sameName = (db: SqliteDatabase, left: string, right: string) => db.query<{ same: number }, [string, string]>('SELECT ? = ? COLLATE NOCASE AS same').get(left, right)?.same === 1
const foreignKeys = (db: SqliteDatabase, table: string) => db.query<ForeignKey, []>(`PRAGMA foreign_key_list(${quote(table)})`).all()
const indexes = (db: SqliteDatabase, table: string) => db.query<Index, []>(`PRAGMA index_list(${quote(table)})`).all()
const tables = (db: SqliteDatabase) => db.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name)
const keyOf = (key: ForeignKey) => JSON.stringify([key.from, key.table, key.to, key.on_update, key.on_delete])
const sameForeignKey = (db: SqliteDatabase, left: ForeignKey, right: ForeignKey) => sameName(db, left.from, right.from) && sameName(db, left.table, right.table) && sameName(db, left.to, right.to) && left.on_update === right.on_update && left.on_delete === right.on_delete
const typeOf = (column: Column) => column.type.trim().toUpperCase().replace(/\s+/g, ' ')

/** Only literal defaults permitted by SQLite 3.47's ADD COLUMN contract. */
function constantDefault(value: string | null): boolean {
  return value === null || /^(?:NULL|TRUE|FALSE|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|'(?:[^']|'')*'|x'(?:[\da-f]{2})*')$/i.test(value.trim())
}

function schemaVersion(db: SqliteDatabase): number {
  const row = db.query<{ schema_version: number }, []>('PRAGMA schema_version').get()
  if (!row) throw new Error('Could not read the SQLite schema version.')

  return row.schema_version
}

function assertIntegrity(db: SqliteDatabase): void {
  const checks = db.query<{ integrity_check: string }, []>('PRAGMA integrity_check').all()
  if (checks.length !== 1 || checks[0]?.integrity_check !== 'ok')
    throw new Error(`SQLite integrity check refused alignment: ${JSON.stringify(checks)}`)

  const violations = db.query<Record<string, unknown>, []>('PRAGMA foreign_key_check').all()
  if (violations.length > 0)
    throw new Error(`SQLite foreign-key check refused alignment: ${JSON.stringify(violations)}`)
}

/**
 * SQLite parses its own generated DDL, so SQL affinity/default/FK inspection
 * uses the same engine as the target. The only SQL emitted here is an ADD of
 * the generator's original column definition; existing tables are never rebuilt.
 */
function planMissingColumns(target: SqliteDatabase, desired: SqliteDatabase, generated: FullModelMigration): AlignmentPlan {
  const plan: AlignmentPlan = { actions: [], reports: [], refused: [] }
  const liveTables = tables(target)
  const modeledTables = new Set(generated.plan.tables.map(table => table.table))

  for (const table of liveTables) {
    const modeled = desired.query<{ name: string }, [string]>('SELECT name FROM sqlite_schema WHERE type = \'table\' AND name = ? COLLATE NOCASE').get(table)?.name
    if (!modeled || !modeledTables.has(modeled))
      plan.reports.push({ kind: 'unchecked', table, detail: `${table} is outside the selected model registry; preserved and not compared.` })
  }

  for (const table of generated.plan.tables) {
    const name = table.table
    const liveTable = target.query<{ name: string }, [string]>('SELECT name FROM sqlite_schema WHERE type = \'table\' AND name = ? COLLATE NOCASE').get(name)?.name

    if (!liveTable) {
      plan.reports.push({ kind: 'missing-table', table: name, detail: `${name} is missing; SQLite alignment does not create tables.` })
      continue
    }

    const desiredCreate = desired.query<{ sql: string }, [string]>('SELECT sql FROM sqlite_schema WHERE type = \'table\' AND name = ?').get(name)?.sql ?? ''
    const definitions = columnDefinitionsOf(desiredCreate)
    const wanted = columns(desired, name)
    const live = columns(target, name)
    const liveCreate = target.query<{ sql: string }, [string]>('SELECT sql FROM sqlite_schema WHERE type = \'table\' AND name = ?').get(liveTable)?.sql ?? ''
    const liveDefinitions = columnDefinitionsOf(liveCreate)
    if (liveCreate !== desiredCreate)
      plan.reports.push({ kind: 'unchecked', table: name, detail: `${name} full definition text differs; table-level CHECK/UNIQUE clauses are preserved and not fully compared by missing-column alignment.` })
    const wantedKeys = foreignKeys(desired, name)
    const actualKeys = foreignKeys(target, name)
    const wantedIndexes = indexes(desired, name)
    const uniqueColumns = new Set(table.columns.filter(column => column.isUnique).map(column => column.name))
    let unknownUniqueExpression = false

    for (const index of wantedIndexes.filter(index => index.unique)) {
      // index_xinfo exposes key expressions, but not which columns a partial
      // predicate depends on. Refuse ambiguity instead of dropping that rule.
      if (index.partial) unknownUniqueExpression = true
      const members = desired.query<{ name: string | null, key: number }, []>(`PRAGMA index_xinfo(${quote(index.name)})`).all().filter(row => row.key)

      for (const member of members) {
        if (member.name === null) unknownUniqueExpression = true
        else uniqueColumns.add(member.name)
      }
    }

    for (const column of wanted) {
      const existing = columnNamed(target, name, column.name)

      if (existing) {
        if (typeOf(existing) !== typeOf(column)) plan.reports.push({ kind: 'type', table: name, name: column.name, detail: `${name}.${column.name} has type ${existing.type}, the model emits ${column.type}; left unchanged.` })
        if (existing.notnull !== column.notnull) plan.reports.push({ kind: 'nullability', table: name, name: column.name, detail: `${name}.${column.name} nullability differs; left unchanged.` })
        if (existing.dflt_value !== column.dflt_value) plan.reports.push({ kind: 'default', table: name, name: column.name, detail: `${name}.${column.name} default differs; left unchanged.` })
        if (existing.pk !== column.pk || existing.hidden !== column.hidden || liveDefinitions.get(column.name.toLowerCase()) !== definitions.get(column.name.toLowerCase()))
          plan.reports.push({ kind: 'unchecked', table: name, name: column.name, detail: `${name}.${column.name} definition text or primary/generated metadata differs; other constraints and formatting are not rewritten by missing-column alignment.` })
        continue
      }

      const definition = definitions.get(column.name.toLowerCase())
      const reference = wantedKeys.find(key => sameName(desired, key.from, column.name))
      let reason: string | undefined
      if (!definition) reason = 'the generated column definition cannot be identified unambiguously'
      else if (column.pk || [...uniqueColumns].some(name => sameName(desired, name, column.name)) || unknownUniqueExpression) reason = 'a primary/unique constraint would require a separate repair'
      else if (column.hidden) reason = 'generated columns are outside this missing-column repair'
      else if (!constantDefault(column.dflt_value)) reason = 'ADD COLUMN does not support the generated nonconstant default'
      else if (column.notnull && (column.dflt_value === null || /^NULL$/i.test(column.dflt_value.trim()))) reason = 'a required column has no non-NULL constant default'
      else if (reference && column.dflt_value !== null && !/^NULL$/i.test(column.dflt_value.trim())) reason = 'a referenced column must have a NULL default with foreign keys enabled'

      if (!reason && definition) {
        // A table-level constraint must not disappear when its column is added
        // alone. Ask SQLite to parse the exact standalone definition first.
        const probe = new SqliteDatabase(':memory:')

        try {
          probe.exec(`CREATE TABLE "alignment_column" (${definition})`)
          const standalone = foreignKeys(probe, 'alignment_column').filter(key => key.from === column.name).map(keyOf).sort()
          const expected = wantedKeys.filter(key => key.from === column.name).map(keyOf).sort()
          if (JSON.stringify(standalone) !== JSON.stringify(expected)) reason = 'the standalone generated definition would not preserve its declared foreign key'
        }
        catch (error) { reason = `the standalone definition cannot be added safely: ${error instanceof Error ? error.message : String(error)}` }
        finally { probe.close() }
      }

      if (reason) {
        plan.reports.push({ kind: 'missing-column', table: name, name: column.name, detail: `${name}.${column.name} is missing: ${reason}; left unchanged.` })
        continue
      }

      plan.actions.push({ kind: 'add-column', table: name, name: column.name, detail: `Add missing model column ${name}.${column.name}`, sql: `ALTER TABLE ${quote(name)} ADD COLUMN ${definition}` })
    }

    for (const column of live) {
      if (!columnNamed(desired, name, column.name)) plan.reports.push({ kind: 'extra-column', table: name, name: column.name, detail: `${name}.${column.name} is not declared by the models; preserved.` })
    }

    for (const key of wantedKeys) {
      if (columnNamed(target, name, key.from) && !actualKeys.some(actual => sameForeignKey(target, key, actual))) plan.reports.push({ kind: 'foreign-key', table: name, name: key.from, detail: `${name}.${key.from} is missing its model foreign key; existing constraints are not modified.` })
    }

    for (const key of actualKeys) {
      if (!wantedKeys.some(wanted => sameForeignKey(target, key, wanted))) plan.reports.push({ kind: 'foreign-key', table: name, name: key.from, detail: `${name}.${key.from} has a foreign key absent from the model; preserved.` })
    }

    const actualIndexes = indexes(target, name)

    for (const index of wantedIndexes.filter(index => !index.name.startsWith('sqlite_autoindex_'))) {
      const existing = actualIndexes.find(actual => sameName(target, actual.name, index.name))
      const shape = (db: SqliteDatabase, item: Index) => {
        const sql = db.query<{ sql: string | null }, [string]>('SELECT sql FROM sqlite_schema WHERE type = \'index\' AND name = ?').get(item.name)?.sql
        return sql ? comparableIndexKey(sql) : undefined
      }
      const expectedShape = shape(desired, index)
      const actualShape = existing ? shape(target, existing) : undefined
      if (!expectedShape || !actualShape || actualShape !== expectedShape) plan.reports.push({ kind: 'index-definition', table: name, name: index.name, detail: `${name} index ${index.name} is missing, differs or cannot be compared; indexes are not modified.` })
    }
  }

  return plan
}

/** Plan/apply only lossless missing columns on an existing local SQLite file. */
/**
 * How alignment opens the database: read-only for a plan, read-write to apply,
 * and never creating a file that is not there.
 *
 * Read-write is said out loud. `{ readonly: false, create: false }` names
 * neither mode, and Bun before 1.4.4 refuses it with "flags must include
 * SQLITE_OPEN_READONLY or SQLITE_OPEN_READWRITE", so `migrate:align --apply`
 * failed on every SQLite database on 1.3.0 - 1.4.3, Bun versions Stacks
 * supports.
 */
export function alignmentOpenOptions(apply: boolean): { readonly: boolean, readwrite: boolean, create: false } {
  return { readonly: !apply, readwrite: apply, create: false }
}

export async function alignSqliteSchema(options: { apply?: boolean, only?: readonly AlignAction['kind'][], run?: unknown } = {}): Promise<AlignResult> {
  if (options.run !== undefined) throw new Error('SQLite alignment cannot use a SQL runner without ownership of one transaction connection.')

  const { ensureDatabaseConfigLoaded, resolvedDatabaseConfig } = await import('./utils')
  await ensureDatabaseConfigLoaded()
  const configuration = resolvedDatabaseConfig()
  if (configuration.driver !== 'sqlite')
    throw new Error(`SQLite alignment refuses configured provider "${configuration.driver}"; it will not open an unused SQLite connection.`)

  const configured = configuration.connections.sqlite.database
  if (!configured || configured === ':memory:' || configured.startsWith('file:'))
    throw new Error('SQLite alignment requires an existing local database file, not an in-memory or URI database.')

  const file = resolve(configured)
  if (!existsSync(file)) throw new Error(`SQLite alignment will not create a missing database: ${file}`)

  const { generateFullModelMigration } = await import('./migrations')
  const generated = await generateFullModelMigration({ dialect: 'sqlite' })
  if (!generated.isOk) throw generated.error

  const desired = new SqliteDatabase(':memory:')
  let target: SqliteDatabase | undefined

  try {
    const connected = new SqliteDatabase(file, alignmentOpenOptions(options.apply === true))
    target = connected
    for (const statement of generated.value.statements) desired.exec(statement)
    // This handle is owned, not the application or a pooled connection. Leave
    // every external connection's enforcement untouched and never disable FKs.
    connected.exec('PRAGMA foreign_keys = ON')
    if (connected.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()?.foreign_keys !== 1)
      throw new Error('SQLite alignment requires foreign-key enforcement on its owned connection.')

    const version = schemaVersion(connected)
    const plan = planMissingColumns(connected, desired, generated.value)
    if (options.only) plan.actions = plan.actions.filter(action => options.only!.includes(action.kind))
    if (!options.apply) return { supported: true, dialect: 'sqlite', plan, applied: [] }

    const apply = connected.transaction(() => {
      if (schemaVersion(connected) !== version) throw new Error('SQLite schema changed during alignment planning; nothing was applied. Plan again.')

      assertIntegrity(connected)
      for (const action of plan.actions) connected.exec(action.sql)
      if (plan.actions.length > 0) assertIntegrity(connected)
      return plan.actions.map(action => action.sql)
    })

    const applied = apply.immediate()
    return { supported: true, dialect: 'sqlite', plan, applied }
  }
  finally {
    try { target?.close() }
    finally { desired.close() }
  }
}
