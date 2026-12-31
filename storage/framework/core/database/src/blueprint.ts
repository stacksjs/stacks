/**
 * Laravel-inspired Schema Blueprint & Column Builder for Stacks migrations.
 *
 * Compiles fluent, dialect-agnostic schema definitions into clean DDL for
 * SQLite, PostgreSQL, and MySQL.
 */

import type { RowOf, TableName } from './utils'
import { plural } from '@stacksjs/strings'
import { sqlHelpers } from './sql-helpers'

export type SchemaDialect = 'sqlite' | 'postgres' | 'mysql'

export type ForeignKeyAction = 'CASCADE' | 'SET NULL' | 'RESTRICT' | 'NO ACTION' | 'SET DEFAULT'

/** Case-insensitive foreign key referential action accepted by `onDelete()` / `onUpdate()`. */
export type ForeignKeyActionInput = ForeignKeyAction | Lowercase<ForeignKeyAction>

/** Column name with autocomplete from `RowOf<T>` while remaining open for new migration columns. */
// eslint-disable-next-line ts/no-empty-object-type
export type BlueprintColumnName<T extends TableName = TableName> = (keyof RowOf<T> & string) | (string & {})

export type ColumnType
  = | 'id'
    | 'increments'
    | 'bigIncrements'
    | 'string'
    | 'char'
    | 'tinyText'
    | 'text'
    | 'mediumText'
    | 'longText'
    | 'integer'
    | 'tinyInteger'
    | 'smallInteger'
    | 'mediumInteger'
    | 'bigInteger'
    | 'float'
    | 'double'
    | 'decimal'
    | 'boolean'
    | 'date'
    | 'dateTime'
    | 'dateTimeTz'
    | 'time'
    | 'timestamp'
    | 'timestampTz'
    | 'year'
    | 'json'
    | 'jsonb'
    | 'binary'
    | 'uuid'
    | 'ulid'
    | 'enum'

export interface RawSqlExpression {
  readonly __rawSql: true
  readonly sql: string
}

/**
 * Mark a literal SQL expression for column defaults or constraints, e.g.
 * `table.timestamp('expires_at').default(rawSql('CURRENT_TIMESTAMP'))`.
 */
export function rawSql(sql: string): RawSqlExpression {
  return { __rawSql: true, sql }
}

export function isRawSqlExpression(value: unknown): value is RawSqlExpression {
  return Boolean(value && typeof value === 'object' && (value as RawSqlExpression).__rawSql === true)
}

export type ColumnDefaultValue = string | number | boolean | null | RawSqlExpression

export interface ColumnSpec {
  name: string
  type: ColumnType
  length?: number
  precision?: number
  scale?: number
  allowed?: readonly string[]
  nullable: boolean
  explicitNullability: boolean
  hasDefault: boolean
  defaultValue?: ColumnDefaultValue
  useCurrent: boolean | 'utc'
  useCurrentOnUpdate: boolean
  unsigned: boolean
  autoIncrement: boolean
  primary: boolean
  unique: boolean | string
  index: boolean | string
  comment?: string
  after?: string
  first: boolean
  check?: string
  change: boolean
}

export interface ForeignKeySpec {
  columns: string[]
  references: string[]
  on?: string
  onDelete?: ForeignKeyAction
  onUpdate?: ForeignKeyAction
  name?: string
}

export type BlueprintCommand
  = | { kind: 'primary', columns: string[], name?: string }
    | { kind: 'unique', columns: string[], name?: string, where?: string }
    | { kind: 'index', columns: string[], name?: string, where?: string }
    | { kind: 'fullText', columns: string[], name?: string }
    | { kind: 'foreign', spec: ForeignKeySpec }
    | { kind: 'dropColumn', columns: string[] }
    | { kind: 'renameColumn', from: string, to: string }
    | { kind: 'dropIndex', name: string }
    | { kind: 'dropUnique', name: string }
    | { kind: 'dropPrimary', name?: string }
    | { kind: 'dropForeign', name: string }
    | { kind: 'rename', to: string }
    | { kind: 'raw', sql: string }

export class ColumnDefinition {
  public readonly spec: ColumnSpec

  constructor(name: string, type: ColumnType, options: Partial<ColumnSpec> = {}) {
    this.spec = {
      name,
      type,
      nullable: false,
      explicitNullability: false,
      hasDefault: false,
      useCurrent: false,
      useCurrentOnUpdate: false,
      unsigned: false,
      autoIncrement: false,
      primary: false,
      unique: false,
      index: false,
      first: false,
      change: false,
      ...options,
    }
  }

  /** Allow NULL values in this column. */
  public nullable(value = true): this {
    this.spec.nullable = value
    this.spec.explicitNullability = true
    return this
  }

  /** Disallow NULL values in this column. */
  public notNullable(): this {
    this.spec.nullable = false
    this.spec.explicitNullability = true
    return this
  }

  /** Set a default value for the column. */
  public default(value: ColumnDefaultValue): this {
    this.spec.hasDefault = true
    this.spec.defaultValue = value
    if (value === null && !this.spec.explicitNullability)
      this.spec.nullable = true
    return this
  }

  /** Alias for `.default(value)`. */
  public defaultTo(value: ColumnDefaultValue): this {
    return this.default(value)
  }

  /** Default to the current time, optionally writing UTC on zone-less columns. */
  public useCurrent(zone?: 'utc'): this {
    this.spec.useCurrent = zone ?? true
    return this
  }

  /** Set `ON UPDATE CURRENT_TIMESTAMP` on MySQL timestamp/datetime columns. */
  public useCurrentOnUpdate(): this {
    this.spec.useCurrentOnUpdate = true
    return this
  }

  /** Mark numeric column as UNSIGNED (MySQL). */
  public unsigned(): this {
    this.spec.unsigned = true
    return this
  }

  /** Mark column as auto-incrementing. */
  public autoIncrement(): this {
    this.spec.autoIncrement = true
    return this
  }

  /** Mark column as the table's primary key. */
  public primary(): this {
    this.spec.primary = true
    return this
  }

  /** Add a UNIQUE constraint or index on this column. */
  public unique(indexName?: string): this {
    this.spec.unique = indexName ?? true
    return this
  }

  /** Add an index on this column. */
  public index(indexName?: string): this {
    this.spec.index = indexName ?? true
    return this
  }

  /** Attach a column comment (MySQL/PostgreSQL). */
  public comment(text: string): this {
    this.spec.comment = text
    return this
  }

  /** Place the column after another column (MySQL ALTER TABLE). */
  public after(column: string): this {
    this.spec.after = column
    return this
  }

  /** Place the column first in the table (MySQL ALTER TABLE). */
  public first(): this {
    this.spec.first = true
    return this
  }

  /** Add a column-level CHECK constraint expression. */
  public check(expression: string): this {
    this.spec.check = expression
    return this
  }

  /** Mark this column definition as modifying an existing column in `Schema.table(...)`. */
  public change(): this {
    this.spec.change = true
    return this
  }
}

export class ForeignKeyDefinition {
  public readonly spec: ForeignKeySpec

  constructor(columns: string[], name?: string) {
    this.spec = {
      columns,
      references: ['id'],
      name,
    }
  }

  public references(columns: string | readonly string[]): this {
    this.spec.references = Array.isArray(columns) ? [...columns] : [columns as string]
    return this
  }

  public on(table: TableName): this {
    this.spec.on = table
    return this
  }

  public onDelete(action: ForeignKeyActionInput): this {
    this.spec.onDelete = normalizeFkAction(action)
    return this
  }

  public onUpdate(action: ForeignKeyActionInput): this {
    this.spec.onUpdate = normalizeFkAction(action)
    return this
  }

  public cascadeOnDelete(): this {
    return this.onDelete('CASCADE')
  }

  public nullOnDelete(): this {
    return this.onDelete('SET NULL')
  }

  public restrictOnDelete(): this {
    return this.onDelete('RESTRICT')
  }

  public noActionOnDelete(): this {
    return this.onDelete('NO ACTION')
  }

  public cascadeOnUpdate(): this {
    return this.onUpdate('CASCADE')
  }

  public restrictOnUpdate(): this {
    return this.onUpdate('RESTRICT')
  }

  public noActionOnUpdate(): this {
    return this.onUpdate('NO ACTION')
  }
}

export class ForeignIdColumnDefinition extends ColumnDefinition {
  private readonly blueprint: Blueprint
  private foreignKey?: ForeignKeyDefinition

  constructor(blueprint: Blueprint, name: string, type: ColumnType, options: Partial<ColumnSpec> = {}) {
    super(name, type, options)
    this.blueprint = blueprint
  }

  /**
   * Constrain this foreign key column to a parent table.
   *
   * When `table` is omitted, infers the plural table name from the column name
   * (e.g. `user_id` -> `users`, `category_id` -> `categories`).
   */
  public constrained<T extends TableName = TableName>(
    table?: T,
    column: BlueprintColumnName<T> = 'id' as BlueprintColumnName<T>,
    indexName?: string,
  ): this {
    const targetTable = table ?? inferReferencedTable(this.spec.name)
    this.foreignKey = this.blueprint.foreign(this.spec.name, indexName).references(column).on(targetTable)
    return this
  }

  public references(column: string): this {
    this.ensureForeignKey().references(column)
    return this
  }

  public on(table: TableName): this {
    this.ensureForeignKey().on(table)
    return this
  }

  public onDelete(action: ForeignKeyActionInput): this {
    this.ensureForeignKey().onDelete(action)
    return this
  }

  public onUpdate(action: ForeignKeyActionInput): this {
    this.ensureForeignKey().onUpdate(action)
    return this
  }

  public cascadeOnDelete(): this {
    return this.onDelete('CASCADE')
  }

  public nullOnDelete(): this {
    this.nullable()
    return this.onDelete('SET NULL')
  }

  public restrictOnDelete(): this {
    return this.onDelete('RESTRICT')
  }

  public noActionOnDelete(): this {
    return this.onDelete('NO ACTION')
  }

  public cascadeOnUpdate(): this {
    return this.onUpdate('CASCADE')
  }

  public restrictOnUpdate(): this {
    return this.onUpdate('RESTRICT')
  }

  public noActionOnUpdate(): this {
    return this.onUpdate('NO ACTION')
  }

  private ensureForeignKey(): ForeignKeyDefinition {
    if (!this.foreignKey)
      this.foreignKey = this.blueprint.foreign(this.spec.name).references('id').on(inferReferencedTable(this.spec.name))
    return this.foreignKey
  }
}

export type BlueprintMode = 'create' | 'createIfNotExists' | 'alter'

export class Blueprint {
  public readonly tableName: string
  public readonly mode: BlueprintMode
  public readonly columns: ColumnDefinition[] = []
  public readonly commands: BlueprintCommand[] = []

  constructor(tableName: string, mode: BlueprintMode = 'create') {
    this.tableName = tableName
    this.mode = mode
  }

  // -------------------------------------------------------------------------
  // Primary keys & identifiers
  // -------------------------------------------------------------------------

  /** Auto-incrementing primary key (`id` by default). */
  public id(column = 'id'): ColumnDefinition {
    return this.addColumn(column, 'id', { primary: true, autoIncrement: true, unsigned: true })
  }

  /** Auto-incrementing 32-bit integer primary key. */
  public increments(column = 'id'): ColumnDefinition {
    return this.addColumn(column, 'increments', { primary: true, autoIncrement: true, unsigned: true })
  }

  /** Auto-incrementing 64-bit integer primary key. */
  public bigIncrements(column = 'id'): ColumnDefinition {
    return this.addColumn(column, 'bigIncrements', { primary: true, autoIncrement: true, unsigned: true })
  }

  /** UUID column (`uuid` by default). */
  public uuid(column = 'uuid'): ColumnDefinition {
    return this.addColumn(column, 'uuid')
  }

  /** ULID column (`ulid` by default). */
  public ulid(column = 'ulid'): ColumnDefinition {
    return this.addColumn(column, 'ulid')
  }

  // -------------------------------------------------------------------------
  // Strings & text
  // -------------------------------------------------------------------------

  public string(column: string, length = 255): ColumnDefinition {
    return this.addColumn(column, 'string', { length })
  }

  public char(column: string, length = 255): ColumnDefinition {
    return this.addColumn(column, 'char', { length })
  }

  public tinyText(column: string): ColumnDefinition {
    return this.addColumn(column, 'tinyText')
  }

  public text(column: string): ColumnDefinition {
    return this.addColumn(column, 'text')
  }

  public mediumText(column: string): ColumnDefinition {
    return this.addColumn(column, 'mediumText')
  }

  public longText(column: string): ColumnDefinition {
    return this.addColumn(column, 'longText')
  }

  public ipAddress(column = 'ip_address'): ColumnDefinition {
    return this.string(column, 45)
  }

  public macAddress(column = 'mac_address'): ColumnDefinition {
    return this.string(column, 17)
  }

  public rememberToken(): ColumnDefinition {
    return this.string('remember_token', 100).nullable()
  }

  // -------------------------------------------------------------------------
  // Numeric types
  // -------------------------------------------------------------------------

  public integer(column: string): ColumnDefinition {
    return this.addColumn(column, 'integer')
  }

  public tinyInteger(column: string): ColumnDefinition {
    return this.addColumn(column, 'tinyInteger')
  }

  public smallInteger(column: string): ColumnDefinition {
    return this.addColumn(column, 'smallInteger')
  }

  public mediumInteger(column: string): ColumnDefinition {
    return this.addColumn(column, 'mediumInteger')
  }

  public bigInteger(column: string): ColumnDefinition {
    return this.addColumn(column, 'bigInteger')
  }

  public unsignedInteger(column: string): ColumnDefinition {
    return this.integer(column).unsigned()
  }

  public unsignedTinyInteger(column: string): ColumnDefinition {
    return this.tinyInteger(column).unsigned()
  }

  public unsignedSmallInteger(column: string): ColumnDefinition {
    return this.smallInteger(column).unsigned()
  }

  public unsignedMediumInteger(column: string): ColumnDefinition {
    return this.mediumInteger(column).unsigned()
  }

  public unsignedBigInteger(column: string): ColumnDefinition {
    return this.bigInteger(column).unsigned()
  }

  public float(column: string, precision?: number): ColumnDefinition {
    return this.addColumn(column, 'float', { precision })
  }

  public double(column: string): ColumnDefinition {
    return this.addColumn(column, 'double')
  }

  public decimal(column: string, total = 8, places = 2): ColumnDefinition {
    return this.addColumn(column, 'decimal', { precision: total, scale: places })
  }

  // -------------------------------------------------------------------------
  // Booleans, Dates & Times
  // -------------------------------------------------------------------------

  public boolean(column: string): ColumnDefinition {
    return this.addColumn(column, 'boolean')
  }

  public date(column: string): ColumnDefinition {
    return this.addColumn(column, 'date')
  }

  public dateTime(column: string): ColumnDefinition {
    return this.addColumn(column, 'dateTime')
  }

  public dateTimeTz(column: string): ColumnDefinition {
    return this.addColumn(column, 'dateTimeTz')
  }

  public time(column: string): ColumnDefinition {
    return this.addColumn(column, 'time')
  }

  public timestamp(column: string): ColumnDefinition {
    return this.addColumn(column, 'timestamp')
  }

  public timestampTz(column: string): ColumnDefinition {
    return this.addColumn(column, 'timestampTz')
  }

  public year(column: string): ColumnDefinition {
    return this.addColumn(column, 'year')
  }

  /** Add nullable `created_at` and `updated_at` timestamp columns defaulting to `CURRENT_TIMESTAMP`. */
  public timestamps(): void {
    this.timestamp('created_at').nullable().useCurrent()
    this.timestamp('updated_at').nullable().useCurrent()
  }

  /** Add nullable `created_at` and `updated_at` timestamp columns without defaults. */
  public nullableTimestamps(): void {
    this.timestamp('created_at').nullable()
    this.timestamp('updated_at').nullable()
  }

  /** Add a nullable `deleted_at` timestamp column for soft deletes. */
  public softDeletes(column = 'deleted_at'): ColumnDefinition {
    return this.timestamp(column).nullable()
  }

  // -------------------------------------------------------------------------
  // Structured, Binary & Enum
  // -------------------------------------------------------------------------

  public json(column: string): ColumnDefinition {
    return this.addColumn(column, 'json')
  }

  public jsonb(column: string): ColumnDefinition {
    return this.addColumn(column, 'jsonb')
  }

  public binary(column: string): ColumnDefinition {
    return this.addColumn(column, 'binary')
  }

  public enum(column: string, allowed: readonly string[]): ColumnDefinition {
    if (!allowed.length)
      throw new Error(`[database] Enum column "${column}" on "${this.tableName}" requires at least one allowed value.`)

    return this.addColumn(column, 'enum', { allowed: [...allowed] })
  }

  // -------------------------------------------------------------------------
  // Foreign keys & Polymorphic relations
  // -------------------------------------------------------------------------

  public foreignId(column: string): ForeignIdColumnDefinition {
    const def = new ForeignIdColumnDefinition(this, column, 'bigInteger', { unsigned: true })
    this.columns.push(def)
    return def
  }

  public foreignUuid(column: string): ForeignIdColumnDefinition {
    const def = new ForeignIdColumnDefinition(this, column, 'uuid')
    this.columns.push(def)
    return def
  }

  public foreignUlid(column: string): ForeignIdColumnDefinition {
    const def = new ForeignIdColumnDefinition(this, column, 'ulid')
    this.columns.push(def)
    return def
  }

  public foreign(columns: string | readonly string[], name?: string): ForeignKeyDefinition {
    const cols = Array.isArray(columns) ? [...columns] : [columns as string]
    const fk = new ForeignKeyDefinition(cols, name)
    this.commands.push({ kind: 'foreign', spec: fk.spec })
    return fk
  }

  public morphs(name: string, indexName?: string): void {
    this.string(`${name}_type`)
    this.unsignedBigInteger(`${name}_id`)
    this.index([`${name}_type`, `${name}_id`], indexName)
  }

  public nullableMorphs(name: string, indexName?: string): void {
    this.string(`${name}_type`).nullable()
    this.unsignedBigInteger(`${name}_id`).nullable()
    this.index([`${name}_type`, `${name}_id`], indexName)
  }

  public uuidMorphs(name: string, indexName?: string): void {
    this.string(`${name}_type`)
    this.uuid(`${name}_id`)
    this.index([`${name}_type`, `${name}_id`], indexName)
  }

  public nullableUuidMorphs(name: string, indexName?: string): void {
    this.string(`${name}_type`).nullable()
    this.uuid(`${name}_id`).nullable()
    this.index([`${name}_type`, `${name}_id`], indexName)
  }

  // -------------------------------------------------------------------------
  // Indexes & Table-level Constraints
  // -------------------------------------------------------------------------

  public primary(columns: string | readonly string[], name?: string): this {
    this.commands.push({ kind: 'primary', columns: toList(columns), name })
    return this
  }

  /** The optional predicate is trusted SQL for a partial index. */
  public unique(columns: string | readonly string[], name?: string, where?: string): this {
    this.commands.push({ kind: 'unique', columns: toList(columns), name, where })
    return this
  }

  /** The optional predicate is trusted SQL for a partial index. */
  public index(columns: string | readonly string[], name?: string, where?: string): this {
    this.commands.push({ kind: 'index', columns: toList(columns), name, where })
    return this
  }

  public fullText(columns: string | readonly string[], name?: string): this {
    this.commands.push({ kind: 'fullText', columns: toList(columns), name })
    return this
  }

  // -------------------------------------------------------------------------
  // Alter-table operations
  // -------------------------------------------------------------------------

  public dropColumn(columns: string | readonly string[]): this {
    this.commands.push({ kind: 'dropColumn', columns: toList(columns) })
    return this
  }

  public renameColumn(from: string, to: string): this {
    this.commands.push({ kind: 'renameColumn', from, to })
    return this
  }

  public dropIndex(indexNameOrColumns: string | readonly string[]): this {
    const name = Array.isArray(indexNameOrColumns)
      ? defaultIndexName(this.tableName, indexNameOrColumns, 'index')
      : indexNameOrColumns as string
    this.commands.push({ kind: 'dropIndex', name })
    return this
  }

  public dropUnique(indexNameOrColumns: string | readonly string[]): this {
    const name = Array.isArray(indexNameOrColumns)
      ? defaultIndexName(this.tableName, indexNameOrColumns, 'unique')
      : indexNameOrColumns as string
    this.commands.push({ kind: 'dropUnique', name })
    return this
  }

  public dropPrimary(name?: string): this {
    this.commands.push({ kind: 'dropPrimary', name })
    return this
  }

  public dropForeign(indexNameOrColumns: string | readonly string[]): this {
    const name = Array.isArray(indexNameOrColumns)
      ? defaultIndexName(this.tableName, indexNameOrColumns, 'foreign')
      : indexNameOrColumns as string
    this.commands.push({ kind: 'dropForeign', name })
    return this
  }

  public dropTimestamps(): this {
    return this.dropColumn(['created_at', 'updated_at'])
  }

  public dropSoftDeletes(column = 'deleted_at'): this {
    return this.dropColumn(column)
  }

  public rename(to: string): this {
    this.commands.push({ kind: 'rename', to })
    return this
  }

  /** Append a raw SQL statement to the compiled output for this blueprint. */
  public raw(sql: string): this {
    this.commands.push({ kind: 'raw', sql })
    return this
  }

  /** Compile this blueprint into executable SQL statements for `dialect`. */
  public toSql(dialect: SchemaDialect = 'sqlite'): string[] {
    return compileBlueprint(this, dialect)
  }

  private addColumn(name: string, type: ColumnType, options: Partial<ColumnSpec> = {}): ColumnDefinition {
    const def = new ColumnDefinition(name, type, options)
    this.columns.push(def)
    return def
  }
}

// ===========================================================================
// Dialect-aware DDL Compiler
// ===========================================================================

export function quoteSchemaIdentifier(name: string, dialect: SchemaDialect): string {
  if (dialect === 'mysql')
    return `\`${name.replace(/`/g, '``')}\``

  return `"${name.replace(/"/g, '""')}"`
}

export function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, '\'\'')}'`
}

export function defaultIndexName(table: string, columns: readonly string[], suffix: 'index' | 'unique' | 'foreign' | 'fulltext'): string {
  return `${table}_${columns.join('_')}_${suffix}`.toLowerCase()
}

export function inferReferencedTable(columnName: string): string {
  const base = columnName.replace(/_(?:id|uuid|ulid)$/i, '')
  if (!base)
    return columnName

  return plural(base)
}

function normalizeFkAction(action: string): ForeignKeyAction {
  const upper = action.trim().toUpperCase()

  switch (upper) {
    case 'CASCADE':
    case 'SET NULL':
    case 'RESTRICT':
    case 'NO ACTION':
    case 'SET DEFAULT':
      return upper
    default:
      throw new Error(`[database] Unsupported foreign key action "${action}". Expected CASCADE, SET NULL, RESTRICT, NO ACTION, or SET DEFAULT.`)
  }
}

function toList(value: string | readonly string[]): string[] {
  return Array.isArray(value) ? [...value] : [value as string]
}

function compileColumnType(spec: ColumnSpec, dialect: SchemaDialect): string {
  const unsigned = dialect === 'mysql' && spec.unsigned ? ' UNSIGNED' : ''

  switch (spec.type) {
    case 'id':
    case 'bigIncrements':
      if (dialect === 'postgres') return 'BIGSERIAL'
      if (dialect === 'mysql') return 'BIGINT UNSIGNED'

      return 'INTEGER'

    case 'increments':
      if (dialect === 'postgres') return 'SERIAL'
      if (dialect === 'mysql') return 'INT UNSIGNED'

      return 'INTEGER'

    case 'string': {
      const len = spec.length ?? 255
      return `VARCHAR(${len})`
    }

    case 'char': {
      const len = spec.length ?? 255
      return `CHAR(${len})`
    }

    case 'tinyText':
      return dialect === 'mysql' ? 'TINYTEXT' : 'TEXT'

    case 'text':
      return 'TEXT'

    case 'mediumText':
      return dialect === 'mysql' ? 'MEDIUMTEXT' : 'TEXT'

    case 'longText':
      return dialect === 'mysql' ? 'LONGTEXT' : 'TEXT'

    case 'integer':
      return dialect === 'mysql' ? `INT${unsigned}` : 'INTEGER'

    case 'tinyInteger':
      if (dialect === 'mysql') return `TINYINT${unsigned}`
      if (dialect === 'postgres') return 'SMALLINT'

      return 'INTEGER'

    case 'smallInteger':
      if (dialect === 'mysql') return `SMALLINT${unsigned}`
      if (dialect === 'postgres') return 'SMALLINT'

      return 'INTEGER'

    case 'mediumInteger':
      if (dialect === 'mysql') return `MEDIUMINT${unsigned}`

      return 'INTEGER'

    case 'bigInteger':
      if (dialect === 'mysql') return `BIGINT${unsigned}`
      if (dialect === 'postgres') return 'BIGINT'

      return 'INTEGER'

    case 'float':
      if (dialect === 'postgres') return spec.precision ? `FLOAT(${spec.precision})` : 'REAL'
      if (dialect === 'mysql') return `FLOAT${unsigned}`

      return 'REAL'

    case 'double':
      if (dialect === 'postgres') return 'DOUBLE PRECISION'
      if (dialect === 'mysql') return `DOUBLE${unsigned}`

      return 'REAL'

    case 'decimal': {
      const total = spec.precision ?? 8
      const places = spec.scale ?? 2
      return dialect === 'mysql' ? `DECIMAL(${total}, ${places})${unsigned}` : `DECIMAL(${total}, ${places})`
    }

    case 'boolean':
      return dialect === 'mysql' ? 'TINYINT(1)' : 'BOOLEAN'

    case 'date':
      return 'DATE'

    case 'dateTime':
      return dialect === 'postgres' ? 'TIMESTAMP' : 'DATETIME'

    case 'dateTimeTz':
      if (dialect === 'postgres') return 'TIMESTAMPTZ'

      return 'DATETIME'

    case 'time':
      return 'TIME'

    case 'timestamp':
      if (dialect === 'sqlite') return 'DATETIME'

      return 'TIMESTAMP'

    case 'timestampTz':
      if (dialect === 'postgres') return 'TIMESTAMPTZ'
      if (dialect === 'sqlite') return 'DATETIME'

      return 'TIMESTAMP'

    case 'year':
      return dialect === 'mysql' ? 'YEAR' : 'INTEGER'

    case 'json':
      return dialect === 'sqlite' ? 'TEXT' : 'JSON'

    case 'jsonb':
      if (dialect === 'postgres') return 'JSONB'
      if (dialect === 'mysql') return 'JSON'

      return 'TEXT'

    case 'binary':
      return dialect === 'postgres' ? 'BYTEA' : 'BLOB'

    case 'uuid':
      if (dialect === 'postgres') return 'UUID'
      if (dialect === 'mysql') return 'CHAR(36)'

      return 'TEXT'

    case 'ulid':
      return dialect === 'sqlite' ? 'TEXT' : 'CHAR(26)'

    case 'enum': {
      const values = (spec.allowed ?? []).map(quoteLiteral).join(', ')
      if (dialect === 'mysql')
        return `ENUM(${values})`
      return `VARCHAR(255)`
    }
  }
}

function compileDefault(value: ColumnDefaultValue, dialect: SchemaDialect): string {
  if (isRawSqlExpression(value))
    return value.sql
  if (value === null)
    return 'NULL'
  if (typeof value === 'boolean')
    return dialect === 'postgres' ? (value ? 'TRUE' : 'FALSE') : (value ? '1' : '0')
  if (typeof value === 'number')
    return String(value)

  return quoteLiteral(String(value))
}

function currentTimestamp(spec: ColumnSpec, dialect: SchemaDialect): string {
  if (spec.useCurrent === 'utc' && !(dialect === 'postgres' && (spec.type === 'timestampTz' || spec.type === 'dateTimeTz')))
    return sqlHelpers(dialect).utcNow

  return 'CURRENT_TIMESTAMP'
}

function compileColumnDefinition(
  spec: ColumnSpec,
  dialect: SchemaDialect,
  options: { isAlter: boolean, inlineForeignKey?: ForeignKeySpec },
): string {
  const qName = quoteSchemaIdentifier(spec.name, dialect)
  const typeSql = compileColumnType(spec, dialect)
  const parts: string[] = [qName, typeSql]

  const isSerialPrimary = (spec.type === 'id' || spec.type === 'increments' || spec.type === 'bigIncrements')
  const isSqliteAutoInc = dialect === 'sqlite' && spec.autoIncrement && spec.primary

  if (isSqliteAutoInc) {
    parts.push('PRIMARY KEY AUTOINCREMENT')
  }
  else {
    if (!spec.nullable && !(dialect === 'postgres' && isSerialPrimary))
      parts.push('NOT NULL')

    if (spec.autoIncrement && dialect === 'mysql')
      parts.push('AUTO_INCREMENT')

    if (spec.primary)
      parts.push('PRIMARY KEY')
  }

  // Inline UNIQUE is valid in CREATE TABLE; on ALTER TABLE we emit a separate
  // CREATE UNIQUE INDEX so SQLite (`Cannot add a UNIQUE column`) stays happy.
  if (spec.unique === true && !options.isAlter)
    parts.push('UNIQUE')

  if (spec.useCurrent)
    parts.push(`DEFAULT ${currentTimestamp(spec, dialect)}`)
  else if (spec.hasDefault)
    parts.push(`DEFAULT ${compileDefault(spec.defaultValue!, dialect)}`)

  if (spec.useCurrentOnUpdate && dialect === 'mysql')
    parts.push('ON UPDATE CURRENT_TIMESTAMP')

  if (spec.type === 'enum' && dialect !== 'mysql' && spec.allowed?.length) {
    const allowed = spec.allowed.map(quoteLiteral).join(', ')
    parts.push(`CHECK (${qName} IN (${allowed}))`)
  }

  if (spec.check)
    parts.push(`CHECK (${spec.check})`)

  const inlineFk = options.inlineForeignKey

  if (inlineFk?.on) {
    const qRefTable = quoteSchemaIdentifier(inlineFk.on, dialect)
    const qRefCols = inlineFk.references.map(c => quoteSchemaIdentifier(c, dialect)).join(', ')
    let refClause = `REFERENCES ${qRefTable} (${qRefCols})`
    if (inlineFk.onDelete) refClause += ` ON DELETE ${inlineFk.onDelete}`
    if (inlineFk.onUpdate) refClause += ` ON UPDATE ${inlineFk.onUpdate}`
    parts.push(refClause)
  }

  if (spec.comment && dialect === 'mysql')
    parts.push(`COMMENT ${quoteLiteral(spec.comment)}`)

  if (options.isAlter && dialect === 'mysql') {
    if (spec.first) parts.push('FIRST')
    else if (spec.after) parts.push(`AFTER ${quoteSchemaIdentifier(spec.after, dialect)}`)
  }

  return parts.join(' ')
}

function compileForeignKeyConstraint(table: string, fk: ForeignKeySpec, dialect: SchemaDialect): string {
  if (!fk.on)
    throw new Error(`[database] Foreign key on "${table}" (${fk.columns.join(', ')}) is missing a target table (.on(table) or .constrained()).`)

  const cols = fk.columns.map(c => quoteSchemaIdentifier(c, dialect)).join(', ')
  const refTable = quoteSchemaIdentifier(fk.on, dialect)
  const refCols = fk.references.map(c => quoteSchemaIdentifier(c, dialect)).join(', ')
  const constraintName = fk.name ?? defaultIndexName(table, fk.columns, 'foreign')

  const clauses: string[] = []
  if (dialect !== 'sqlite')
    clauses.push(`CONSTRAINT ${quoteSchemaIdentifier(constraintName, dialect)}`)
  clauses.push(`FOREIGN KEY (${cols}) REFERENCES ${refTable} (${refCols})`)
  if (fk.onDelete)
    clauses.push(`ON DELETE ${fk.onDelete}`)
  if (fk.onUpdate)
    clauses.push(`ON UPDATE ${fk.onUpdate}`)

  return clauses.join(' ')
}

function compileCreateIndex(
  table: string,
  columns: string[],
  dialect: SchemaDialect,
  options: { unique?: boolean, fullText?: boolean, name?: string, where?: string } = {},
): string {
  const qTable = quoteSchemaIdentifier(table, dialect)
  const qCols = columns.map(c => quoteSchemaIdentifier(c, dialect)).join(', ')
  const suffix = options.unique ? 'unique' : options.fullText ? 'fulltext' : 'index'
  const idxName = options.name ?? defaultIndexName(table, columns, suffix)
  const qIdx = quoteSchemaIdentifier(idxName, dialect)

  if (options.fullText && dialect === 'mysql')
    return `CREATE FULLTEXT INDEX ${qIdx} ON ${qTable} (${qCols})`

  const kind = options.unique ? 'UNIQUE INDEX' : 'INDEX'
  const sql = `CREATE ${kind} ${qIdx} ON ${qTable} (${qCols})`
  if (options.where === undefined)
    return sql
  if (dialect === 'mysql')
    throw new Error(`[database] MySQL does not support partial indexes (${idxName}).`)

  const predicate = options.where.trim().replace(/^WHERE\b\s*/i, '')
  if (!predicate)
    throw new Error(`[database] Partial index "${idxName}" requires a predicate.`)

  return `${sql} WHERE ${predicate}`
}

function compileAlterColumn(table: string, spec: ColumnSpec, dialect: SchemaDialect): string[] {
  const qTable = quoteSchemaIdentifier(table, dialect)
  const qCol = quoteSchemaIdentifier(spec.name, dialect)

  if (dialect === 'mysql') {
    const def = compileColumnDefinition(spec, dialect, { isAlter: true })
    return [`ALTER TABLE ${qTable} MODIFY COLUMN ${def}`]
  }

  if (dialect === 'postgres') {
    const stmts: string[] = []
    stmts.push(`ALTER TABLE ${qTable} ALTER COLUMN ${qCol} TYPE ${compileColumnType(spec, dialect)}`)
    if (spec.explicitNullability)
      stmts.push(`ALTER TABLE ${qTable} ALTER COLUMN ${qCol} ${spec.nullable ? 'DROP NOT NULL' : 'SET NOT NULL'}`)
    if (spec.useCurrent)
      stmts.push(`ALTER TABLE ${qTable} ALTER COLUMN ${qCol} SET DEFAULT ${currentTimestamp(spec, dialect)}`)
    else if (spec.hasDefault)
      stmts.push(`ALTER TABLE ${qTable} ALTER COLUMN ${qCol} SET DEFAULT ${compileDefault(spec.defaultValue!, dialect)}`)
    if (spec.comment)
      stmts.push(`COMMENT ON COLUMN ${qTable}.${qCol} IS ${quoteLiteral(spec.comment)}`)
    return stmts
  }

  throw new Error(`[database] Column modification (.change()) on "${table}.${spec.name}" is not supported directly by SQLite ALTER TABLE.`)
}

/**
 * Compile a `Blueprint` into ordered SQL statements for the given dialect.
 */
export function compileBlueprint(blueprint: Blueprint, dialect: SchemaDialect = 'sqlite'): string[] {
  const table = blueprint.tableName
  const qTable = quoteSchemaIdentifier(table, dialect)
  const statements: string[] = []

  if (blueprint.mode === 'create' || blueprint.mode === 'createIfNotExists') {
    const bodyItems: string[] = []
    const postStatements: string[] = []

    for (const col of blueprint.columns) {
      bodyItems.push(compileColumnDefinition(col.spec, dialect, { isAlter: false }))

      if (typeof col.spec.unique === 'string') {
        postStatements.push(compileCreateIndex(table, [col.spec.name], dialect, { unique: true, name: col.spec.unique }))
      }

      if (col.spec.index) {
        const idxName = typeof col.spec.index === 'string' ? col.spec.index : undefined
        postStatements.push(compileCreateIndex(table, [col.spec.name], dialect, { name: idxName }))
      }

      if (col.spec.comment && dialect === 'postgres') {
        postStatements.push(`COMMENT ON COLUMN ${qTable}.${quoteSchemaIdentifier(col.spec.name, dialect)} IS ${quoteLiteral(col.spec.comment)}`)
      }
    }

    for (const cmd of blueprint.commands) {
      switch (cmd.kind) {
        case 'primary': {
          const cols = cmd.columns.map(c => quoteSchemaIdentifier(c, dialect)).join(', ')
          if (cmd.name && dialect !== 'sqlite')
            bodyItems.push(`CONSTRAINT ${quoteSchemaIdentifier(cmd.name, dialect)} PRIMARY KEY (${cols})`)
          else
            bodyItems.push(`PRIMARY KEY (${cols})`)
          break
        }
        case 'foreign':
          bodyItems.push(compileForeignKeyConstraint(table, cmd.spec, dialect))
          break
        case 'unique':
          postStatements.push(compileCreateIndex(table, cmd.columns, dialect, { unique: true, name: cmd.name, where: cmd.where }))
          break
        case 'index':
          postStatements.push(compileCreateIndex(table, cmd.columns, dialect, { name: cmd.name, where: cmd.where }))
          break
        case 'fullText':
          postStatements.push(compileCreateIndex(table, cmd.columns, dialect, { fullText: true, name: cmd.name }))
          break
        case 'raw':
          postStatements.push(cmd.sql)
          break
      }
    }

    const ifNotExists = blueprint.mode === 'createIfNotExists' ? 'IF NOT EXISTS ' : ''
    statements.push(`CREATE TABLE ${ifNotExists}${qTable} (\n  ${bodyItems.join(',\n  ')}\n)`)
    statements.push(...postStatements)
    return statements
  }

  // ALTER TABLE mode (`Schema.table(...)`)
  // On SQLite, single-column foreign keys attached to a newly added column can be
  // emitted inline (`ALTER TABLE t ADD COLUMN col ... REFERENCES ...`) because
  // SQLite does not support `ALTER TABLE ... ADD CONSTRAINT FOREIGN KEY`.
  const sqliteInlineFks = new Map<string, ForeignKeySpec>()
  const consumedFkCommands = new Set<BlueprintCommand>()

  if (dialect === 'sqlite') {
    const addedNames = new Set(blueprint.columns.filter(c => !c.spec.change).map(c => c.spec.name))

    for (const cmd of blueprint.commands) {
      if (cmd.kind === 'foreign' && cmd.spec.columns.length === 1 && addedNames.has(cmd.spec.columns[0]!)) {
        sqliteInlineFks.set(cmd.spec.columns[0]!, cmd.spec)
        consumedFkCommands.add(cmd)
      }
    }
  }

  for (const col of blueprint.columns) {
    if (col.spec.change) {
      statements.push(...compileAlterColumn(table, col.spec, dialect))
      continue
    }

    const inlineFk = sqliteInlineFks.get(col.spec.name)
    const def = compileColumnDefinition(col.spec, dialect, { isAlter: true, inlineForeignKey: inlineFk })
    statements.push(`ALTER TABLE ${qTable} ADD COLUMN ${def}`)

    if (col.spec.unique) {
      const idxName = typeof col.spec.unique === 'string' ? col.spec.unique : undefined
      statements.push(compileCreateIndex(table, [col.spec.name], dialect, { unique: true, name: idxName }))
    }

    if (col.spec.index) {
      const idxName = typeof col.spec.index === 'string' ? col.spec.index : undefined
      statements.push(compileCreateIndex(table, [col.spec.name], dialect, { name: idxName }))
    }

    if (col.spec.comment && dialect === 'postgres') {
      statements.push(`COMMENT ON COLUMN ${qTable}.${quoteSchemaIdentifier(col.spec.name, dialect)} IS ${quoteLiteral(col.spec.comment)}`)
    }
  }

  for (const cmd of blueprint.commands) {
    if (consumedFkCommands.has(cmd))
      continue

    switch (cmd.kind) {
      case 'primary': {
        const cols = cmd.columns.map(c => quoteSchemaIdentifier(c, dialect)).join(', ')
        const clause = cmd.name && dialect !== 'sqlite'
          ? `ADD CONSTRAINT ${quoteSchemaIdentifier(cmd.name, dialect)} PRIMARY KEY (${cols})`
          : `ADD PRIMARY KEY (${cols})`
        statements.push(`ALTER TABLE ${qTable} ${clause}`)
        break
      }
      case 'unique':
        statements.push(compileCreateIndex(table, cmd.columns, dialect, { unique: true, name: cmd.name, where: cmd.where }))
        break
      case 'index':
        statements.push(compileCreateIndex(table, cmd.columns, dialect, { name: cmd.name, where: cmd.where }))
        break
      case 'fullText':
        statements.push(compileCreateIndex(table, cmd.columns, dialect, { fullText: true, name: cmd.name }))
        break
      case 'foreign':
        if (dialect === 'sqlite')
          throw new Error(`[database] SQLite cannot add a foreign key constraint to an existing column via ALTER TABLE on "${table}". Add the column and foreign key together or rebuild the table.`)

        statements.push(`ALTER TABLE ${qTable} ADD ${compileForeignKeyConstraint(table, cmd.spec, dialect)}`)
        break
      case 'dropColumn':
        for (const colName of cmd.columns)
          statements.push(`ALTER TABLE ${qTable} DROP COLUMN ${quoteSchemaIdentifier(colName, dialect)}`)
        break
      case 'renameColumn':
        statements.push(`ALTER TABLE ${qTable} RENAME COLUMN ${quoteSchemaIdentifier(cmd.from, dialect)} TO ${quoteSchemaIdentifier(cmd.to, dialect)}`)
        break
      case 'dropIndex':
        if (dialect === 'mysql')
          statements.push(`ALTER TABLE ${qTable} DROP INDEX ${quoteSchemaIdentifier(cmd.name, dialect)}`)
        else
          statements.push(`DROP INDEX IF EXISTS ${quoteSchemaIdentifier(cmd.name, dialect)}`)
        break
      case 'dropUnique':
        if (dialect === 'mysql')
          statements.push(`ALTER TABLE ${qTable} DROP INDEX ${quoteSchemaIdentifier(cmd.name, dialect)}`)
        else
          statements.push(`DROP INDEX IF EXISTS ${quoteSchemaIdentifier(cmd.name, dialect)}`)
        break
      case 'dropPrimary':
        if (dialect === 'mysql')
          statements.push(`ALTER TABLE ${qTable} DROP PRIMARY KEY`)
        else
          statements.push(`ALTER TABLE ${qTable} DROP CONSTRAINT ${quoteSchemaIdentifier(cmd.name ?? `${table}_pkey`, dialect)}`)
        break
      case 'dropForeign':
        if (dialect === 'mysql')
          statements.push(`ALTER TABLE ${qTable} DROP FOREIGN KEY ${quoteSchemaIdentifier(cmd.name, dialect)}`)
        else if (dialect === 'postgres')
          statements.push(`ALTER TABLE ${qTable} DROP CONSTRAINT IF EXISTS ${quoteSchemaIdentifier(cmd.name, dialect)}`)
        else
          throw new Error(`[database] SQLite does not support ALTER TABLE DROP FOREIGN KEY on "${table}".`)
        break
      case 'rename':
        statements.push(`ALTER TABLE ${qTable} RENAME TO ${quoteSchemaIdentifier(cmd.to, dialect)}`)
        break
      case 'raw':
        statements.push(cmd.sql)
        break
    }
  }

  return statements
}
